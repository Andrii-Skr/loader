import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import Decimal from "decimal.js";
import { PSM, type Worker } from "tesseract.js";
import { z } from "zod";
import { findOcrLabelInterior } from "./ocr-row-labels";
import type { OcrWord, ScanRectangle } from "./scan-layout";

const ExactDecimal = Decimal.clone({ precision: 40 });
const money = z.string().regex(/^\d{1,13}\.\d{2}$/u);
const totals = z
  .tuple([money, money, money])
  .refine(([net, vat, gross]) => new ExactDecimal(net).plus(vat).eq(gross));
const rawMoney = /^\d+(?:[ \u00a0]\d{3})*[.,-]\d{2}$/u;
const normalize = (text: string) =>
  text
    .replace(/\s/gu, "")
    .replace(",", ".")
    .replace(/-(\d{2})$/u, ".$1");
export const parseSupportingVatMoney = (text: string): string | null => {
  const raw = text.trim();
  if (!rawMoney.test(raw)) return null;
  const result = money.safeParse(normalize(raw));
  return result.success ? result.data : null;
};
export const parseSupportingVatFooter = (text: string): [string, string, string] | null => {
  const token = "(\\d+(?:[ \\u00a0]\\d{3})*[.,-]\\d{2})";
  const match = text
    .trim()
    .match(new RegExp(`^${token}\\s+(?:[XХ]\\s+)?${token}\\s+${token}$`, "u"));
  if (!match) return null;
  const result = totals.safeParse(match.slice(1).map(normalize));
  return result.success ? result.data : null;
};
const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const centerY = (word: OcrWord) => word.y + word.height / 2;
type Cluster = { words: OcrWord[]; text: string; rectangle: ScanRectangle; known: string | null };
type FooterPlan = {
  rectangle: ScanRectangle;
  cells: Cluster[];
  markers: OcrWord[];
  prefix?: OcrWord;
  label: string;
};

