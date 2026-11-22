import assert from "node:assert/strict";
import test from "node:test";

import { getRuInvoiceIdentity } from "@/lib/pdf/invoice-ru";
import { preserves, regroupPacket, tryParse } from "./packet-layout";

const payment = (number: string) => `Счет на оплату № ТЕСТ-${number} от 12 мая 2031 г.
Поставщик ООО "Демо-печать", ИНН 1111111117, КПП 111111111
Покупатель ООО "Демо-пресса", ИНН 2222222223
Основание: Договор № 99
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
1 Изготовление журнала 4 шт 10,00 40,00
Итого: 40,00
Сумма НДС 20%: 8,00
Всего к оплате: 48,00`;

const transport = `Товарно-транспортная накладная
ИНН 1111111117
Всего по накладной: 48,00`;

const vat = `Счет-фактура № 200 от 13 мая 2031
ИНН/КПП продавца: 1111111117
ИНН/КПП покупателя: 2222222223
Всего к оплате 40,00 8,00 48,00`;

const pageView = (text: string, baseline = text) => ({ baseline, layout: { rows: [], text } });
const reviewedPayment = (text: string, pageNumber: number) => ({
  identity: getRuInvoiceIdentity(text),
  pageNumbers: [pageNumber],
  text,
  reviewRequired: true as const,
});

test("joins uniquely corroborated attachments and keeps the packet under review", () => {
  const text = payment("0001");
  const views = [pageView(transport, ""), pageView(vat, ""), pageView(text)];
  const previous = [reviewedPayment(text, 3)];
  const groups = regroupPacket(views, previous);
  assert.ok(groups);
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].pageNumbers, [1, 2, 3]);
  assert.equal(groups[0].paymentPage, 3);
  assert.equal(groups[0].reviewRequired, true);
});

test("abstains if the same evidence could describe either payment", () => {
  const first = payment("0001");
  const second = payment("0002");
  const views = [pageView(transport, ""), pageView(vat, ""), pageView(first), pageView(second)];
  assert.equal(regroupPacket(views, [reviewedPayment(first, 3), reviewedPayment(second, 4)]), null);
});

test("abstains on conflicting party branches and signed totals", () => {
  const text = payment("0001");
  const baseline = [reviewedPayment(text, 3)];
  const conflict = vat.replace("1111111117", "1111111117 / 333333333");
  const negative = transport.replace("48,00", "−48,00");
  assert.equal(
    regroupPacket([pageView(transport), pageView(conflict), pageView(text)], baseline),
    null,
  );
  assert.equal(regroupPacket([pageView(negative), pageView(vat), pageView(text)], baseline), null);
});

test("checks preservation one-to-one when prior rows share an ordinal", () => {
  const parsed = tryParse(payment("0001"));
  assert.ok(parsed);
  const [row] = parsed.lineItems;
  assert.ok(row);
  const repeated = { ...parsed, lineItems: [row, { ...row }] };
  assert.equal(preserves(repeated, parsed), false);
  assert.equal(preserves(parsed, repeated), true);
});
