import { describe, expect, it } from "vitest";
import { detectAndParseDocument } from "./registry";

const seller = "Поставщик: ООО «Тестовая мастерская», ИНН 1111111117, КПП 111111111";
const buyer = "Покупатель: Учреждение «Демо, Север», отделение связи, ИНН 2222222223";

const document = (
  table: string,
  footer: string,
  { supplier = seller, recipient = buyer } = {},
) => `Счет на оплату № ТЕСТ-42 от 12 мая 2031 г.
${supplier}
${recipient}
Валюта: руб.
${table}
${footer}`;

const parse = (text: string) => detectAndParseDocument(text).parsed;

describe("alternate RU payment tables", () => {
  it("bounds comma-containing party names and accepts abbreviated inclusive tax", () => {
    const text = document(
      "№ Артикул Товар Количество Цена Сумма\n1 AB-42 Подшипник ступицы 2 10,00 20,00",
      "Итого: 20,00\nВ т. ч. НДС (20%): 3,33\nИтого с НДС: 20,00\nВсего наименований 1, на сумму 20,00 руб.",
    );
    const parsed = parse(text);
    expect(parsed).toMatchObject({
      rawText: text,
      reviewRequired: true,
      documentNumber: "ТЕСТ-42",
      totalAmount: "20.00",
      vatAmount: "3.33",
      baseAmount: "16.67",
      recipient: {
        name: "Учреждение «Демо, Север», отделение связи",
        taxId: "2222222223",
        kpp: null,
      },
      lineItems: [
        {
          description: "Подшипник ступицы",
          quantity: "2",
          unitName: null,
          unitPrice: "10.00",
          sourceRowCode: "AB-42",
          lineTotalAmount: "20.00",
          vatRate: "20",
        },
      ],
    });
  });

  it("keeps a literal quantity on its following line and explicit exemption", () => {
    const parsed = parse(
      document(
        "№ Товар Кол-во Ед. Цена Cумma\n1 Ремонт оборудования 15,00 45,00\n3\nпо договору № 51",
        "Итого: 45,00\nБез налога (НДС) -\nВсего наименований 1, на сумму 45,00 руб.",
      ),
    );
    expect(parsed).toMatchObject({
      reviewRequired: true,
      vatAmount: "0.00",
      lineItems: [
        { description: "Ремонт оборудования по договору № 51", quantity: "3", vatRate: null },
      ],
    });
  });

  it("reads split tax headings without inferring an unprinted rate", () => {
    const parsed = parse(
      document(
        "№ Код Товар Количество Цена Сумма\n1 50801 Стойка 1 24,00 24,00",
        "Итого: 24,00\nВ том числе:\nНДС 4,00 руб.\nВсего наименований 1, на сумму 24,00 руб.",
      ),
    );
    expect(parsed).toMatchObject({
      totalAmount: "24.00",
      vatAmount: "4.00",
      lineItems: [{ vatRate: null }],
    });
  });

  it("separates explicit tax-ID pairs and leaves malformed compact identifiers unknown", () => {
    const parsed = parse(
      document(
        "№ Код Товар Количество Цена Сумма\n1 X001 Провод 1 15,00 15,00",
        "Итого: 15,00\nБез налога (НДС)\nВсего к оплате: 15,00",
        {
          supplier: "Поставщик: ИНН/КПП 1111111117/111111111 ООО «Демо», РФ, город Тестовый",
          recipient:
            "Покупатель: ИНН/КПП 22222222230222222222 Учреждение, отделение «Демо», 101010, город Тестовый",
        },
      ),
    );
    expect(parsed.supplier).toEqual({ name: "ООО «Демо»", taxId: "1111111117", kpp: "111111111" });
    expect(parsed.recipient).toEqual({
      name: "Учреждение, отделение «Демо»",
      taxId: null,
      kpp: null,
    });
    expect(parsed.reviewRequired).toBe(true);
  });

  it("rejects an opaque INN token and leaves a remittance example's KPP unassigned", () => {
    const table = "№ Код Товар Количество Цена Сумма\n1 X001 Провод 1 15,00 15,00";
    const footer = "Итого: 15,00\nБез налога (НДС)\nВсего к оплате: 15,00";
    const opaque = parse(
      document(table, footer, {
        supplier: "Поставщик: ООО «Демо», ИНН 1111111117Х",
      }),
    );
    expect(opaque.supplier).toEqual({ name: "ООО «Демо»", taxId: null, kpp: null });
    const bank = parse(
      document(table, footer, {
        supplier: "Поставщик: ООО «Демо», ИНН 1111111117\nБанк получателя КПП 999999999",
      }),
    );
    expect(bank.supplier).toEqual({ name: "ООО «Демо»", taxId: "1111111117", kpp: null });
  });

  it("binds a skewed price-first row only when its observed amount equals the sole printed subtotal", () => {
    const table =
      "N Цена Кол-во Сумма,\nКод Наименование товара\nКомплект редуктора 12,00 2 24,00\n1 A001 в сборе";
    const footer = (total: number) =>
      `Итого: ${total},00\nБез налога (НДС)\nВсего наименований 1, на сумму ${total},00 руб.`;
    expect(parse(document(table, footer(24))).lineItems).toMatchObject([
      {
        description: "Комплект редуктора в сборе",
        quantity: "2",
        unitPrice: "12.00",
        lineTotalAmount: "24.00",
      },
    ]);
    const conflict = parse(document(table, footer(25)));
    expect(conflict.lineItems).toEqual([]);
    expect(conflict.incompleteLineItems).toMatchObject([
      { sourceLineNo: 1, quantity: null, unitPrice: null },
    ]);
    expect(conflict.reviewRequired).toBe(true);
  });

  it("retains a uniquely delimited gross without supplying an absent quantity or ambiguous price", () => {
    const parsed = parse(
      document(
        "№ Код Товар Количество Цена Сумма\n1 A001 Стойка 1 200,00 1 200,00",
        "Итого: 1 200,00\nБез налога (НДС)\nВсего к оплате: 1 200,00",
      ),
    );
    expect(parsed.lineItems).toEqual([]);
    expect(parsed.incompleteLineItems).toMatchObject([
      { sourceLineNo: 1, quantity: null, unitPrice: null, lineTotalAmount: "1200.00" },
    ]);
  });

  it("keeps unreadable VAT unknown and rejects conflicting printed VAT", () => {
    const table = "№ Товар Количество Цена Сумма\n1 Редуктор 1 15,00 15,00";
    const footer = (tax: string) => `Итого: 15,00\n${tax}\nВсего к оплате: 15,00`;
    expect(parse(document(table, footer("В том числе НДС:")))).toMatchObject({
      reviewRequired: true,
      baseAmount: null,
      vatAmount: null,
      lineItems: [],
      incompleteLineItems: [
        { lineBaseAmount: null, lineTotalAmount: "15.00", lineVatAmount: null },
      ],
    });
    expect(() =>
      parse(document(table, footer("В том числе НДС: 3,00\nБез налога (НДС)"))),
    ).toThrow();
  });

  it("uses a repeated literal unit to delimit price while quantity stays unknown", () => {
    const text = document(
      "№ Код Товар Кол-во Ед. Цена Сумма\n1 A001 Рамка 2 WT 3,00 6,00\n2 A002 Панель WT 1 200,00 1 200,00",
      "Итого: 1 206,00\nБез налога (НДС)\nВсего к оплате: 1 206,00",
    );
    const parsed = parse(text);
    expect(parsed.lineItems[0]?.unitName).toBe("шт");
    expect(parsed.lineItems[0]?.rawRowText).toContain("WT");
    expect(parsed.incompleteLineItems).toMatchObject([
      {
        lineNo: 2,
        description: "Панель",
        quantity: null,
        unitName: "шт",
        unitPrice: "1200.00",
        lineTotalAmount: "1200.00",
      },
    ]);
    expect(parse(text.replace(" Ед.", "")).lineItems[0]?.unitName).toBe("WT");
    expect(parsed.reviewRequired).toBe(true);
  });

  it("accepts a numeric date with mixed separators and table border glyphs", () => {
    const text = document(
      "| Ne | Товары (работы услуги), [ Кол-во | Ед. | Цена | _ Сумма |\n1 Деталь 2 шT | 12,00 | 24,00 |",
      "Итого: 24,00\nВт. ч. НДС: 20% 4,00\nВсего к оплате: 24,00",
    ).replace("12 мая 2031", "12.05, 2031");
    expect(parse(text)).toMatchObject({
      rawText: text,
      documentDate: "12.05.2031",
      reviewRequired: true,
      lineItems: [{ description: "Деталь", unitName: "шт", vatRate: "20" }],
    });
  });
});
