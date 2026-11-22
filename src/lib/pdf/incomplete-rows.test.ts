import { describe, expect, it } from "vitest";
import { preserveIncompleteRows } from "./incomplete-rows";
import { parseRuPaymentInvoice } from "./invoice-ru";
import { completeScannedPaymentRows, readScannedInvoiceRows } from "./scanned-invoice-rows";

const invoice = (rows: string) => `ООО "Демо"
Адрес: тестовый
ИНН 1111111117 КПП 111111111
Счет № 157 от 17 апреля 2026 г.
Плательщик: ООО "Демо-пресса"
Грузополучатель: ООО "Демо-пресса"
№ Наименование товара Единица измерения Количество Цена Сумма
${rows}
Итого: 120-00
Итого НДС: 20-00
Всего к оплате: 120-00
Всего наименований 2`;

describe("incomplete invoice rows", () => {
  it("retains an entire source row when its price loses the decimal separator", () => {
    const parsed = parseRuPaymentInvoice(
      invoice('1 Печать "Демо" №1 шт 1 60-00 60-00\n2 Печать "Демо" №2 шт 1 6000 60-00'),
    );
    expect(parsed.lineItems).toHaveLength(1);
    expect(parsed.incompleteLineItems).toEqual([
      expect.objectContaining({
        lineNo: 2,
        quantity: "1",
        unitPrice: null,
        lineBaseAmount: "50.00",
        lineVatAmount: "10.00",
        lineTotalAmount: "60.00",
        rawRowText: expect.stringContaining("6000"),
      }),
    ]);
    expect(parsed.reviewRequired).toBe(true);
  });
  it("keeps empty canonical table cells without shifting later columns", () => {
    const parsed = parseRuPaymentInvoice(
      invoice('1\tПечать "Демо" №1\tшт\t1\t60-00\t60-00\n2\tПечать "Демо" №2\tшт\t1\t\t60-00'),
    );
    expect(parsed.incompleteLineItems?.[0]).toMatchObject({
      lineNo: 2,
      quantity: "1",
      unitPrice: null,
      lineTotalAmount: "60.00",
    });
  });
  it("does not manufacture a missing row amount from quantity and price", () => {
    const parsed = parseRuPaymentInvoice(
      invoice('1\tПечать "Демо" №1\tшт\t1\t60-00\t60-00\n2\tПечать "Демо" №2\tшт\t1\t60-00\t'),
    );
    expect(parsed.incompleteLineItems?.[0]).toMatchObject({
      unitPrice: "60.00",
      lineTotalAmount: null,
      lineVatAmount: null,
    });
    expect(parsed.reviewRequired).toBe(true);
  });

  it("fills a scanned row amount only when the printed subtotal corroborates it", () => {
    const text = invoice(
      '1\tПечать "Демо" №1\tшт\t1\t60-00\t60-00\n2\tПечать "Демо" №2\tшт\t2\t30-00\t',
    );
    const parsed = completeScannedPaymentRows(parseRuPaymentInvoice(text));
    expect(parsed.incompleteLineItems?.[0]).toMatchObject({
      lineNo: 2,
      quantity: "2",
      unitPrice: "30.00",
      lineBaseAmount: "50.00",
      lineVatAmount: "10.00",
      lineTotalAmount: "60.00",
      inferredFields: ["lineTotalAmount", "lineVatAmount", "lineBaseAmount"],
    });
    expect(
      completeScannedPaymentRows(parseRuPaymentInvoice(text.replace("30-00", "31-00")))
        .incompleteLineItems?.[0]?.lineTotalAmount,
    ).toBeNull();
  });

  it("keeps both physical rows when the header or footer parser rejects the scan", () => {
    const rows = readScannedInvoiceRows(
      '\tПечать "Демо" №1\tшт\t2\t\t60,00\n2\tПечать "Демо" №2\tшт\t\t30,00\t60,00',
    );
    expect(rows).toMatchObject([
      { lineNo: 1, sourceLineNo: null, quantity: "2", unitPrice: null, lineBaseAmount: "60.00" },
      { lineNo: 2, sourceLineNo: 2, quantity: null, unitPrice: "30.00", lineBaseAmount: "60.00" },
    ]);
  });
  it("retains physical rows with unreadable or repeated printed ordinals", () => {
    const parsed = parseRuPaymentInvoice(invoice('1 Печать "Демо" №1 шт 1 60-00 60-00'));
    const retained = preserveIncompleteRows(
      parsed,
      "???\tUnknown row\tшт\t1\t\t60-00\n1\tKnown row\tшт\t1\t60-00\t60-00\n1\tRepeated ordinal\tшт\t1\t\t60-00",
      [],
    );
    expect(retained.lineItems).toHaveLength(1);
    expect(retained.incompleteLineItems).toHaveLength(2);
    expect(retained.incompleteLineItems?.map((row) => row.description)).toEqual([
      "Unknown row",
      "Repeated ordinal",
    ]);
    expect(retained.incompleteLineItems?.map((row) => row.sourceLineNo)).toEqual([null, 1]);
    expect(
      new Set(
        [...retained.lineItems, ...(retained.incompleteLineItems ?? [])].map((row) => row.lineNo),
      ).size,
    ).toBe(3);
    expect(retained.reviewRequired).toBe(true);
  });

  it("retains modern quantity-first rows with ordinal rule remnants and missing price separators", () => {
    const source = `Счет на оплату № 52 от 16 апреля 2026 г.
Поставщик (Исполнитель): ООО "Демо", ИНН 1111111117
Покупатель (Заказчик): ООО "Демо-пресса", ИНН 2222222223
Основание: Договор
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
1 _ Печать обложки 2 400 шт 313 7 500,00
_ 2 Печать обложки 3.000 шт 290 8 700,00
Итого: 16200,00
Сумма НДС 22%: 3564,00
Всего к оплате: 19764,00
Всего наименований 2`;
    const parsed = parseRuPaymentInvoice(source);
    expect(parsed.incompleteLineItems).toHaveLength(2);
    expect(parsed.incompleteLineItems?.[0]).toMatchObject({
      lineNo: 1,
      quantity: "2400",
      unitPrice: null,
      lineBaseAmount: "7500.00",
    });
    expect(parsed.incompleteLineItems?.[1]).toMatchObject({
      lineNo: 2,
      quantity: null,
      unitPrice: null,
      lineBaseAmount: "8700.00",
    });
    expect(parsed.reviewRequired).toBe(true);
  });

  it("does not guess a thousands separator and keeps a consistent printed decimal quantity", () => {
    const base = parseRuPaymentInvoice(invoice(""));
    const conflicting = preserveIncompleteRows(
      base,
      "1\tПечать обложки\tшт\t3.000\t2,90\t8700,00",
      [],
    );
    expect(conflicting.incompleteLineItems?.[0]).toMatchObject({
      quantity: null,
      unitPrice: "2.90",
      lineTotalAmount: "8700.00",
    });
    const consistent = preserveIncompleteRows(
      base,
      "1\tПечать обложки\tшт\t3.000\t20,00\t60,00",
      [],
    );
    expect(consistent.incompleteLineItems?.[0]?.quantity).toBe("3.000");
    expect(conflicting.incompleteLineItems?.[0]?.rawRowText).toContain("3.000");
  });

  it("a fresh valid price restores the complete row without zero placeholders", () => {
    const parsed = parseRuPaymentInvoice(
      invoice('1 Печать "Демо" №1 шт 1 60-00 60-00\n2 Печать "Демо" №2 шт 1 60-00 60-00'),
    );
    expect(parsed.lineItems).toHaveLength(2);
    expect(parsed.incompleteLineItems).toBeUndefined();
    expect(parsed.reviewRequired).toBe(false);
  });
});
