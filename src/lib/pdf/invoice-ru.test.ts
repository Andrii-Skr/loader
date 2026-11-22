import { describe, expect, it } from "vitest";

import { parseRuInvoiceXls } from "@/lib/pdf/invoice-ru";
import { parsePublicationIssueDescriptionRuV1 } from "@/lib/pdf/parser-ru";
import { detectAndParseDocument } from "@/lib/pdf/registry";
import { XLSX } from "@/lib/pdf/spreadsheet";

// Fictional examples of the supported layouts; no source documents or OCR data.
const invoice = ({
  number = "ТЕСТ-0000123",
  date = "12 мая 2031",
  rows = '1 Типографские работы по печати журнала "Демо" №12 (ф.А5, пол.64+4) (заказ 900) 5 700 экз 11,60 66 120,00',
  summary = "Итого: 66 120,00\nВ том числе НДС 22%: 11 923,28\nВсего к оплате: 66 120,00",
  count = 1,
} = {}) => `Банк получателя ИНН 3333333330 КПП 333333333
Счет на оплату № ${number} от ${date} г.
Поставщик
(Исполнитель):
ООО "Демо-печать", ИНН 1111111117, КПП 111111111, Адрес поставщика
Покупатель
(Заказчик):
ООО "Демо-пресса", ИНН 2222222223, КПП 222222222, Адрес покупателя
Основание: Договор № 99
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
${rows}
${summary}
Всего наименований ${count}, на сумму 66 120,00 руб.`;

const parse = (text: string) => detectAndParseDocument(text).parsed;