/** Cluster by physical proximity before recognizing monetary syntax: distant stray digits cannot become thousands. */
export function planSupportingVatFooterCells(
  words: OcrWord[],
  width: number,
  height: number,
): FooterPlan[] {
  const plans: FooterPlan[] = [];
  for (const start of words.filter((word) => /^[|\[]?Всего$/iu.test(word.text))) {
    const sameLine = words
      .filter(
        (word) =>
          word.x >= start.x &&
          (start.lineKey
            ? word.lineKey === start.lineKey
            : Math.abs(centerY(word) - centerY(start)) < start.height * 3),
      )
      .sort((left, right) => left.x - right.x);
    const end = sameLine.find((word) => /^(?:к)?оплате[:.]?$/iu.test(word.text));
    if (!end) continue;
    const labels = sameLine.filter((word) => word.x <= end.x);
    const label = labels.map((word) => word.text).join(" ");
    if (!/^[|\[]?Всего\s+к\s*оплате[:.]?$/iu.test(label)) continue;
    const numbers = sameLine.filter(
      (word) =>
        word.x >= end.x + end.width &&
        /\d/u.test(word.text) &&
        /^[\d\s.,+−()|\[\]-]+$/u.test(word.text),
    );
    const groups: OcrWord[][] = [];
    for (const word of numbers) {
      const last = groups.at(-1);
      const previous = last?.at(-1);
      if (
        previous &&
        word.x - previous.x - previous.width <= Math.max(word.height, previous.height) * 1.6 &&
        Math.abs(centerY(word) - centerY(previous)) < Math.max(word.height, previous.height)
      )
        last?.push(word);
      else groups.push([word]);
    }
    const first = groups.findIndex((group) =>
      /\d+[.,-]\d{2}(?=[^\d]|$)/u.test(group.map((word) => word.text).join(" ")),
    );
    if (first < 0 || groups.length - first !== 3) continue;
    const financial = groups.slice(first);
    const cells = financial.map((group): Cluster => {
      const typical = median(group.map((word) => word.height));
      const glyphWidth = Math.max(
        ...group.map((word) => word.width / Math.max(1, word.text.length)),
      );
      const padding = Math.max(glyphWidth, typical * 0.7, 4);
      const left = Math.max(0, Math.floor(Math.min(...group.map((word) => word.x)) - padding));
      const top = Math.max(0, Math.floor(Math.min(...group.map((word) => word.y)) - typical * 0.3));
      const right = Math.min(
        width,
        Math.ceil(Math.max(...group.map((word) => word.x + word.width)) + padding),
      );
      const bottom = Math.min(
        height,
        Math.ceil(Math.max(...group.map((word) => word.y + word.height)) + typical * 0.3),
      );
      const text = group.map((word) => word.text).join(" ");
      return {
        words: group,
        text,
        known: parseSupportingVatMoney(text),
        rectangle: { left, top, width: right - left, height: bottom - top },
      };
    });
    const top = Math.max(
      0,
      Math.floor(
        Math.min(...labels.map((word) => word.y), ...cells.map((cell) => cell.rectangle.top)) - 2,
      ),
    );
    const bottom = Math.min(
      height,
      Math.ceil(
        Math.max(
          ...labels.map((word) => word.y + word.height),
          ...cells.map((cell) => cell.rectangle.top + cell.rectangle.height),
        ) + 2,
      ),
    );
    if (cells.some((cell) => cell.rectangle.width <= 0 || cell.rectangle.height <= 0)) continue;
    const netEnd = Math.max(...financial[0].map((word) => word.x + word.width));
    const vatStart = Math.min(...financial[1].map((word) => word.x));
    const markers = sameLine.filter(
      (word) =>
        word.x >= netEnd && word.x + word.width <= vatStart && !/^[|\[\]_.—-]+$/u.test(word.text),
    );
    plans.push({
      markers,
      rectangle: { left: 0, top, width, height: bottom - top },
      cells,
      label,
      ...(/^[|\[]/u.test(start.text) ? { prefix: start } : {}),
    });
  }
  return plans;
}

/** Estimate only long printed horizontal frame strokes, never a text-derived expected amount. */
export function supportingVatFrameSlope(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): number {
  const dark = (x: number, y: number) => {
    if (y < 0 || y >= height) return false;
    const index = (y * width + x) * 4;
    return (pixels[index] + pixels[index + 1] + pixels[index + 2]) / 3 < 170;
  };
  const fits: Array<{ slope: number; coverage: number; position: number }> = [];
  for (let step = -20; step <= 20; step++) {
    const slope = step * 0.004;
    for (let position = 0; position < height; position++) {
      if (position > height * 0.35 && position < height * 0.65) continue;
      let hits = 0;
      for (let x = 0; x < width; x++) {
        const y = Math.round(position + slope * (x - width / 2));
        if (dark(x, y)) hits++;
        else if (dark(x, y - 1) || dark(x, y + 1)) hits += 0.3;
      }
      if (hits / width >= 0.75) fits.push({ slope, coverage: hits / width, position });
    }
  }
  const top = fits
    .filter((fit) => fit.position <= height * 0.35)
    .sort((a, b) => b.coverage - a.coverage || Math.abs(a.slope) - Math.abs(b.slope))[0];
  const bottom = fits
    .filter((fit) => fit.position >= height * 0.65)
    .sort((a, b) => b.coverage - a.coverage || Math.abs(a.slope) - Math.abs(b.slope))[0];
  return top && bottom && Math.abs(top.slope - bottom.slope) <= 0.025
    ? (top.slope + bottom.slope) / 2
    : 0;
}

const crossMarker = z.string().regex(/^[XХxх]$/u);
export const parseSupportingVatMarker = (text: string): boolean =>
  crossMarker.safeParse(text.trim()).success;

/** Cut between two proved frame strokes only at completely white interior rows. */
export function supportingVatMarkerInterior(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): ScanRectangle {
  const whole = { left: 0, top: 0, width, height };
  const dark = (x: number, y: number) => {
    const index = (y * width + x) * 4;
    return (pixels[index] + pixels[index + 1] + pixels[index + 2]) / 3 < 170;
  };
  const frameRows: number[] = [];
  const whiteRows = new Set<number>();
  for (let y = 0; y < height; y++) {
    let run = 0;
    let longest = 0;
    let ink = 0;
    for (let x = 0; x < width; x++) {
      const marked = dark(x, y);
      run = marked ? run + 1 : 0;
      if (marked) ink++;
      longest = Math.max(longest, run);
    }
    if (!ink) whiteRows.add(y);
    if (longest >= width * 0.75) frameRows.push(y);
  }
  const upper = frameRows.filter((y) => y < height * 0.35);
  const lower = frameRows.filter((y) => y > height * 0.65);
  if (!upper.length || !lower.length) return whole;
  let top: number | undefined;
  let bottom: number | undefined;
  for (let y = Math.max(...upper) + 1; y < Math.max(...upper) + height * 0.25; y++)
    if (whiteRows.has(y)) {
      top = y;
      break;
    }
  for (let y = Math.min(...lower) - 1; y > Math.min(...lower) - height * 0.25; y--)
    if (whiteRows.has(y)) {
      bottom = y + 1;
      break;
    }
  return top !== undefined && bottom !== undefined && bottom - top >= 8
    ? { left: 0, top, width, height: bottom - top }
    : whole;
}

type Attempt = {
  cell: number;
  variant: "original" | "processed";
  psm: string;
  scale: number;
  padding: number;
  text: string;
  confidence: number;
  value: string | null;
};
/** Fresh physical footer cells, never amounts derived from document rows. */
export async function recoverSupportingVatFooter(input: {
  worker: Pick<Worker, "recognize" | "setParameters">;
  original: Buffer;
  processed: Buffer;
  wordVariants: OcrWord[][];
  width: number;
  height: number;
  artifactDirectory?: string;
}): Promise<{ text: string; rectangle: ScanRectangle } | null> {
  const plans = input.wordVariants.flatMap((words) =>
    planSupportingVatFooterCells(words, input.width, input.height),
  );
  if (!plans.length) return null;
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const images = {
    original: await loadImage(input.original),
    processed: await loadImage(input.processed),
  };
  const prefixProven = (plan: FooterPlan) => {
    if (!plan.prefix) return true;
    const word = plan.prefix;
    const left = Math.max(0, Math.floor(word.x));
    const top = Math.max(0, Math.floor(word.y));
    const width = Math.min(input.width - left, Math.ceil(word.width));
    const height = Math.min(input.height - top, Math.ceil(word.height));
    if (width <= 0 || height <= 0) return false;
    const canvas = createCanvas(width, height);
    const context = canvas.getContext("2d");
    context.drawImage(images.original, left, top, width, height, 0, 0, width, height);
    const pixels = context.getImageData(0, 0, width, height).data;
    for (let x = 0; x < Math.min(width * 0.25, 10); x++) {
      let count = 0;
      for (let y = 0; y < height; y++) {
        const offset = (y * width + x) * 4;
        if ((pixels[offset] + pixels[offset + 1] + pixels[offset + 2]) / 3 < 170) count++;
      }
      if (count / height >= 0.7) return true;
    }
    return false;
  };
  const plan = plans.find(prefixProven);
  if (!plan) return null;
  const known = totals.safeParse(plan.cells.map((cell) => cell.known));
  const suspectMarkers = plan.markers.filter((word) => !parseSupportingVatMarker(word.text));
  if (suspectMarkers.length) {
    // All monetary values belong to this same footer pass; only its nonnumeric
    // table placeholder is being reread. A failed marker never falls through to
    // a numeric rewrite that could hide that failure.
    if (!known.success || plan.markers.length !== 1 || /[\d()+−-]/u.test(plan.markers[0].text))
      return null;
    const marker = plan.markers[0];
    const left = Math.max(0, Math.floor(marker.x - 6));
    const top = Math.max(0, Math.floor(marker.y - 6));
    const rectangle = {
      left,
      top,
      width: Math.min(input.width - left, Math.ceil(marker.width + 12)),
      height: Math.min(input.height - top, Math.ceil(marker.height + 12)),
    };
    const probe = createCanvas(rectangle.width, rectangle.height);
    const probeContext = probe.getContext("2d");
    probeContext.drawImage(
      images.original,
      rectangle.left,
      rectangle.top,
      rectangle.width,
      rectangle.height,
      0,
      0,
      rectangle.width,
      rectangle.height,
    );
    const interior = supportingVatMarkerInterior(
      probeContext.getImageData(0, 0, probe.width, probe.height).data,
      probe.width,
      probe.height,
    );
    const cropRectangle = {
      left: rectangle.left + interior.left,
      top: rectangle.top + interior.top,
      width: interior.width,
      height: interior.height,
    };
    const markerAttempts: Array<{
      variant: "original" | "processed";
      psm: string;
      text: string;
      confidence: number;
      cross: boolean;
    }> = [];
    let supported = false;
    if (input.artifactDirectory) {
      await mkdir(input.artifactDirectory, { recursive: true });
      await writeFile(
        path.join(input.artifactDirectory, "vat-footer-original.png"),
        input.original,
      );
      await writeFile(
        path.join(input.artifactDirectory, "vat-footer-processed.png"),
        input.processed,
      );
      await writeFile(
        path.join(input.artifactDirectory, "vat-marker-source.png"),
        probe.toBuffer("image/png"),
      );
    }
    try {
      for (const [name, psm] of [
        ["7", PSM.SINGLE_LINE],
        ["8", PSM.SINGLE_WORD],
        ["13", PSM.RAW_LINE],
      ] as const) {
        for (const variant of ["original", "processed"] as const) {
          const scale = 2;
          const padding = 24;
          const canvas = createCanvas(
            cropRectangle.width * scale + padding * 2,
            cropRectangle.height * scale + padding * 2,
          );
          const context = canvas.getContext("2d");
          context.fillStyle = "white";
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.drawImage(
            images[variant],
            cropRectangle.left,
            cropRectangle.top,
            cropRectangle.width,
            cropRectangle.height,
            padding,
            padding,
            cropRectangle.width * scale,
            cropRectangle.height * scale,
          );
          await input.worker.setParameters({
            tessedit_pageseg_mode: psm,
            tessedit_char_whitelist: "",
            preserve_interword_spaces: "1",
            user_defined_dpi: "300",
          });
          const bytes = canvas.toBuffer("image/png");
          const read = await input.worker.recognize(bytes);
          markerAttempts.push({
            variant,
            psm: name,
            text: read.data.text.trim(),
            confidence: read.data.confidence,
            cross: parseSupportingVatMarker(read.data.text),
          });
          if (input.artifactDirectory)
            await writeFile(
              path.join(input.artifactDirectory, `vat-marker-${variant}-psm${name}.png`),
              bytes,
            );
        }
        const valid = markerAttempts.filter((attempt) => attempt.cross);
        const conflicting = markerAttempts.some((attempt) => attempt.text.trim() && !attempt.cross);
        if (!conflicting && new Set(valid.map((attempt) => attempt.variant)).size === 2) {
          supported = true;
          break;
        }
      }
    } finally {
      await input.worker.setParameters({
        tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
        tessedit_char_whitelist: "",
        preserve_interword_spaces: "1",
        user_defined_dpi: "300",
      });
      if (input.artifactDirectory)
        await writeFile(
          path.join(input.artifactDirectory, "vat-footer.json"),
          JSON.stringify(
            {
              mode: "marker-only",
              plan,
              sourceMarker: marker,
              sourceRectangle: rectangle,
              cropRectangle,
              scale: 2,
              padding: 24,
              whitelist: "",
              markerAttempts,
              selected: supported ? known.data : null,
            },
            null,
            2,
          ),
        );
    }
    return supported
      ? {
          text: `Всего к оплате ${known.data[0]} Х ${known.data[1]} ${known.data[2]}`,
          rectangle: plan.rectangle,
        }
      : null;
  }
  const attempts: Attempt[] = [];
  const preparations: Array<{ source: ScanRectangle; slope: number; interior: ScanRectangle }> = [];
  const crops = plan.cells.map((cell) => {
    const rectangle = cell.rectangle;
    const raw = createCanvas(rectangle.width, rectangle.height);
    const rawContext = raw.getContext("2d");
    rawContext.drawImage(
      images.original,
      rectangle.left,
      rectangle.top,
      rectangle.width,
      rectangle.height,
      0,
      0,
      rectangle.width,
      rectangle.height,
    );
    const slope = supportingVatFrameSlope(
      rawContext.getImageData(0, 0, rectangle.width, rectangle.height).data,
      rectangle.width,
      rectangle.height,
    );
    const aligned = (variant: "original" | "processed") => {
      const canvas = createCanvas(rectangle.width, rectangle.height);
      const context = canvas.getContext("2d");
      context.fillStyle = "white";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.translate(canvas.width / 2, canvas.height / 2);
      context.rotate(-Math.atan(slope));
      context.drawImage(
        images[variant],
        rectangle.left,
        rectangle.top,
        rectangle.width,
        rectangle.height,
        -rectangle.width / 2,
        -rectangle.height / 2,
        rectangle.width,
        rectangle.height,
      );
      return canvas;
    };
    const original = aligned("original");
    const processed = aligned("processed");
    const interior = findOcrLabelInterior(
      original.getContext("2d").getImageData(0, 0, original.width, original.height).data,
      original.width,
      original.height,
    );
    const trimmed =
      interior.left > 0 ||
      interior.top > 0 ||
      interior.width < rectangle.width ||
      interior.height < rectangle.height;
    if (!trimmed) {
      // An uncorroborated frame must not justify changing the glyph raster.
      const processedRaw = createCanvas(rectangle.width, rectangle.height);
      processedRaw
        .getContext("2d")
        .drawImage(
          images.processed,
          rectangle.left,
          rectangle.top,
          rectangle.width,
          rectangle.height,
          0,
          0,
          rectangle.width,
          rectangle.height,
        );
      preparations.push({ source: rectangle, slope: 0, interior });
      return { original: raw, processed: processedRaw, interior, trimmed: false };
    }
    preparations.push({ source: rectangle, slope, interior });
    return { original, processed, interior, trimmed: true };
  });
  let selected: [string, string, string] | null = null;
  if (input.artifactDirectory) {
    await mkdir(input.artifactDirectory, { recursive: true });
    await writeFile(path.join(input.artifactDirectory, "vat-footer-original.png"), input.original);
    await writeFile(
      path.join(input.artifactDirectory, "vat-footer-processed.png"),
      input.processed,
    );
  }
  try {
    for (const [name, psm] of [
      ["7", PSM.SINGLE_LINE],
      ["8", PSM.SINGLE_WORD],
      ["13", PSM.RAW_LINE],
    ] as const) {
      for (const cell of plan.cells.keys())
        for (const variant of ["original", "processed"] as const) {
          const rectangle = crops[cell].interior;
          const scale = crops[cell].trimmed ? 3 : Math.max(1, Math.min(3, 60 / rectangle.height));
          const padding = 32;
          if (
            (rectangle.width * scale + padding * 2) * (rectangle.height * scale + padding * 2) >
            2_000_000
          )
            return null;
          const canvas = createCanvas(
            Math.ceil(rectangle.width * scale) + padding * 2,
            Math.ceil(rectangle.height * scale) + padding * 2,
          );
          const context = canvas.getContext("2d");
          context.fillStyle = "white";
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.drawImage(
            crops[cell][variant],
            rectangle.left,
            rectangle.top,
            rectangle.width,
            rectangle.height,
            padding,
            padding,
            rectangle.width * scale,
            rectangle.height * scale,
          );
          const bytes = canvas.toBuffer("image/png");
          await input.worker.setParameters({
            tessedit_pageseg_mode: psm,
            tessedit_char_whitelist: "0123456789.,-−()+XХ",
            preserve_interword_spaces: "1",
            user_defined_dpi: "300",
          });
          const read = await input.worker.recognize(bytes);
          const text = read.data.text.trim();
          attempts.push({
            cell,
            variant,
            psm: name,
            scale,
            padding,
            text,
            confidence: read.data.confidence,
            value: parseSupportingVatMoney(text),
          });
          if (input.artifactDirectory)
            await writeFile(
              path.join(input.artifactDirectory, `vat-footer-${cell}-${variant}-psm${name}.png`),
              bytes,
            );
        }
      const values = plan.cells.map((source, cell) => {
        const reads = attempts.filter((attempt) => attempt.cell === cell && attempt.value !== null);
        const unique = new Set(reads.map((attempt) => attempt.value));
        const variants = new Set(reads.map((attempt) => attempt.variant));
        if (
          unique.size !== 1 ||
          variants.size !== 2 ||
          /[()+−]/u.test(source.text) ||
          /^\s*-/u.test(source.text)
        )
          return null;
        const value = reads[0]?.value ?? null;
        return source.known && value !== source.known ? null : value;
      });
      const result = totals.safeParse(values);
      if (result.success) {
        selected = result.data;
        break;
      }
    }
  } finally {
    await input.worker.setParameters({
      tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
      tessedit_char_whitelist: "",
      preserve_interword_spaces: "1",
      user_defined_dpi: "300",
    });
    if (input.artifactDirectory)
      await writeFile(
        path.join(input.artifactDirectory, "vat-footer.json"),
        JSON.stringify(
          {
            width: input.width,
            height: input.height,
            plans,
            plan,
            preparations,
            attempts,
            selected,
          },
          null,
          2,
        ),
      );
  }
  return selected
    ? {
        text: `Всего к оплате ${selected[0]} Х ${selected[1]} ${selected[2]}`,
        rectangle: plan.rectangle,
      }
    : null;
}
