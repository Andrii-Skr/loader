import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PSM, type Worker } from "tesseract.js";
import {
  type OcrTableLayout,
  type OcrWord,
  type ScanRectangle,
  parseOcrCellValue,
} from "./scan-layout";

/** A rule must continue above and below the glyph box; a printed final digit is not a rule. */
export const findRuledCellInterior = (
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  words: OcrWord[],
): ScanRectangle | null => {
  if (!words.length) return null;
  const left = Math.max(0, Math.floor(Math.min(...words.map((word) => word.x)) - 2));
  const top = Math.max(0, Math.floor(Math.min(...words.map((word) => word.y)) - 2));
  const right = Math.min(
    width,
    Math.ceil(Math.max(...words.map((word) => word.x + word.width)) + 2),
  );
  const bottom = Math.min(
    height,
    Math.ceil(Math.max(...words.map((word) => word.y + word.height)) + 2),
  );
  const glyphHeight = bottom - top;
  const dark = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const offset = (y * width + x) * 4;
    return (pixels[offset] + pixels[offset + 1] + pixels[offset + 2]) / 3 < 160;
  };
  const extension = Math.max(3, Math.round(glyphHeight * 0.1));
  for (let x = Math.max(left + 5, right - Math.ceil(glyphHeight * 0.5)); x < right; x++) {
    let covered = 0;
    for (let y = top - extension; y < bottom + extension; y++) if (dark(x, y)) covered++;
    if (covered / (glyphHeight + extension * 2) < 0.85) continue;
    // Both continuations are mandatory; the stroke of a real '1' ends inside its glyph box.
    if (![top - extension + 1, bottom + extension - 2].every((y) => dark(x, y))) continue;
    const cropRight = x - 2;
    let cropTop = top;
    let cropBottom = bottom;
    for (let y = top; y < bottom; y++) {
      let darkPixels = 0;
      for (let column = left; column < cropRight; column++) if (dark(column, y)) darkPixels++;
      if (darkPixels / (cropRight - left) < 0.8) continue;
      if (y < top + glyphHeight * 0.25) cropTop = y + 2;
      if (y > bottom - glyphHeight * 0.25) cropBottom = Math.min(cropBottom, y - 2);
    }
    return cropRight > left + 4 && cropBottom > cropTop + 4
      ? { left, top: cropTop, width: cropRight - left, height: cropBottom - cropTop }
      : null;
  }
  return null;
};

/** Retry only a cell with an independently visible vertical rule joined to its OCR token. */
export const recoverRuledInvoiceCells = async (input: {
  layout: OcrTableLayout;
  words: OcrWord[];
  worker: Pick<Worker, "recognize" | "setParameters">;
  original: Buffer;
  processed: Buffer;
  width: number;
  height: number;
  recognitionBudget?: number;
  artifactDirectory?: string;
}): Promise<number> => {
  if (input.layout.legacy) return 0;
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const images = {
    original: await loadImage(input.original),
    processed: await loadImage(input.processed),
  };
  const source = createCanvas(input.width, input.height);
  const context = source.getContext("2d");
  context.drawImage(images.original, 0, 0);
  const pixels = context.getImageData(0, 0, input.width, input.height).data;
  let calls = 0;
  const budget = Math.min(input.recognitionBudget ?? 4, 4);
  try {
    for (const row of input.layout.rows) {
      for (const cell of row.cells) {
        if (cell.key === "unit" && cell.value === null) {
          const text = cell.words
            .filter((word) => !/^[ІI|\[\]]$/u.test(word.text) || word.width >= word.height * 0.2)
            .map((word) => word.text)
            .join(" ");
          const value = parseOcrCellValue(text, "unit");
          if (value) {
            cell.value = value;
            cell.rawText = text;
          }
        }
        if (cell.value !== null || cell.key === "unit" || calls + 2 > budget) continue;
        const rectangle = findRuledCellInterior(pixels, input.width, input.height, cell.words);
        if (!rectangle) continue;
        const attempts: Array<{ variant: string; text: string; value: string | null }> = [];
        for (const variant of ["original", "processed"] as const) {
          const scale = Math.max(1, Math.min(3, 60 / rectangle.height));
          const canvas = createCanvas(
            Math.ceil(rectangle.width * scale) + 40,
            Math.ceil(rectangle.height * scale) + 40,
          );
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "white";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(
            images[variant],
            rectangle.left,
            rectangle.top,
            rectangle.width,
            rectangle.height,
            20,
            20,
            rectangle.width * scale,
            rectangle.height * scale,
          );
          await input.worker.setParameters({
            tessedit_pageseg_mode: PSM.SINGLE_LINE,
            tessedit_char_whitelist: "0123456789.,-()",
          });
          const bytes = canvas.toBuffer("image/png");
          const text = (await input.worker.recognize(bytes)).data.text.trim();
          calls++;
          attempts.push({ variant, text, value: parseOcrCellValue(text, cell.key) });
          if (input.artifactDirectory) {
            await mkdir(input.artifactDirectory, { recursive: true });
            await writeFile(
              path.join(input.artifactDirectory, `${row.lineNo}-${cell.key}-${variant}.png`),
              bytes,
            );
          }
        }
        if (attempts[0]?.value && attempts[0].value === attempts[1]?.value) {
          cell.value = attempts[0].value;
          cell.rawText = attempts[0].text;
        }
        if (input.artifactDirectory)
          await writeFile(
            path.join(input.artifactDirectory, `${row.lineNo}-${cell.key}.json`),
            JSON.stringify({ rectangle, attempts, selected: cell.value }, null, 2),
          );
      }
    }
  } finally {
    await input.worker.setParameters({
      tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
      tessedit_char_whitelist: "",
    });
  }
  return calls;
};