describe("RU payment invoices", () => {
  it("detects an ordinary RU invoice before the partial VAT-invoice markers", () => {
    const detected = detectAndParseDocument(invoice());
    expect(detected).toMatchObject({
      contour: "RU",
      documentTypeId: 2,
      parserVersion: "invoice-ru-pdf-v1",
      lookupLocale: "ru-RU",
    });
    expect(detected.parsed).toMatchObject({
      documentNumber: "ТЕСТ-0000123",
      documentDate: "12.05.2031",
      supplier: { name: 'ООО "Демо-печать"', taxId: "1111111117", kpp: "111111111" },
      recipient: { name: 'ООО "Демо-пресса"', taxId: "2222222223", kpp: "222222222" },
      baseAmount: "54196.72",
      vatAmount: "11923.28",
      totalAmount: "66120.00",
      reviewRequired: false,
    });
    expect(detected.parsed.lineItems[0]).toMatchObject({
      quantity: "5700",
      unitName: "экз",
      unitPrice: "11.60",
      vatRate: "22",
      lineBaseAmount: "54196.72",
      lineVatAmount: "11923.28",
      lineTotalAmount: "66120.00",
    });
    expect(
      detected.parsePublicationIssueDescription(
        detected.parsed.lineItems[0]?.description ?? "",
        detected.parsed.documentDate,
      ),
    ).toMatchObject({ publicationName: "Демо", canonicalIssueNumber: "12-31" });
  });

  it("parses VAT added on top, fractional quantities and thousand-copy units", () => {
    const parsed = parse(
      invoice({
        rows: '1 Газета "Демо" № 15 9,9 10^3 экз 2 950,00 29 205,00',
        summary: "Итого: 29 205,00 Сумма НДС 22%: 6 425,10 Всего к оплате: 35 630,10",
      }),
    );
    expect(parsed).toMatchObject({
      baseAmount: "29205.00",
      vatAmount: "6425.10",
      totalAmount: "35630.10",
      reviewRequired: false,
    });
    expect(parsed.lineItems[0]).toMatchObject({
      quantity: "9.9",
      description: 'Газета "Демо" № 15',
      unitName: "10^3 экз",
      lineBaseAmount: "29205.00",
      lineVatAmount: "6425.10",
      lineTotalAmount: "35630.10",
    });
  });

  it("keeps wrapped rows and reconciles VAT rounding across multiple rows", () => {
    const parsed = parse(
      invoice({
        count: 3,
        rows: "1 Журнал «Демо»\n№17/1 Спецвыпуск «Весна» 1 шт 1,00 1,00\n2 Журнал «Демо» №17/2 1 шт 1,00 1,00\n3 Журнал «Демо» №17/3 1 шт 1,00 1,00",
        summary: "Итого: 3,00 В том числе НДС 22%: 0,54 Всего к оплате: 3,00",
      }),
    );
    expect(parsed.lineItems.map((line) => line.lineVatAmount)).toEqual(["0.18", "0.18", "0.18"]);
    expect(parsed.lineItems[0]?.description).toBe("Журнал «Демо» №17/1 Спецвыпуск «Весна»");
    expect(parsed.reviewRequired).toBe(false);
  });

  it("supports invoices without VAT and numeric dates", () => {
    expect(
      parse(
        invoice({
          date: "12.05.2031",
          summary: "Итого: 66 120,00 Без НДС Всего к оплате: 66 120,00",
        }),
      ),
    ).toMatchObject({
      documentDate: "12.05.2031",
      baseAmount: "66120.00",
      vatAmount: "0.00",
      reviewRequired: false,
    });
  });

  it("flags missing rows, a mismatched total and missing tables", () => {
    expect(parse(invoice({ count: 2 })).reviewRequired).toBe(true);
    expect(
      parse(invoice().replace("Всего к оплате: 66 120,00", "Всего к оплате: 66 121,00"))
        .reviewRequired,
    ).toBe(true);
    expect(parse(invoice({ rows: "unreadable row" })).reviewRequired).toBe(true);
  });

  it("does not allocate all footer VAT to an incomplete table", () => {
    const parsed = parse(
      invoice({
        rows: '1 Газета "Демо" № 1 1 шт 10,00 10,00',
        count: 2,
        summary: "Итого: 20,00 Сумма НДС 22%: 4,40 Всего к оплате: 24,40",
      }),
    );
    expect(parsed.reviewRequired).toBe(true);
    expect(parsed.lineItems[0]?.lineVatAmount).toBe("2.20");
  });

  it("rejects invalid dates and missing VAT summaries", () => {
    expect(() => parse(invoice({ date: "31 февраля 2031" }))).toThrow("invalidDocumentDate");
    expect(() => parse(invoice({ summary: "Итого: 66 120,00 Всего к оплате: 66 120,00" }))).toThrow(
      "VAT summary",
    );
  });

  it("rejects multiple invoices instead of silently saving only the first", () => {
    expect(() => parse(`${invoice()}\n${invoice({ number: "2" })}`)).toThrow(
      expect.objectContaining({ code: "multipleInvoicesInFile" }),
    );
    expect(() =>
      parse(
        "Предварительный счет NQ123 Дата 01.05.2031\nПредварительный счет N2124 Дата 02.05.2031",
      ),
    ).toThrow(expect.objectContaining({ code: "multipleInvoicesInFile" }));
  });
});

const spreadsheet = (missingQuantity = false) => {
  const rows = [
    ["Поставщик :", 'ООО "Демо-печать"'],
    ["ИНН/КПП :", "1111111117/111111111"],
    ["Счет №", "9000", "от", "27 апреля 2031 г."],
    ["Плательщик:", 'ООО "Демо-пресса", ИНН 2222222223, КПП 222222222'],
    [
      "№ п/п",
      "ПРЕДМЕТ СЧЕТА",
      "Ед. изм.",
      "Коли- чество",
      "Цена",
      "Ставка НДС",
      "Сумма НДС",
      "Сумма руб. коп.",
    ],
    [1, 2, 3, 4, 5, 6, 7, 8],
    [1, '500 Журнал "Демо-сказки" №6', "шт", missingQuantity ? "" : 100, 10, "22%", 220, 1220],
    [2, '501 Журнал "Демо-игры" №6', "шт", 200, 10, "22%", 440, 2440],
    ["ИТОГО:", "", "", "", "", "", 660, 3660],
  ];
  const sheet = XLSX.utils.aoa_to_sheet(rows.map((row) => row.flatMap((cell) => ["", cell, ""])));
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, "Счет");
  return XLSX.write(workbook, { type: "buffer", bookType: "biff8" }) as Buffer;
};

