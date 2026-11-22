import { expect, it } from "vitest";
import { parseRuPaymentInvoice, recoverVisibleRuPaymentRows } from "./invoice-ru";

const caption = "№ Код Товар Кол-во Ед. Цена Сумма";
const header = `Счет № 9001 от 1 мая 2031 г.
Поставщик: ООО "Демо-печать", ИНН 1111111117
Покупатель: ООО "Демо-пресса", ИНН 2222222223`;
const footer = `Итого: 40,00
Без налога (НДС)
Всего наименований 2, на сумму 40,00`;
const stableRow = "2 10002 Блокнот 1 шт 20,00 20,00";
const source = [header, caption, "1 10001 Папка", "шт 2 10,00 20,00", stableRow, footer].join("\n");
const positioned = [
  "Другой порядок текстовых блоков",
  caption,
  "1 10001 Папка 2 шт 10,00 20,00",
  stableRow,
  footer,
].join("\n");

it("recovers visible table rows without replacing the original counterparties or footer", () => {
  expect(parseRuPaymentInvoice(source).lineItems).toHaveLength(1);
  const recovered = recoverVisibleRuPaymentRows(source, positioned);
  expect(recovered).toBe(
    [header, caption, "1 10001 Папка 2 шт 10,00 20,00", stableRow, footer].join("\n"),
  );
  expect(parseRuPaymentInvoice(recovered ?? "").lineItems).toHaveLength(2);
  expect(parseRuPaymentInvoice(recovered ?? "").reviewRequired).toBe(true);
});

it("keeps the original table when the alternative changes a complete row", () => {
  expect(recoverVisibleRuPaymentRows(source, positioned.replace("Блокнот", "Альбом"))).toBeNull();
});

it("keeps the original table when the positioned rows do not reconcile to the printed subtotal", () => {
  expect(
    recoverVisibleRuPaymentRows(source, positioned.replace("2 шт 10,00 20,00", "1 шт 10,00 10,00")),
  ).toBeNull();
});
