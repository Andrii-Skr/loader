import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PSM, type Worker } from "tesseract.js";
import { z } from "zod";
import type { OcrWord, ScanRectangle } from "./scan-layout";

type LabelWorker = Pick<Worker, "recognize" | "setParameters">;
export type OcrRowLabelProblem = {
  field: "ordinal" | "description";
  wordIndex: number;
  originalText: string;
  requiresConfirmation: boolean;
  contextText?: string;
  rectangle: ScanRectangle;
  sourceRectangle?: ScanRectangle;
};
export type OcrRowLabelEvidence = OcrRowLabelProblem & {
  language: "digits" | "rus";
  attempts: Array<{
    variant: "original" | "processed";
    psm: string;
    text: string;
    confidence: number;
    value: string | null;
  }>;
  selectedText?: string;
  error?: string;
};
const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const letters = (text: string) => /\p{L}/u.test(text);
const cleanOrdinal = (text: string) => text.replace(/[|_\[\].,—-]/gu, "").trim();

/** Locate suspect printed labels, never infer an ordinal from neighbouring rows. */
export function planOcrRowLabelRetries(words: OcrWord[]): OcrRowLabelProblem[] {
  const heading = words.find((word) => /^(?:Товары|Наименование)$/iu.test(word.text));
  if (!heading) return [];
  const height = median(
    words.filter((word) => /[\p{L}\d]/u.test(word.text)).map((word) => word.height),
  );
  const footer = words
    .filter((word) => /^Итого:?$/iu.test(word.text) && word.y > heading.y + height * 2)
    .sort((a, b) => a.y - b.y)[0];
  const firstNumericHeader = words
    .filter(
      (word) =>
        /^(?:Кол-во|Коли?-|Ед\.?|Единица)$/iu.test(word.text) &&
        Math.abs(word.y - heading.y) < height * 1.6,
    )
    .sort((a, b) => a.x - b.x)[0];
  if (!height || !footer || !firstNumericHeader) return [];
  const inTable = (word: OcrWord) =>
    word.y > heading.y + height * 0.65 && word.y < footer.y - height * 0.5;
  const hasDescription = (word: OcrWord) => {
    const sameRow = (other: OcrWord) =>
      word.lineKey ? other.lineKey === word.lineKey : Math.abs(other.y - word.y) < height;
    return (
      words.some(
        (other) =>
          letters(other.text) &&
          other.x > word.x + word.width &&
          other.x < firstNumericHeader.x &&
          sameRow(other),
      ) && !words.some((other) => letters(other.text) && other.x < word.x && sameRow(other))
    );
  };
  // Existing sequential-order validation is a problem detector only. No expected
  // ordinal is ever used as a replacement; fresh independent crop reads supply it.
  const physicalLabels = words
    .filter(
      (word) =>
        inTable(word) &&
        word.x < heading.x &&
        /^(?:\d{1,3}|З)$/iu.test(cleanOrdinal(word.text)) &&
        hasDescription(word),
    )
    .sort((left, right) => left.y - right.y);
  const conflicts = new Set(
    physicalLabels.filter(
      (word, index) => Number(cleanOrdinal(word.text).replace(/^З$/iu, "3")) !== index + 1,
    ),
  );
  const result: OcrRowLabelProblem[] = [];
  for (const [wordIndex, word] of words.entries()) {
    if (!inTable(word)) continue;
    if (
      /^\d{1,3}$/u.test(cleanOrdinal(word.text)) &&
      word.x < heading.x &&
      (conflicts.has(word) ||
        word.confidence < 90 ||
        (word.height > height * 1.45 && cleanOrdinal(word.text).length > 1))
    ) {
      if (!hasDescription(word)) continue;
      result.push({
        field: "ordinal",
        wordIndex,
        originalText: word.text,
        requiresConfirmation: conflicts.has(word),
        rectangle: {
          left: word.x - 3,
          top: word.y - 3,
          width: word.width + 6,
          height: word.height + 6,
        },
      });
      continue;
    }
    if (!/^\d+[A-Za-z][,.;:]?$/u.test(word.text) || word.x >= firstNumericHeader.x || !word.lineKey)
      continue;
    const line = words.filter(
      (other) =>
        other.lineKey === word.lineKey &&
        /[\p{L}\d]/u.test(other.text) &&
        other.x < firstNumericHeader.x &&
        other.height >= height * 0.35,
    );
    const text = line.map((other) => other.text).join(" ");
    const cyrillic = (text.match(/\p{Script=Cyrillic}/gu) ?? []).length;
    if (cyrillic < 8 || cyrillic / (text.match(/\p{L}/gu) ?? []).length < 0.8) continue;
    const lineHeight = median(line.map((other) => other.height));
    const compact = line.filter((other) => other.height < lineHeight * 1.6);
    if (!compact.length) continue;
    // A tall first token often includes the table border. Keep its neighbouring text,
    // but derive the vertical band from ordinary glyphs rather than that border.
    const left = Math.max(
      Math.min(...line.map((other) => other.x)) - 3,
      Math.min(...compact.map((other) => other.x)) - lineHeight * 3,
    );
    const top = Math.min(...compact.map((other) => other.y)) - 2;
    const right = Math.max(...line.map((other) => other.x + other.width)) + 3;
    const bottom = Math.max(...compact.map((other) => other.y + other.height)) + 2;
    result.push({
      field: "description",
      wordIndex,
      originalText: word.text,
      requiresConfirmation: true,
      contextText: text,
      rectangle: { left, top, width: right - left, height: bottom - top },
    });
  }
  return result.sort((left, right) => {
    const priority = (problem: OcrRowLabelProblem) =>
      problem.field === "description" ? 2 : cleanOrdinal(problem.originalText).length > 1 ? 0 : 1;
    return (
      priority(left) - priority(right) ||
      words[left.wordIndex].confidence - words[right.wordIndex].confidence
    );
  });
}

