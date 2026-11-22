import { expect, it } from "vitest";
import { parseRuPaymentInvoice } from "./invoice-ru";

const incomplete = `Счет № 7061 от 1 мая 2031 г.
Поставщик: ООО "Демо-печать", ИНН 1111111117
Покупатель: ООО "Демо-пресса", ИНН 2222222223
№ Код Товар Кол-во Ед. Цена Сумма
1 11111 Папка 2 шт 12,00 24,00
Итого: неразборчиво
Вт. 1. НДС: 20% неразборчиво
Всего к оплате: 24,00
Всего наименований 1, на сумму 24,00`;

it("retains the literal gross and row cells while an unreadable subtotal and VAT stay unknown", () => {
  const invoice = parseRuPaymentInvoice(incomplete);
  expect(invoice).toMatchObject({
    baseAmount: null,
    vatAmount: null,
    totalAmount: "24.00",
    lineItems: [],
    incompleteLineItems: [
      {
        sourceLineNo: 1,
        quantity: "2",
        unitName: "шт",
        unitPrice: "12.00",
        lineBaseAmount: null,
        lineTotalAmount: null,
      },
    ],
    reviewRequired: true,
  });
});

it("retains explicitly printed VAT when no subtotal can corroborate a row allocation", () => {
  const invoice = parseRuPaymentInvoice(
    incomplete.replace("Вт. 1. НДС: 20% неразборчиво", "В т. ч. НДС: 4,00"),
  );
  expect(invoice).toMatchObject({
    baseAmount: null,
    vatAmount: "4.00",
    totalAmount: "24.00",
    lineItems: [],
    incompleteLineItems: [{ lineVatAmount: null, lineTotalAmount: null }],
    reviewRequired: true,
  });
});

it.each([
  incomplete.replace("на сумму 24,00", "на сумму 25,00"),
  incomplete.replace("ИНН 2222222223", "ИНН 2222222222"),
  incomplete.replace("Всего наименований 1", "Всего наименований 2"),
])("rejects the partial payment form when its independent checks disagree", (text) => {
  expect(() => parseRuPaymentInvoice(text)).toThrow();
});