describe("RU XLS invoices", () => {
  it("reads CP1251 cells, skips numbering headers and preserves explicit row VAT", () => {
    const parsed = parseRuInvoiceXls(spreadsheet());
    expect(parsed).toMatchObject({
      documentNumber: "9000",
      documentDate: "27.04.2031",
      baseAmount: "3000.00",
      vatAmount: "660.00",
      totalAmount: "3660.00",
      reviewRequired: false,
    });
    expect(parsed.supplier).toEqual({
      name: 'ООО "Демо-печать"',
      taxId: "1111111117",
      kpp: "111111111",
    });
    expect(parsed.lineItems).toHaveLength(2);
    expect(parsed.lineItems[0]).toMatchObject({
      description: 'Журнал "Демо-сказки" №6',
      quantity: "100",
      unitPrice: "10",
      lineBaseAmount: "1000.00",
      lineVatAmount: "220.00",
      lineTotalAmount: "1220.00",
    });
  });

  it("does not shift later columns into a missing quantity cell", () => {
    expect(() => parseRuInvoiceXls(spreadsheet(true))).toThrow("quantity");
  });
});

describe("older scanned RU invoice layouts", () => {
  it("recovers an unnumbered first row and wrapped issue only when they reconcile with the footer", () => {
    const source = `ООО "Демо-печать"
Адрес: Адрес поставщика
ИНН 1111111117 КПП 111111111
Счет № 9150 от 7 апреля 2031 г.
Плательщик: ООО "Демо-пресса"
Грузополучатель: ООО "Демо-пресса"
Наименование Единица Коли-
№ изме- чество Цена Сумма
товара рения
Печать журнала №17 ШT 100 12-20 1220-00
2 Печать газеты №18 WT 200 12-20 2440-00
3 Печать сборника № 50 12-20
19 ШТ 610-00
Итого: 4270-00
Итого НДС: 770-00
Всего к оплате: 4270-00
Всего наименований 3`;
    const parsed = parse(source);
    expect(
      parsed.lineItems.map((row) => [
        row.lineNo,
        row.description,
        row.quantity,
        row.unitPrice,
        row.lineTotalAmount,
      ]),
    ).toEqual([
      [1, "Печать журнала №17", "100", "12.20", "1220.00"],
      [2, "Печать газеты №18", "200", "12.20", "2440.00"],
      [3, "Печать сборника № 19", "50", "12.20", "610.00"],
    ]);
    expect(parsed.incompleteLineItems).toBeUndefined();
    expect(parsed.reviewRequired).toBe(true);

    const conflicting = parse(source.replace("19 ШТ 610-00", "19 ШТ 610-10"));
    expect(conflicting.lineItems.map((row) => row.lineNo)).toEqual([2]);
    expect(conflicting.incompleteLineItems?.map((row) => row.lineNo)).toEqual([3]);
  });

  it("preserves legible unit-first rows and requires review when OCR loses rows", () => {
    const parsed = parse(`ООО "Демо-печать"
Адрес: Адрес поставщика
ИНН 1111111117 КПП 111111111
СЧЕТ Мо 9020 от 7 Апреля 2031 г.
Плательщик: ООО "Демо-пресса"
Грузополучатель: ООО "Демо-пресса"
№ Наименование товара Единица измерения Количество Цена Сумма
1|Печать "Демо" №9 шт 100 12-20 1220-00
2 unreadable row
Итого: 3660-00 Итого НДС: 660-00 Всего к оплате: 3660-00
Всего наименований 2`);
    expect(parsed).toMatchObject({
      documentNumber: "9020",
      documentDate: "07.04.2031",
      baseAmount: "3000.00",
      vatAmount: "660.00",
      totalAmount: "3660.00",
      reviewRequired: true,
    });
    expect(parsed.lineItems[0]).toMatchObject({
      quantity: "100",
      unitPrice: "12.20",
      lineBaseAmount: "1000.00",
      lineVatAmount: "220.00",
      lineTotalAmount: "1220.00",
    });
    expect(parsed.supplier.taxId).toBe("1111111117");
    expect(parsed.recipient.taxId).toBeNull();
  });

  it("never assigns buyer tax IDs to the seller in the legacy form", () => {
    const parsed = parse(`Продавец ООО "Демо-печать" Адрес поставщика
ИНН/КПП 1111111117/111111111
Счет № 9021 от 2 июня 2031 г.
Плательщик ООО "Демо-пресса", ИНН 2222222223, КПП 222222222
Адрес покупателя
660.00 3660.00 Всего no счету:`);
    expect(parsed.supplier).toMatchObject({ taxId: "1111111117", kpp: "111111111" });
    expect(parsed.recipient).toMatchObject({ taxId: "2222222223", kpp: "222222222" });
    expect(parsed.lineItems).toEqual([]);
    expect(parsed.reviewRequired).toBe(true);
  });
});