const ordinalSchema = z
  .string()
  .regex(/^[1-9]\d{0,2}$/u)
  .refine((value) => Number(value) <= 999);
const numericFragments = (text: string) => JSON.stringify(text.match(/\d+/gu) ?? []);
const readLabel = (text: string, problem: OcrRowLabelProblem): string | null => {
  if (problem.field === "ordinal") {
    const value = text.trim();
    return ordinalSchema.safeParse(value).success ? value : null;
  }
  if (problem.contextText && numericFragments(text) !== numericFragments(problem.contextText))
    return null;
  const prefix = problem.originalText.match(/^\d+/u)?.[0];
  const candidates = text
    .split(/\s+/u)
    .filter(
      (token) =>
        Boolean(prefix && token.startsWith(prefix)) &&
        numericFragments(token) === numericFragments(problem.originalText) &&
        /\p{Script=Cyrillic}/u.test(token) &&
        !/[A-Za-z]/u.test(token),
    );
  return candidates.length === 1 ? candidates[0].replace(/^[|\[\]]+|[|\[\]]+$/gu, "") : null;
};

/** Crop only corroborated edge frames. A thin digit without a crossing frame is preserved. */
export function findOcrLabelInterior(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): ScanRectangle {
  const whole = { left: 0, top: 0, width, height };
  if (width < 8 || height < 8 || pixels.length !== width * height * 4) return whole;
  const dark = (x: number, y: number) => {
    const offset = (y * width + x) * 4;
    return (pixels[offset] + pixels[offset + 1] + pixels[offset + 2]) / 3 < 170;
  };
  const longest = (length: number, read: (position: number) => boolean) => {
    let run = 0;
    let best = 0;
    for (let position = 0; position < length; position++) {
      run = read(position) ? run + 1 : 0;
      best = Math.max(best, run);
    }
    return best;
  };
  const horizontal = Array.from({ length: height }, (_, y) => y).filter(
    (y) =>
      (y < height * 0.25 || y > height * 0.75) && longest(width, (x) => dark(x, y)) >= width * 0.75,
  );
  const vertical = Array.from({ length: width }, (_, x) => x).filter(
    (x) =>
      (x < width * 0.25 || x > width * 0.75) &&
      longest(height, (y) =>
        [-1, 0, 1].some((offset) => x + offset >= 0 && x + offset < width && dark(x + offset, y)),
      ) >=
        height * 0.7,
  );
  if (!horizontal.length || !vertical.length) return whole;
  const leftLines = vertical.filter((x) => x < width * 0.25);
  const rightLines = vertical.filter((x) => x > width * 0.75);
  const topLines = horizontal.filter((y) => y < height * 0.25);
  const bottomLines = horizontal.filter((y) => y > height * 0.75);
  const left = leftLines.length ? Math.max(...leftLines) + 2 : 0;
  const right = rightLines.length ? Math.min(...rightLines) - 1 : width;
  const top = topLines.length ? Math.max(...topLines) + 2 : 0;
  const bottom = bottomLines.length ? Math.min(...bottomLines) - 1 : height;
  return right - left >= 6 &&
    bottom - top >= 6 &&
    (right - left) * (bottom - top) >= width * height * 0.2
    ? { left, top, width: right - left, height: bottom - top }
    : whole;
}

