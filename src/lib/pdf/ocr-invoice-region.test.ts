import { createCanvas } from "@napi-rs/canvas";
import type { Worker } from "tesseract.js";
import { describe, expect, it, vi } from "vitest";
import { findRuledCellInterior, recoverRuledInvoiceCells } from "./ocr-invoice-region";
import { detectAndParseDocument } from "./registry";
import { type OcrTableLayout, type OcrWord, renderScanTable } from "./scan-layout";

const word = (text: string, x: number, width = 20): OcrWord => ({
  text,
  x,
  y: 20,
  width,
  height: 24,
  confidence: 95,
  lineKey: "1:1:1:1",
});
const image = (rule: boolean) => {
  const canvas = createCanvas(220, 80);
  const context = canvas.getContext("2d");
  context.fillStyle = "white";
  context.fillRect(0, 0, 220, 80);
  context.fillStyle = "black";
  context.fillRect(169, rule ? 4 : 20, 2, rule ? 62 : 24);
  return { bytes: canvas.toBuffer("image/png"), pixels: context.getImageData(0, 0, 220, 80).data };
};
const priceWord = word("5,001", 120, 52);
const makeLayout = (): OcrTableLayout => ({
  legacy: false,
  rectangle: { left: 0, top: 0, width: 220, height: 60 },
  footer: "Итого: 10,00",
  rows: [
    {
      lineNo: "1",
      description: 'Газета "Тест" №1',
      rawText: "source",
      cells: [
        {
          key: "quantity",
          rawText: "2",
          value: "2",
          words: [word("2", 80)],
          rectangle: { left: 80, top: 15, width: 30, height: 40 },
        },
        {
          key: "unit",
          rawText: "І шт",
          value: null,
          words: [word("І", 105, 2), word("шт", 110)],
          rectangle: { left: 105, top: 15, width: 30, height: 40 },
        },
        {
          key: "unitPrice",
          rawText: "5,001",
          value: null,
          words: [priceWord],
          rectangle: { left: 120, top: 15, width: 55, height: 40 },
        },
        {
          key: "amount",
          rawText: "10,00",
          value: "10.00",
          words: [word("10,00", 180)],
          rectangle: { left: 180, top: 15, width: 35, height: 40 },
        },
      ],
    },
  ],
});
const wrap = (table: string) => `Счет № 73 от 1 мая 2031 г.
Поставщик (Исполнитель): ООО "Печать", ИНН 1111111117
Покупатель (Заказчик): ООО "Пресса", ИНН 2222222223
Основание: Договор
${table}
Без НДС Всего к оплате: 10,00`;

describe("physical ruled invoice cells", () => {
  it("clips an attached vertical frame only when it continues beyond the glyph box", () => {
    const rectangle = findRuledCellInterior(image(true).pixels, 220, 80, [priceWord]);
    expect(rectangle).toEqual({ left: 118, top: 18, width: 49, height: 28 });
    expect(findRuledCellInterior(image(false).pixels, 220, 80, [priceWord])).toBeNull();
  });
  it("does not crop a genuine final digit or an unruled token", () => {
    expect(findRuledCellInterior(image(false).pixels, 220, 80, [word("5,01", 120, 52)])).toBeNull();
    expect(findRuledCellInterior(image(true).pixels, 220, 80, [])).toBeNull();
  });
  it("uses two agreeing fresh physical reads before completing a row and clearing review", async () => {
    const layout = makeLayout();
    expect(detectAndParseDocument(wrap(renderScanTable(layout))).parsed.lineItems).toHaveLength(0);
    const recognize = vi.fn().mockResolvedValue({ data: { text: "5,00", confidence: 96 } });
    const worker = {
      recognize,
      setParameters: vi.fn().mockResolvedValue(undefined),
    } as unknown as Pick<Worker, "recognize" | "setParameters">;
    const calls = await recoverRuledInvoiceCells({
      layout,
      words: [],
      worker,
      original: image(true).bytes,
      processed: image(true).bytes,
      width: 220,
      height: 80,
    });
    expect(calls).toBe(2);
    expect(recognize).toHaveBeenCalledTimes(2);
    const parsed = detectAndParseDocument(wrap(renderScanTable(layout))).parsed;
    expect(parsed.lineItems).toHaveLength(1);
    expect(parsed.lineItems[0]).toMatchObject({
      quantity: "2",
      unitPrice: "5.00",
      lineTotalAmount: "10.00",
    });
    expect(parsed.reviewRequired).toBe(false);
  });
  it("retains the raw uncertain value on disagreement and respects the retry budget", async () => {
    const layout = makeLayout();
    const recognize = vi
      .fn()
      .mockResolvedValueOnce({ data: { text: "5,00" } })
      .mockResolvedValueOnce({ data: { text: "5,01" } });
    const worker = {
      recognize,
      setParameters: vi.fn().mockResolvedValue(undefined),
    } as unknown as Pick<Worker, "recognize" | "setParameters">;
    await recoverRuledInvoiceCells({
      layout,
      words: [],
      worker,
      original: image(true).bytes,
      processed: image(true).bytes,
      width: 220,
      height: 80,
      recognitionBudget: 2,
    });
    expect(layout.rows[0].cells[2].rawText).toBe("5,001");
    expect(layout.rows[0].cells[2].value).toBeNull();
    expect(detectAndParseDocument(wrap(renderScanTable(layout))).parsed.reviewRequired).toBe(true);
    recognize.mockClear();
    await recoverRuledInvoiceCells({
      layout,
      words: [],
      worker,
      original: image(true).bytes,
      processed: image(true).bytes,
      width: 220,
      height: 80,
      recognitionBudget: 1,
    });
    expect(recognize).not.toHaveBeenCalled();
  });
});