it("parses an explicit VAT table with wrapped descriptions in a scanned invoice", () => {
  const parsed = parse(`Продавец ООО "Демо-печать"
Адрес поставщика
ИНН/КПП 1111111117/111111111
Счет № 09139 от 28 октября 2031 г.
Плательшик ООО "Демо-пресса", ИНН 2222222223, КПП 222222222
Адрес покупателя
ПРЕДМЕТ СЧЕТА Ед. Коли-чество Цена Ставка НДС Сумма НДС Сумма
1 653 Журнал "Демо
сказки" №12 wr 100.00 10.00 22% 220.00 1220.00
2 654 Журнал "Демо игры" №12 WT 200.00 10.00 22% 440.00 2440.00
Итого: 660.00 3660.00
Всего по счету:`);
  expect(parsed.documentNumber).toBe("09139");
  expect(parsed.lineItems.map((line) => line.description)).toEqual([
    'Журнал "Демо сказки" №12',
    'Журнал "Демо игры" №12',
  ]);
  expect(parsed.lineItems.map((line) => line.quantity)).toEqual(["100.00", "200.00"]);
  expect(parsed.lineItems.map((line) => line.lineVatAmount)).toEqual(["220.00", "440.00"]);
  expect(parsed.reviewRequired).toBe(false);
});

it("recovers a one-row VAT table and mixed-script tax labels when the footer confirms the row", () => {
  const source = `Продавец ООО "Демо-печать"
Адрес поставщика
ИHH/KПП 1111111117/111111111
Счет № 139 от 28 октября 2031 г.
Плательшик ООО "Демо-пресса", ИHН 2222222223, KПП 222222222
Адрес покупателя
ПРЕДМЕТ СЧЕТА Ed. Коли- Цена Став- Сумма НДС Сумма руб.
1 2 3 4 5 6 7 8
1 658 Журнал "Демо сказки" №12 W 500.00 10.00 226 1100.00 6100.00
ИТОГО: 1100.00 6100.00
Всего по счету:
В том числе НДС 22% - одна тысяча сто рублей`;
  const parsed = parse(source);
  expect(parsed).toMatchObject({
    supplier: { taxId: "1111111117", kpp: "111111111" },
    recipient: { name: 'ООО "Демо-пресса"', taxId: "2222222223", kpp: "222222222" },
    reviewRequired: true,
    lineItems: [
      {
        description: '658 Журнал "Демо сказки" №12',
        unitName: "шт",
        quantity: "500.00",
        unitPrice: "10.00",
        vatRate: "22",
        lineBaseAmount: "5000.00",
        lineVatAmount: "1100.00",
        lineTotalAmount: "6100.00",
      },
    ],
  });
  expect(parsed.incompleteLineItems).toBeUndefined();
  expect(
    parsePublicationIssueDescriptionRuV1(parsed.lineItems[0].description, parsed.documentDate),
  ).toMatchObject({ publicationName: "Демо сказки", rawIssueNumber: "12" });
  const mismatch = parse(source.replace("226 1100.00", "226 1099.99"));
  expect(mismatch.lineItems).toHaveLength(0);
  expect(mismatch.incompleteLineItems).toHaveLength(1);
});

