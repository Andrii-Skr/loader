import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import Decimal from "decimal.js";
import { PSM, type Worker } from "tesseract.js";
import { z } from "zod";
import type { OcrWord, ScanRectangle } from "./scan-layout";

const ExactDecimal = Decimal.clone({ precision: 40 });
const moneyToken = "(\\d+(?:[ \\u00a0]\\d{3})*[.,-]\\d{2})";
const money = z.string().regex(/^\d{1,13}\.\d{2}$/u);
const footerSchema = z
  .tuple([money, money, money])
  .refine(([base, vat, total]) => new ExactDecimal(base).plus(vat).minus(total).abs().lte("0.01"));
const normalize = (value: string) =>
  value
    .replace(/\s/gu, "")
    .replace(",", ".")
    .replace(/-(\d{2})$/u, ".$1");
const readAmounts = (text: string): [string, string, string] | null => {
  const match = text
    .trim()
    .replace(/[|\[\]_]/gu, " ")
    .match(new RegExp(`^\\s*${moneyToken}\\s*${moneyToken}\\s*${moneyToken}\\s*$`, "u"));
  if (!match) return null;
  const parsed = footerSchema.safeParse(match.slice(1).map(normalize));
  return parsed.success ? parsed.data : null;
};

/** Fresh reads of a printed payment footer, never a total inferred from its invoice rows. */
export const recoverPreliminaryFooter = async (input: {
  worker: Pick<Worker, "recognize" | "setParameters">;
  original: Buffer;
  processed: Buffer;
  wordVariants: OcrWord[][];
  width: number;
  height: number;
  artifactDirectory?: string;
}): Promise<{ text: string; rectangle: ScanRectangle } | null> => {
  const bands = input.wordVariants.flatMap((words) =>
    words.flatMap((start) => {
      if (!/^Всего$/iu.test(start.text)) return [];
      const line = words
        .filter((word) => Math.abs(word.y - start.y) < start.height * 0.8 && word.x >= start.x)
        .sort((left, right) => left.x - right.x);
      const end = line.find((word) => /^(?:к)?оплате[:.]?$/iu.test(word.text));
      if (!end) return [];
      const labels = line.filter((word) => word.x <= end.x);
      if (!/^Всего\s+к\s*оплате[:.]?$/iu.test(labels.map((word) => word.text).join(" "))) return [];
      const labelHeight = Math.max(...labels.map((word) => word.height));
      const top = Math.max(
        0,
        Math.floor(Math.min(...labels.map((word) => word.y)) - labelHeight * 0.35),
      );
      const height = Math.min(input.height - top, Math.ceil(labelHeight * 1.9));
      const left = Math.ceil(end.x + end.width + 2);
      const known = Array.from(
        line
          .filter((word) => word.x > end.x)
          .map((word) => word.text)
          .join(" ")
          .matchAll(new RegExp(moneyToken, "gu")),
      )
        .slice(0, 2)
        .map((match) => normalize(match[1]));
      return height > 0 && left < input.width ? [{ top, height, left, labelHeight, known }] : [];
    }),
  );
  if (!bands.length) return null;
  const band = bands[0];
  const rectangle = { left: 0, top: band.top, width: input.width, height: band.height };
  const cropRectangle = { ...rectangle, left: band.left, width: input.width - band.left };
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const images = {
    original: await loadImage(input.original),
    processed: await loadImage(input.processed),
  };
  const attempts: Array<{ variant: string; psm: string; text: string; values: string[] | null }> =
    [];
  let selected: [string, string, string] | null = null;
  if (input.artifactDirectory) await mkdir(input.artifactDirectory, { recursive: true });
  try {
    for (const [name, psm] of [
      ["7", PSM.SINGLE_LINE],
      ["6", PSM.SINGLE_BLOCK],
      ["13", PSM.RAW_LINE],
    ] as const) {
      for (const variant of ["original", "processed"] as const) {
        const scale = Math.max(1, Math.min(3, 32 / band.labelHeight));
        const padding = 24;
        const canvas = createCanvas(
          Math.ceil(cropRectangle.width * scale + padding * 2),
          Math.ceil(cropRectangle.height * scale + padding * 2),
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
        const bytes = canvas.toBuffer("image/png");
        await input.worker.setParameters({
          tessedit_pageseg_mode: psm,
          tessedit_char_whitelist: "0123456789.,-()",
          preserve_interword_spaces: "1",
          user_defined_dpi: "300",
        });
        const read = await input.worker.recognize(bytes);
        const values = readAmounts(read.data.text);
        const supported =
          values &&
          bands.every(
            (source) =>
              source.known.length !== 2 ||
              source.known.every((value, index) => new ExactDecimal(value).eq(values[index])),
          );
        attempts.push({
          variant,
          psm: name,
          text: read.data.text,
          values: supported ? values : null,
        });
        if (input.artifactDirectory)
          await writeFile(
            path.join(input.artifactDirectory, `footer-${variant}-psm${name}.png`),
            bytes,
          );
      }
      const valid = attempts.filter((attempt) => attempt.values !== null);
      const candidates = new Set(valid.map((attempt) => JSON.stringify(attempt.values)));
      if (candidates.size === 1 && new Set(valid.map((attempt) => attempt.variant)).size === 2) {
        selected = valid[0].values as [string, string, string];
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
        path.join(input.artifactDirectory, "footer.json"),
        JSON.stringify({ rectangle, cropRectangle, attempts, selected }, null, 2),
      );
  }
  return selected ? { text: `Всего к оплате: ${selected.join(" ")}`, rectangle } : null;
};
