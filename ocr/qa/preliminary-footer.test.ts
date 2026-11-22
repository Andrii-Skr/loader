import assert from "node:assert/strict";
import test from "node:test";

import { detectAndParseDocument } from "@/lib/pdf/registry";
import type { ParsedVatInvoice } from "@/lib/pdf/types";
import { boundPreliminaryFooterRows } from "./preliminary-footer";

const header = `Акционерное общество "Демо-печать"
350000 Адрес поставщика ИНН 1111111117 КПП 111111111
Предварительный счет №195 Дата 23.10.2031
Плательщик ООО "Демо-пресса"
№ Наименование заказа Тираж Сумма НДС ВСЕГО`;
const complete = "260345 Демо сканвордов №12 3000X1 3000 30 000,00 6 600,00 36 600,00";
const partial = "260346 Демо журналов №13 100X1 100 нет данных";
const footer = "Всего к оплате: 30 000,00 6 600,00 36 600,00";
const stray = "990011 Служебное примечание 100X2 200 без оплаты";
const parse = (...lines: string[]) => detectAndParseDocument(lines.join("\n")).parsed;

// The production parser now stops at the footer. Model the older output directly
// so the QA adapter still gets exercised on the tail rows it was designed to handle.
function withLegacyTail(invoice: ParsedVatInvoice, rawRowText = stray): ParsedVatInvoice {
  const [example] = parse(header, complete, stray, footer).incompleteLineItems ?? [];
  assert.ok(example);
  const existing = invoice.incompleteLineItems ?? [];
  return {
    ...invoice,
    incompleteLineItems: [
      ...existing,
      { ...example, lineNo: invoice.lineItems.length + existing.length + 1, rawRowText },
    ],
  };
}

test("drops only proven preliminary tail rows and retains the original raw text", () => {
  const original = withLegacyTail(parse(header, complete, footer, stray));
  assert.equal(original.incompleteLineItems?.length, 1);
  const repaired = boundPreliminaryFooterRows(original);
  assert.deepEqual(repaired, { ...original, incompleteLineItems: undefined });
  assert.equal(repaired.rawText, [header, complete, footer, stray].join("\n"));
});

test("recognizes a false row anchored in the printed gross total", () => {
  const item = "260349 Демо издания №15 13000X1 13000 130 000,00 28 600,00 158 600,00";
  const largeFooter = "Всего к оплате: 130 000,00 28 600,00 158600,00";
  const note = "Служебное примечание 100X2 200 без оплаты";
  const original = withLegacyTail(parse(header, item, largeFooter, note), `158600,00 ${note}`);
  assert.equal(original.lineItems.length, 1);
  assert.equal(original.incompleteLineItems?.length, 1);
  assert.match(original.incompleteLineItems?.[0].rawRowText.trim() ?? "", /^158600,00/u);
  assert.deepEqual(boundPreliminaryFooterRows(original), {
    ...original,
    incompleteLineItems: undefined,
  });
});

test("preserves a genuine incomplete row before the footer", () => {
  const original = withLegacyTail(parse(header, complete, partial, footer, stray));
  assert.equal(original.incompleteLineItems?.length, 2);
  assert.deepEqual(boundPreliminaryFooterRows(original), {
    ...original,
    incompleteLineItems: original.incompleteLineItems?.slice(0, 1),
  });
});

test("keeps the original if the bounded prefix cannot prove all three totals", () => {
  const splitFooter = footer.replace(" 36 600,00", "\n36 600,00");
  const original = withLegacyTail(parse(header, complete, splitFooter, stray));
  assert.equal(original.incompleteLineItems?.length, 1);
  assert.equal(boundPreliminaryFooterRows(original), original);
});

test("keeps the original when the payment footer is ambiguous", () => {
  const original = withLegacyTail(parse(header, complete, footer, stray, footer));
  assert.equal(original.incompleteLineItems?.length, 1);
  assert.equal(boundPreliminaryFooterRows(original), original);
});

test("never replaces the complete rows from the first parse", () => {
  const lateComplete = "990012 Служебное примечание 100X2 200 20,00 4,40 24,40";
  const parsed = parse(header, complete, footer, lateComplete, stray);
  const { lineItems } = parse(header, complete, lateComplete, footer);
  const original = withLegacyTail({ ...parsed, lineItems });
  assert.equal(original.lineItems.length, 2);
  assert.equal(original.incompleteLineItems?.length, 1);
  assert.equal(boundPreliminaryFooterRows(original), original);
});

test("keeps an incomplete row whose original text does not prove a footer location", () => {
  const unproven = withLegacyTail(parse(header, complete, footer, stray), complete);
  assert.equal(boundPreliminaryFooterRows(unproven), unproven);
});
