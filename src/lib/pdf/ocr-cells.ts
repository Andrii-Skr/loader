import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import Decimal from "decimal.js";
import { PSM, type Worker } from "tesseract.js";
import {
  type OcrTableCell,
  type OcrTableLayout,
  type OcrTableRow,
  type ScanRectangle,
  parseOcrCellValue,
} from "./scan-layout";

const ExactDecimal = Decimal.clone({ precision: 40 });
export { hasConsistentPrintedAmount } from "./printed-amount";
import { hasConsistentPrintedAmount } from "./printed-amount";

export type OcrCellRetryEvidence = {
  lineNo: string;
  field: OcrTableCell["key"];
  rectangle: ScanRectangle;
  sourceWidth: number;
  sourceHeight: number;
  reason: "format" | "arithmetic" | "footer";
  originalText: string;
  attempts: Array<{
    variant: "original" | "processed";
    psm: string;
    text: string;
    confidence: number;
    value: string | null;
  }>;
  selectedText?: string;
};

const rowValues = (row: OcrTableRow, replacement?: { cell: OcrTableCell; value: string }) => {
  const value = (key: OcrTableCell["key"]) => {
    const cell = row.cells.find((cell) => cell.key === key);
    return replacement && cell === replacement.cell ? replacement.value : cell?.value;
  };
  return { quantity: value("quantity"), price: value("unitPrice"), amount: value("amount") };
};
const rowConsistent = (
  row: OcrTableRow,
  replacement?: { cell: OcrTableCell; value: string },
): boolean | null => {
  const values = rowValues(row, replacement);
  return values.quantity && values.price && values.amount
    ? hasConsistentPrintedAmount(values.quantity, values.price, values.amount)
    : null;
};

type OcrCellProblem = {
  row: OcrTableRow;
  cell: OcrTableCell;
  reason: "format" | "arithmetic" | "footer";
  priority: number;
};
export const planOcrCellRetries = (layout: OcrTableLayout): OcrCellProblem[] => {
  const footer = layout.footer.match(/Итого:\s*(\d+(?:[ \u00a0]\d{3})*[.,-]\d{2})/iu)?.[1];
  const footerValue = footer ? parseOcrCellValue(footer, "amount") : null;
  const amounts = layout.rows.map((row) => row.cells.find((cell) => cell.key === "amount")?.value);
  const footerConflict =
    footerValue &&
    amounts.every((amount) => amount !== null && amount !== undefined) &&
    new ExactDecimal(footerValue)
      .minus(amounts.reduce((sum, amount) => sum.plus(amount ?? 0), new ExactDecimal(0)))
      .abs()
      .gt("0.01");
  return layout.rows
    .flatMap((row) =>
      row.cells.flatMap<OcrCellProblem>((cell) => {
        if (cell.value === null)
          return [{ row, cell, reason: "format" as const, priority: cell.key === "unit" ? 2 : 0 }];
        if (cell.key !== "unit" && rowConsistent(row) === false)
          return [{ row, cell, reason: "arithmetic" as const, priority: 1 }];
        if (footerConflict && cell.key === "amount")
          return [{ row, cell, reason: "footer" as const, priority: 1.5 }];
        return [];
      }),
    )
    .sort(
      (a, b) =>
        a.priority - b.priority ||
        Math.min(...a.cell.words.map((word) => word.confidence), 100) -
          Math.min(...b.cell.words.map((word) => word.confidence), 100),
    );
};

