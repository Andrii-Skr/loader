import { createCanvas } from "@napi-rs/canvas";
import type { Worker } from "tesseract.js";
import { expect, it, vi } from "vitest";
import { hasConsistentPrintedAmount, planOcrCellRetries, retryOcrTableCells } from "./ocr-cells";
import type { OcrTableCell, OcrTableLayout } from "./scan-layout";

const layout = (price = "1671", known: string | null = null): OcrTableLayout => ({
  legacy: true,
  footer: "Итого:110286-00",
  rectangle: { left: 0, top: 0, width: 400, height: 100 },
  rows: [
    {
      lineNo: "9",
      description: "Печать Демо",
      rawText: `9 Печать Демо шт 6600 ${price} 110286-00`,
      cells: (
        [
          ["unit", "шт", "шт"],
          ["quantity", "6600", "6600"],
          ["unitPrice", price, known],
          ["amount", "110286-00", "110286.00"],
        ] as const
      ).map(
        ([key, rawText, value], index): OcrTableCell => ({
          key,
          rawText,
          value,
          words: [{ text: rawText, x: index * 80, y: 20, width: 70, height: 20, confidence: 99 }],
          rectangle: { left: index * 80, top: 10, width: 80, height: 40 },
        }),
      ),
    },
  ],
});
const image = () => createCanvas(400, 100).toBuffer("image/png");
const workerWith = (texts: string[]) => {
  const recognize = vi.fn();
  for (const text of texts) recognize.mockResolvedValueOnce({ data: { text, confidence: 99 } });
  recognize.mockResolvedValue({ data: { text: "unreadable", confidence: 99 } });
  return { recognize, setParameters: vi.fn(async () => ({})) } as unknown as Pick<
    Worker,
    "recognize" | "setParameters"
  >;
};

it("re-OCRs a malformed high-confidence price and accepts only fresh agreeing physical-cell reads", async () => {
  const table = layout();
  const worker = workerWith(["16-71", "16-71"]);
  const evidence = await retryOcrTableCells({
    layout: table,
    worker,
    original: image(),
    processed: image(),
    width: 400,
    height: 100,
  });
  expect(table.rows[0].cells.find((cell) => cell.key === "unitPrice")).toMatchObject({
    rawText: "16-71",
    value: "16.71",
  });
  expect(worker.recognize).toHaveBeenCalledTimes(2);
  expect(evidence[0]).toMatchObject({
    lineNo: "9",
    field: "unitPrice",
    originalText: "1671",
    sourceWidth: 400,
    sourceHeight: 100,
    selectedText: "16-71",
  });
  expect(evidence[0].attempts.map((attempt) => attempt.variant)).toEqual(["original", "processed"]);
});

it("retries arithmetic conflicts independently of confidence and keeps contradictory reads unresolved", async () => {
  const table = layout("9.00", "9.00");
  for (const cell of table.rows[0].cells) {
    if (cell.key === "quantity") {
      cell.value = "100";
      cell.rawText = "100";
    }
    if (cell.key === "amount") {
      cell.value = "1000.50";
      cell.rawText = "1000.50";
    }
  }
  table.rows[0].cells.sort(
    (left, right) => Number(right.key === "unitPrice") - Number(left.key === "unitPrice"),
  );
  expect(planOcrCellRetries(table).some((problem) => problem.reason === "arithmetic")).toBe(true);
  const worker = workerWith(["10.00", "10.01", "10.00", "10.01", "10.00", "10.01"]);
  await retryOcrTableCells({
    layout: table,
    worker,
    original: image(),
    processed: image(),
    width: 400,
    height: 100,
    recognitionBudget: 6,
  });
  expect(worker.recognize).toHaveBeenCalledTimes(6);
  expect(table.rows[0].cells.find((cell) => cell.key === "unitPrice")?.rawText).toBe("9.00");
});

it("prioritizes invalid cell formats ahead of earlier valid rows and respects the page budget", async () => {
  const table = layout();
  const first = structuredClone(table.rows[0]);
  first.lineNo = "1";
  const firstPrice = first.cells.find((cell) => cell.key === "unitPrice");
  if (!firstPrice) throw new Error("Missing fixture price");
  firstPrice.value = "16.70";
  table.rows.unshift(first);
  expect(planOcrCellRetries(table)[0].row.lineNo).toBe("9");
  const worker = workerWith([]);
  await retryOcrTableCells({
    layout: table,
    worker,
    original: image(),
    processed: image(),
    width: 400,
    height: 100,
    recognitionBudget: 4,
  });
  expect(worker.recognize).toHaveBeenCalledTimes(4);
  expect(table.rows[1].cells.find((cell) => cell.key === "unitPrice")?.value).toBeNull();
});

it("checks finite positive quantities without fabricating a missing decimal separator", () => {
  expect(hasConsistentPrintedAmount("6600", "16.71", "110286")).toBe(true);
  expect(hasConsistentPrintedAmount("6600", "1671", "110286")).toBe(false);
  expect(hasConsistentPrintedAmount("0", "16.71", "0")).toBe(false);
  expect(hasConsistentPrintedAmount("NaN", "1", "1")).toBe(false);
});

it("retains accounting-negative indicators during OCR and never converts them into positive money", async () => {
  const table = layout("(16.71)");
  const worker = workerWith(Array(6).fill("(16.71)"));
  await retryOcrTableCells({
    layout: table,
    worker,
    original: image(),
    processed: image(),
    width: 400,
    height: 100,
    recognitionBudget: 6,
  });
  expect(worker.setParameters).toHaveBeenCalledWith(
    expect.objectContaining({ tessedit_char_whitelist: "0123456789.,-()" }),
  );
  expect(table.rows[0].cells.find((cell) => cell.key === "unitPrice")).toMatchObject({
    rawText: "(16.71)",
    value: null,
  });
});