/** Fresh physical OCR only. Disagreeing valid reads leave the original token untouched. */
export async function retryOcrRowLabels(input: {
  words: OcrWord[];
  worker: LabelWorker;
  getDescriptionWorker?: () => Promise<LabelWorker>;
  original: Buffer;
  processed: Buffer;
  width: number;
  height: number;
  artifactDirectory?: string;
  recognitionBudget?: number;
}): Promise<{ words: OcrWord[]; evidence: OcrRowLabelEvidence[]; reviewRequired: boolean }> {
  const words = input.words.map((word) => ({ ...word }));
  const problems = planOcrRowLabelRetries(words);
  const evidence: OcrRowLabelEvidence[] = [];
  let remaining = Math.max(0, Math.min(input.recognitionBudget ?? 18, 18));
  const reviewRequired = () =>
    problems.some(
      (problem) =>
        problem.requiresConfirmation &&
        !evidence.some(
          (item) => item.wordIndex === problem.wordIndex && item.selectedText !== undefined,
        ),
    );
  if (!problems.length || remaining < 4)
    return { words, evidence, reviewRequired: reviewRequired() };
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const images = {
    original: await loadImage(input.original),
    processed: await loadImage(input.processed),
  };
  if (input.artifactDirectory) await mkdir(input.artifactDirectory, { recursive: true });
  const workers = new Set<LabelWorker>();
  try {
    for (const problem of problems) {
      if (remaining < 4) continue;
      const left = Math.max(0, Math.floor(problem.rectangle.left));
      const top = Math.max(0, Math.floor(problem.rectangle.top));
      let rectangle = {
        left,
        top,
        width: Math.min(input.width - left, Math.ceil(problem.rectangle.width)),
        height: Math.min(input.height - top, Math.ceil(problem.rectangle.height)),
      };
      if (rectangle.width <= 0 || rectangle.height <= 0) continue;
      const sourceRectangle = { ...rectangle };
      if (problem.field === "ordinal") {
        const source = createCanvas(rectangle.width, rectangle.height);
        const context = source.getContext("2d");
        context.drawImage(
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
        const interior = findOcrLabelInterior(
          context.getImageData(0, 0, rectangle.width, rectangle.height).data,
          rectangle.width,
          rectangle.height,
        );
        if (input.artifactDirectory)
          await writeFile(
            path.join(input.artifactDirectory, `${evidence.length + 1}-ordinal-source.png`),
            source.toBuffer("image/png"),
          );
        rectangle = {
          left: rectangle.left + interior.left,
          top: rectangle.top + interior.top,
          width: interior.width,
          height: interior.height,
        };
      }
      const item: OcrRowLabelEvidence = {
        ...problem,
        sourceRectangle,
        rectangle,
        language: problem.field === "description" ? "rus" : "digits",
        attempts: [],
      };
      evidence.push(item);
      if ((rectangle.width * 3 + 64) * (rectangle.height * 3 + 64) > 2_000_000) {
        item.error = "Row label crop exceeds the pixel budget";
        continue;
      }
      try {
        const worker =
          problem.field === "description" ? await input.getDescriptionWorker?.() : input.worker;
        if (!worker) {
          item.error = "Description OCR is unavailable";
          continue;
        }
        workers.add(worker);
        const modes =
          problem.field === "ordinal"
            ? ([
                ["8", PSM.SINGLE_WORD],
                ["13", PSM.RAW_LINE],
              ] as const)
            : ([
                ["6", PSM.SINGLE_BLOCK],
                ["7", PSM.SINGLE_LINE],
              ] as const);
        for (const [psmName, psm] of modes)
          for (const variant of ["original", "processed"] as const) {
            const scale = 3;
            const padding = 32;
            const canvas = createCanvas(
              Math.ceil(rectangle.width * scale) + padding * 2,
              Math.ceil(rectangle.height * scale) + padding * 2,
            );
            const context = canvas.getContext("2d");
            context.fillStyle = "white";
            context.fillRect(0, 0, canvas.width, canvas.height);
            context.drawImage(
              images[variant],
              rectangle.left,
              rectangle.top,
              rectangle.width,
              rectangle.height,
              padding,
              padding,
              rectangle.width * scale,
              rectangle.height * scale,
            );
            await worker.setParameters({
              tessedit_pageseg_mode: psm,
              tessedit_char_whitelist: problem.field === "ordinal" ? "0123456789" : "",
              preserve_interword_spaces: "1",
              user_defined_dpi: "300",
            });
            const bytes = canvas.toBuffer("image/png");
            remaining--;
            const read = await worker.recognize(bytes);
            const text = read.data.text.trim();
            item.attempts.push({
              variant,
              psm: psmName,
              text,
              confidence: read.data.confidence,
              value:
                read.data.confidence < (problem.field === "description" ? 80 : 70)
                  ? null
                  : readLabel(text, problem),
            });
            if (input.artifactDirectory)
              await writeFile(
                path.join(
                  input.artifactDirectory,
                  `${evidence.length}-${problem.field}-${variant}-psm${psmName}.png`,
                ),
                bytes,
              );
          }
        const valid = item.attempts.filter((attempt) => attempt.value !== null);
        const variants = new Set(valid.map((attempt) => attempt.variant));
        const values = new Set(valid.map((attempt) => attempt.value));
        if (values.size === 1 && variants.size === 2) {
          const value = valid[0]?.value;
          if (value) {
            words[problem.wordIndex].text = value;
            item.selectedText = value;
          }
        }
      } catch (error) {
        item.error = error instanceof Error ? error.message : String(error);
      }
    }
  } finally {
    for (const worker of workers) {
      try {
        await worker.setParameters({
          tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
          tessedit_char_whitelist: "",
          preserve_interword_spaces: "1",
          user_defined_dpi: "300",
        });
      } catch {
        /* A failed optional retry must not reject an otherwise readable PDF. */
      }
    }
    if (input.artifactDirectory)
      await writeFile(
        path.join(input.artifactDirectory, "row-labels.json"),
        JSON.stringify(evidence, null, 2),
      );
  }
  return { words, evidence, reviewRequired: reviewRequired() };
}