/** Bounded fresh OCR of whole physical cells; confidence never suppresses a failed invariant. */
export const retryOcrTableCells = async (input: {
  layout: OcrTableLayout;
  worker: Pick<Worker, "recognize" | "setParameters">;
  original: Buffer;
  processed: Buffer;
  width: number;
  height: number;
  artifactDirectory?: string;
  recognitionBudget?: number;
}): Promise<OcrCellRetryEvidence[]> => {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const decoded = {
    original: await loadImage(input.original),
    processed: await loadImage(input.processed),
  };
  const evidence: OcrCellRetryEvidence[] = [];
  let remaining = Math.min(input.recognitionBudget ?? 18, 18);
  if (input.artifactDirectory) await mkdir(input.artifactDirectory, { recursive: true });
  try {
    for (const problem of planOcrCellRetries(input.layout)) {
      if (remaining < 2) break;
      if (problem.reason === "arithmetic" && rowConsistent(problem.row) === true) continue;
      const source = problem.cell.rectangle;
      const rectangle = {
        left: Math.max(0, Math.floor(source.left)),
        top: Math.max(0, Math.floor(source.top)),
        width: Math.min(
          input.width - Math.max(0, Math.floor(source.left)),
          Math.ceil(source.width),
        ),
        height: Math.min(
          input.height - Math.max(0, Math.floor(source.top)),
          Math.ceil(source.height),
        ),
      };
      if (rectangle.width <= 0 || rectangle.height <= 0) continue;
      const item: OcrCellRetryEvidence = {
        lineNo: problem.row.lineNo,
        field: problem.cell.key,
        rectangle,
        sourceWidth: input.width,
        sourceHeight: input.height,
        reason: problem.reason,
        originalText: problem.cell.rawText,
        attempts: [],
      };
      evidence.push(item);
      let selected: OcrCellRetryEvidence["attempts"][number] | undefined;
      for (const [psmName, psm] of [
        ["7", PSM.SINGLE_LINE],
        ["8", PSM.SINGLE_WORD],
        ["13", PSM.RAW_LINE],
      ] as const) {
        for (const variant of ["original", "processed"] as const) {
          if (remaining <= 0) break;
          const scale = Math.max(1, Math.min(2, 60 / rectangle.height));
          const padding = 24;
          const canvas = createCanvas(
            Math.ceil(rectangle.width * scale + padding * 2),
            Math.ceil(rectangle.height * scale + padding * 2),
          );
          const context = canvas.getContext("2d");
          context.fillStyle = "white";
          context.fillRect(0, 0, canvas.width, canvas.height);
          context.drawImage(
            decoded[variant],
            rectangle.left,
            rectangle.top,
            rectangle.width,
            rectangle.height,
            padding,
            padding,
            rectangle.width * scale,
            rectangle.height * scale,
          );
          await input.worker.setParameters({
            tessedit_pageseg_mode: psm,
            tessedit_char_whitelist: problem.cell.key === "unit" ? "" : "0123456789.,-()",
            preserve_interword_spaces: "1",
            user_defined_dpi: "300",
          });
          const bytes = canvas.toBuffer("image/png");
          const read = await input.worker.recognize(bytes);
          remaining--;
          const text = read.data.text.trim();
          const value = parseOcrCellValue(text, problem.cell.key);
          item.attempts.push({
            variant,
            psm: psmName,
            text,
            confidence: read.data.confidence,
            value,
          });
          if (input.artifactDirectory)
            await writeFile(
              path.join(
                input.artifactDirectory,
                `${evidence.length}-${problem.cell.key}-${variant}-psm${psmName}.png`,
              ),
              bytes,
            );
        }
        const valid = item.attempts.filter(
          (attempt) =>
            attempt.value !== null &&
            (problem.cell.key === "unit" ||
              rowConsistent(problem.row, { cell: problem.cell, value: attempt.value }) !== false),
        );
        const values = new Set(valid.map((attempt) => attempt.value));
        if (values.size === 1 && valid.length >= 2) {
          selected = valid[0];
          break;
        }
        if (remaining <= 0) break;
      }
      if (selected?.value !== null && selected?.value !== undefined) {
        problem.cell.rawText = selected.text;
        problem.cell.value = selected.value;
        item.selectedText = selected.text;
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
        path.join(input.artifactDirectory, "cells.json"),
        JSON.stringify(evidence, null, 2),
      );
  }
  return evidence;
};