it("parses a preliminary invoice without consuming quantity digits as part of the price", () => {
  const detected =
    detectAndParseDocument(`ИНН 1111111117 КПП 111111111 Р/счет № 12345678901234567890
Предварительный счет №[193 | Дата| 23.10.2031 |г.
Заказчик ООО "Демо-пресса"
Плательщик ООО "Демо-пресса"
№ Наименование заказа Тираж в блоках Тираж общий Сумма НДС ВСЕГО
260341 Демо сканвордов №23 13000X1 13 000 130 000,00 28 600,00 158 600,00
Всего к оплате: 130 000,00 28 600,00 158 600,00`);
  expect(detected.parsed).toMatchObject({
    documentNumber: "193",
    documentDate: "23.10.2031",
    totalAmount: "158600.00",
    reviewRequired: true,
    supplier: { name: "", taxId: "1111111117" },
  });
  expect(detected.parsed.lineItems[0]).toMatchObject({
    quantity: "13000",
    description: "Демо сканвордов №23",
    lineBaseAmount: "130000.00",
    lineVatAmount: "28600.00",
    unitPrice: "10",
  });
});

it("does not treat a supplier postal code as the preliminary invoice order number", () => {
  const parsed = parse(`Акционерное общество "Демо-печать"
350000 Адрес поставщика ИНН 1111111117 КПП 111111111
Предварительный счет №[194 | Дата| 23.10.2031 |г.
Плательщик ООО "Демо-пресса"
№ Наименование заказа Тираж Сумма НДС ВСЕГО
260342 Демо сканвордов №12 3000X1 3000 30 000,00 6 600,00 36 600 oo}
Всего к оплате: 30 000,00 6 600,00 36 600,00`);
  expect(parsed.lineItems[0]).toMatchObject({
    description: "Демо сканвордов №12",
    quantity: "3000",
    lineTotalAmount: "36600.00",
    sourceRowCode: "260342",
  });
  expect(parsed.reviewRequired).toBe(true);
});

it("retains readable base and VAT when OCR loses a preliminary row total, requiring review", () => {
  const parsed = parse(`Акционерное общество "Демо-печать"
350000 Адрес поставщика ИНН 1111111117 КПП 111111111
Предварительный счет №194 Дата 23.10.2031
Плательщик ООО "Демо-пресса"
№ Наименование заказа Тираж Сумма НДС ВСЕГО
260342 Демо сканвордов №12 ЗОООХ1 3000 30 000,00 6 600,00 unreadable
Всего к оплате: 30 000,00 6 600,00 36 600,00`);
  expect(parsed.lineItems[0]).toMatchObject({
    quantity: "3000",
    lineBaseAmount: "30000.00",
    lineVatAmount: "6600.00",
    lineTotalAmount: "36600.00",
  });
  expect(parsed.reviewRequired).toBe(true);
});

describe("preliminary invoice with a cropped total column", () => {
  const scanned = (rowTotal: string, footerTotal: string) => `Акционерное общество "Демо-печать"
350000 Адрес поставщика ИНН 1111111117 KПП 111111111
Предварительный счет №319 Дата 12.05.2031
Заказчик ООО "Демо-пресса"
Плательщик ООО "Демо-пресса"
ИНН 2222222223
No Наименование заказа Тираж Сумма НДС ВСЕГО
260342 Демо сканвордов № 12 3000X1 3 000 12 345,67 2 716,85 ${rowTotal}
Всего к оплате: 12345,67 2716,85 ${footerTotal}
Заказчик счет получил`;

  it.each([
    ["15062", "15 062,"],
    ["15 062.5", "15 062,5"],
    ["15 062,52", "15 062,"],
  ])("recovers an internally corroborated total from %s / %s, for review", (row, footer) => {
    const source = scanned(row, footer);
    const parsed = parse(source);
    expect(parsed).toMatchObject({
      documentNumber: "319",
      supplier: { taxId: "1111111117", kpp: "111111111" },
      recipient: { name: 'ООО "Демо-пресса"', taxId: "2222222223" },
      baseAmount: "12345.67",
      vatAmount: "2716.85",
      totalAmount: "15062.52",
      reviewRequired: true,
      rawText: source,
      lineItems: [
        {
          description: "Демо сканвордов № 12",
          quantity: "3000",
          lineBaseAmount: "12345.67",
          lineVatAmount: "2716.85",
          lineTotalAmount: "15062.52",
        },
      ],
    });
  });

  it("refuses to infer a total when printed digits or repeated amounts disagree", () => {
    expect(() => parse(scanned("15062", "15 061,"))).toThrow("Field not found: baseAmount");
    expect(() => parse(scanned("15 062.7", "15 062,"))).toThrow("Field not found: baseAmount");
    expect(() => parse(scanned("15062", "15 062,").replace("2716,85", "2716,84"))).toThrow(
      "Field not found: baseAmount",
    );
  });

  it("keeps words separated when OCR joins the payer name across a quote", () => {
    const source = scanned("15062", "15 062,").replace(
      'Плательщик ООО "Демо-пресса"',
      'Плательщик ООО "ИД"Демо-пресса"',
    );
    expect(parse(source).recipient.name).toBe('ООО "ИД" Демо-пресса"');
  });
});

