import assert from "node:assert/strict";
import test from "node:test";

import { proveNativeReview } from "./native-review";
import { tryParse } from "./packet-layout";
import type { LayoutWord, PageLayout } from "./page-layout";

const document = `Счет на оплату № ТЕСТ-014 от 12 мая 2031 г.
Поставщик ООО "Демо-печать", ИНН 1111111117, КПП 111111111
Покупатель ООО "Демо-пресса", ИНН 2222222223, КПП 222222222
Основание: Договор № 99
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
1 Журнал «Демо» 3 шт 100,00 300,00
Итого: 300,00
В том числе НДС 20%: 50,00
Всего к оплате: 300,00
Всего наименований 1`;
const parsed = tryParse(document);
assert.ok(parsed);
const prior = {
  ...parsed,
  reviewRequired: true,
  lineItems: [],
  incompleteLineItems: [
    {
      ...parsed.lineItems[0],
      lineBaseAmount: null,
      lineVatAmount: null,
      vatRate: null,
    },
  ],
};

type Cell = [string, number, number];
const physical: Cell[][] = [
  [[document.split("\n")[0], 30, 410]],
  [[document.split("\n")[1], 30, 560]],
  [[document.split("\n")[2], 30, 560]],
  [[document.split("\n")[3], 30, 410]],
  [
    ["№", 45, 80],
    ["Товары (работы, услуги)", 120, 280],
    ["Кол-во", 320, 378],
    ["Цена", 470, 520],
    ["Сумма", 600, 650],
  ],
  [
    ["1", 48, 62],
    ["Журнал «Демо»", 125, 263],
    ["3 шт", 330, 390],
    ["100,00", 471, 535],
    ["300,00", 610, 675],
  ],
  [
    ["Итого:", 450, 520],
    ["300,00", 610, 675],
  ],
  [
    ["В том числе НДС 20%:", 370, 525],
    ["50,00", 610, 675],
  ],
  [
    ["Всего к оплате:", 400, 530],
    ["300,00", 610, 675],
  ],
  [["Всего наименований 1", 45, 240]],
];

function layout(): PageLayout {
  const rows = physical.map((row, index) =>
    row.map(
      ([text, left, right]): LayoutWord => ({
        text,
        left,
        right,
        y: index * 30,
        height: 20,
        confidence: 0.95,
      }),
    ),
  );
  return { rows, text: rows.map((row) => row.map((word) => word.text).join(" ")).join("\n") };
}

test("reconstructs the physical row when parties, count and printed totals agree", () => {
  const next = proveNativeReview(prior, layout(), []).parsed;
  assert.ok(next);
  assert.equal(next.reviewRequired, false);
  assert.equal(next.lineItems[0].unitName, "шт");
  assert.equal(next.rawText, document);
});

test("rejects an ambiguous unit, financial disagreement and orientation warning", () => {
  const ambiguous = layout();
  ambiguous.rows[5][2].text = "3 шT";
  assert.equal(proveNativeReview(prior, ambiguous, []).parsed, undefined);
  const mismatch = layout();
  mismatch.rows[7][1].text = "49,99";
  assert.equal(proveNativeReview(prior, mismatch, []).parsed, undefined);
  assert.equal(proveNativeReview(prior, layout(), ["orientation_uncertain"]).parsed, undefined);
});
