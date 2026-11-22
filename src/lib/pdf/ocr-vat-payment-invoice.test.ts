import { describe, expect, it } from "vitest";
import { parseRuPaymentInvoice } from "./invoice-ru";
import { readOcrVatPaymentRows } from "./ocr-vat-payment-invoice";

describe("positioned payment invoice with printed row VAT", () => {
  it("parses the dated header and keeps a row with a missing ordinal and computed quantity", () => {
    const text = [
      "Поставщик: ООО «Типография»",
      "СЧЕТ № Л-1205 ДАТА 28 Ноября 2024г.",
      "Плательщик: ООО «Покупатель»",
      "\tЖурнал «Первый» №01/25\t\tтыс.ш т\t10000,00\t20,00\t128750,00\t25750,00\t154500,00",
      "Итого: 154500,00",
      "в т.ч. НДС 25750,00",
    ].join("\n");
    expect(parseRuPaymentInvoice(text)).toMatchObject({
      documentNumber: "Л-1205",
      documentDate: "28.11.2024",
      supplier: { name: "ООО «Типография»", taxId: null },
      recipient: { name: "ООО «Покупатель»", taxId: null },
      totalAmount: "154500.00",
      reviewRequired: true,
      incompleteLineItems: [
        {
          sourceLineNo: null,
          quantity: "12.875",
          unitName: "тыс. шт",
          lineTotalAmount: "154500.00",
          inferredFields: ["quantity"],
        },
      ],
    });
  });

  it("infers clipped decimals when only one combination can match the independent gross total", () => {
    const printed = [
      "1\tЖурнал «Первый» №5\t100\tшт\t50,00\t20%\t\t1000,00\t6000.",
      "2\tЖурнал «Второй» №5\t150\tшт\t40,00\t20%\t\t1200,00\t7200.",
    ].join("\n");
    expect(readOcrVatPaymentRows(printed, "13200.00")).toMatchObject([
      {
        lineBaseAmount: "5000.00",
        lineTotalAmount: "6000.00",
        inferredFields: ["lineTotalAmount", "lineBaseAmount"],
      },
      {
        lineBaseAmount: "6000.00",
        lineTotalAmount: "7200.00",
        inferredFields: ["lineTotalAmount", "lineBaseAmount"],
      },
    ]);
    expect(readOcrVatPaymentRows(printed, "13200.01")).toMatchObject([
      { lineBaseAmount: null, lineTotalAmount: null },
      { lineBaseAmount: null, lineTotalAmount: null },
    ]);
  });
});