describe("preliminary invoice counterparties", () => {
  const preliminary = (
    supplierRequisites: string,
    buyerRequisites: string,
  ) => `Акционерное общество "Демо-печать"
350000 Адрес поставщика ${supplierRequisites}
Предварительный счет №194 Дата 23.10.2031
Заказчик ООО "Демо-пресса" ${buyerRequisites}
Плательщик ООО "Демо-пресса" ${buyerRequisites}
№ Наименование заказа Тираж Сумма НДС ВСЕГО
260342 Демо сканвордов №12 3000X1 3000 30 000,00 6 600,00 36 600,00
Всего к оплате: 30 000,00 6 600,00 36 600,00`;

  it("keeps buyer tax IDs out of a seller with missing requisites and requires review", () => {
    const parsed = parse(preliminary("", ", ИНН 2222222223, КПП 222222222"));
    expect(parsed.supplier).toEqual({
      name: 'Акционерное общество "Демо-печать"',
      taxId: null,
      kpp: null,
    });
    expect(parsed.recipient).toEqual({
      name: 'ООО "Демо-пресса"',
      taxId: "2222222223",
      kpp: "222222222",
    });
    expect(parsed.reviewRequired).toBe(true);
  });

  it("parses each party's own requisites when both are present", () => {
    const parsed = parse(
      preliminary("ИНН 1111111117 КПП 111111111", ", ИНН 2222222223, КПП 222222222"),
    );
    expect(parsed.supplier).toMatchObject({ taxId: "1111111117", kpp: "111111111" });
    expect(parsed.recipient).toMatchObject({ taxId: "2222222223", kpp: "222222222" });
    expect(parsed.reviewRequired).toBe(false);
  });

  it("does not fill a missing seller KPP from the buyer block", () => {
    const parsed = parse(preliminary("ИНН 1111111117", ", ИНН 2222222223, КПП 222222222"));
    expect(parsed.supplier).toMatchObject({ taxId: "1111111117", kpp: null });
    expect(parsed.recipient.kpp).toBe("222222222");
  });
});

describe("scanner punctuation and ambiguous row numbers", () => {
  const scanned = (
    rows: string,
    count: number,
    total = "3660-00",
    vat = "660-00",
  ) => `ООО "Демо-печать"
Адрес: Адрес поставщика
ИНН 1111111117 КПП 111111111
| СЧЕТ № 9020 от 7 Апреля 2031 г.
Плательщик: ООО "Демо-пресса"
Грузополучатель: ООО "Демо-пресса"
№ Наименование товара Единица измерения Количество Цена Сумма
${rows}
Итого: ${total}
Итого НДС: ${vat}
Всего к оплате: ~~ ${total}
Всего наименований ${count}`;

  it("recovers a Cyrillic З row number and table-rule debris without losing following rows", () => {
    const parsed = parse(
      scanned(
        `1 Печать "Демо" №1 шт 100 12-20 1220-00
„2 Печать "Демо" №2 шт 100 12-20 | 1220-00
З Печать "Демо" №3 шт 100 12-20 1220-00`,
        3,
      ),
    );
    expect(parsed.lineItems.map((line) => line.lineNo)).toEqual([1, 2, 3]);
    expect(parsed.lineItems.map((line) => line.lineTotalAmount)).toEqual([
      "1220.00",
      "1220.00",
      "1220.00",
    ]);
    expect(parsed.reviewRequired).toBe(false);
  });

  it("retains readable rows when one numeric cell is missing, requiring review", () => {
    const parsed = parse(
      scanned(
        `1 Печать "Демо" №1 шт 100 12-20 1220-00
_2 Печать "Демо" №2 шт 100 unreadable 1220-00
__3 Печать "Демо" №3 шт 100 12-20 1220-00`,
        3,
      ),
    );
    expect(parsed.totalAmount).toBe("3660.00");
    expect(parsed.lineItems.map((line) => line.lineNo)).toEqual([1, 3]);
    expect(parsed.reviewRequired).toBe(true);
  });

  it("requires review when OCR drops the leading quantity digit despite balanced amounts", () => {
    const parsed = parse(
      scanned('1 Печать "Демо" №1 шт 000 12-20 1220-00', 1, "1220-00", "220-00"),
    );
    expect(parsed.lineItems[0].quantity).toBe("000");
    expect(parsed.reviewRequired).toBe(true);
  });
});

it("retains wrapped modern scan descriptions and parses cells separated by table borders", () => {
  const text = invoice({
    rows: '| 1 Печать журнала "Демо" №12 | — 5700|экз || 11,60] 66 120,00]\nна бумаге заказчика, шитье',
  }).replace("ИНН 1111111117", "ИНН 11 11111117");
  const parsed = parse(text);
  expect(parsed.supplier.taxId).toBe("1111111117");
  expect(parsed.lineItems).toHaveLength(1);
  expect(parsed.lineItems[0]).toMatchObject({
    description: 'Печать журнала "Демо" №12 на бумаге заказчика, шитье',
    quantity: "5700",
    unitPrice: "11.60",
    lineTotalAmount: "66120.00",
  });
  expect(parsed.reviewRequired).toBe(false);
});

it("does not reinterpret numeric cells of an unreadable row as a new row", () => {
  const parsed = parse(
    invoice({
      rows: '__! Печать журнала "Демо" 5000 wr 2,34 11 700,00\n2 Печать обложки 5000 wr 2,34 11 700,00',
      summary: "Итого: 23 400,00 В том числе НДС 22%: 4219,68 Всего к оплате: 23 400,00",
      count: 2,
    }),
  );
  expect(parsed.lineItems.map((line) => line.lineNo)).toEqual([2]);
  expect(parsed.lineItems[0].description).toBe("Печать обложки");
  expect(parsed.reviewRequired).toBe(true);
});

it.each(["ШT", "WТ", "ET"])(
  "accepts the numeric-column OCR unit alias %s but flags implausible quantities",
  (unit) => {
    const parsed = parse(`ООО "Демо-печать"
Адрес: Адрес поставщика ИНН 1111111117
Счет № 9020 от 7 апреля 2031 г.
Плательщик: ООО "Демо-пресса"
Грузополучатель: ООО "Демо-пресса"
1 Печать "Демо" №1 ${unit} 0006 12-20 1220-00
Итого НДС: 220-00 Всего к оплате: 1220-00
Всего наименований 1`);
    expect(parsed.lineItems).toHaveLength(1);
    expect(parsed.lineItems[0].quantity).toBe("0006");
    expect(parsed.reviewRequired).toBe(true);
  },
);

it("preserves support for a flattened digital table with multiple rows", () => {
  const parsed = parse(
    invoice({
      rows: '1 Газета "Демо" №1 1 шт 10,00 10,00 2 Газета "Демо" №2 1 шт 20,00 20,00',
      summary: "Итого: 30,00 Без НДС Всего к оплате: 30,00",
      count: 2,
    }).replace(/\n/gu, " "),
  );
  expect(parsed.lineItems.map((line) => line.lineTotalAmount)).toEqual(["10.00", "20.00"]);
  expect(parsed.reviewRequired).toBe(false);
});

it("retains an invalid printed INN but requires review instead of accepting a balanced invoice", () => {
  const parsed = parse(invoice().replace("ИНН 1111111117", "ИНН 1111111118"));
  expect(parsed.supplier.taxId).toBe("1111111118");
  expect(parsed.reviewRequired).toBe(true);
});

it("requires review when a decimal-looking quantity conflicts with its printed price and total", () => {
  const parsed = parse(
    invoice({
      rows: "1 Печать обложки 5.000 шт 2,34 11 700,00",
      summary: "Итого: 11 700,00 Без НДС Всего к оплате: 11 700,00",
    }),
  );
  expect(parsed.lineItems[0].quantity).toBe("5.000");
  expect(parsed.reviewRequired).toBe(true);
});

it("normalizes a genuinely printed single-digit numeric day/month without rejecting the OCR identity", () => {
  const parsed = parse(invoice({ date: "9.4.2031" }));
  expect(parsed.documentDate).toBe("09.04.2031");
  expect(parsed.reviewRequired).toBe(false);
  expect(() => parse(invoice({ date: "31.2.2031" }))).toThrow("invalidDocumentDate");
});

it.each([
  ["9.04.2026", "09.04.2026"],
  ["6.05.2026", "06.05.2026"],
])("keeps the printed calendar day when normalizing %s", async (source, expected) => {
  const { parseRuInvoiceDate } = await import("./parser-ru");
  expect(parseRuInvoiceDate(source)).toBe(expected);
  expect(() => parseRuInvoiceDate("31.4.2026")).toThrow("invalidDocumentDate");
});

it("retains complete preliminary money tokens separated by closing OCR punctuation", () => {
  const source = `Акционерное общество "Демо-печать"
350000 Адрес поставщика ИНН 1111111117 КПП 111111111
Предварительный счет №99 Дата 6.05.2026
Плательщик ООО "Демо-пресса"
№ Наименование заказа Тираж Сумма НДС ВСЕГО
260132 Демо сканвордов №17 13200X1 13200 136 327,86) 29 992,14! 166 320,00
Всего к оплате: 136 327,86 29 992,14 166 320,00`;
  const parsed = parse(source);
  expect(parsed.lineItems[0]).toMatchObject({
    quantity: "13200",
    lineBaseAmount: "136327.86",
    lineVatAmount: "29992.14",
    lineTotalAmount: "166320.00",
  });
  expect(parsed.reviewRequired).toBe(false);
  const negative = parse(source.replace("13200 136 327,86)", "13200 (136 327,86)"));
  expect(negative.lineItems).toHaveLength(0);
  expect(negative.reviewRequired).toBe(true);
});

it("preserves a preliminary physical row when its base amount has no readable decimal separator", () => {
  const parsed = parse(`Акционерное общество "Демо-печать"
350000 Адрес поставщика ИНН 1111111117 КПП 111111111
Предварительный счет №61 Дата 9.04.2026
Плательщик ООО "Демо-пресса"
№ Наименование заказа Тираж Сумма НДС ВСЕГО
260111 Бум сканвордов №5 2200X1 2200 44432 79 9775,21 54208,00
Всего к оплате: 44432,79 9775,21 54208,00`);
  expect(parsed.lineItems).toHaveLength(0);
  expect(parsed.incompleteLineItems).toEqual([
    expect.objectContaining({
      description: "Бум сканвордов №5",
      quantity: "2200",
      unitPrice: null,
      lineBaseAmount: null,
      lineVatAmount: "9775.21",
      lineTotalAmount: "54208.00",
      rawRowText: expect.stringContaining("44432 79"),
    }),
  ]);
  expect(parsed.reviewRequired).toBe(true);
});

it("accepts a preliminary payment footer with a joined preposition without changing its amounts", () => {
  const parsed = parse(`Акционерное общество "Демо-печать"
350000 Адрес поставщика ИНН 1111111117 КПП 111111111
Предварительный счет №99 Дата 6.05.2026
Плательщик ООО "Демо-пресса"
№ Наименование заказа Тираж Сумма НДС ВСЕГО
260132 Демо сканвордов №17 13200X1 13200 136 327,86 29 992,14 166 320,00
Всего коплате: 136 327,86 29 992,14 166 320,00`);
  expect(parsed.lineItems).toHaveLength(1);
  expect(parsed.baseAmount).toBe("136327.86");
  expect(parsed.vatAmount).toBe("29992.14");
  expect(parsed.totalAmount).toBe("166320.00");
  expect(parsed.reviewRequired).toBe(false);
});
