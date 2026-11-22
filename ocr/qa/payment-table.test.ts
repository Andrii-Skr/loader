import assert from "node:assert/strict";
import test from "node:test";

import { detectAndParseDocument } from "@/lib/pdf/registry";
import { type OcrRegion, layoutPage } from "./page-layout";
import { repairSinglePaymentRow } from "./payment-table";

const block = (text: string, x: number, y: number, width: number): OcrRegion => ({
  text,
  quad: [
    [x, y],
    [x + width, y],
    [x + width, y + 12],
    [x, y + 12],
  ],
});

const regions = [
  block("№", 20, 220, 20),
  block("Товары (работы, услуги)", 88, 221, 170),
  block("Кол - во Ед.", 308, 222, 80),
  block("Цена", 423, 223, 30),
  block("Сумма", 510, 224, 40),
  block("1", 23, 255, 9),
  block("Изготовление журнала «Демо»", 49, 256, 220),
  block("4 шт", 329, 257, 44),
  block("10,00", 447, 259, 28),
  block("40,00", 541, 260, 30),
  block("Спецвыпуск", 49, 278, 90),
  block("Итого:", 422, 315, 45),
  block("40,00", 541, 317, 30),
];

const raw = `Счет на оплату № ТЕСТ-0001 от 12 мая 2031 г.
Поставщик ООО "Демо-печать", ИНН 1111111117
Покупатель ООО "Демо-пресса", ИНН 2222222223
Основание: Договор № 99
№ Товары (работы, услуги) Кол - во Ед. Цена Сумма
1 Изготовление журнала «Демо» 4шт 10,00 40,00
Спецвыпуск
Итого: 40,00
Сумма НДС 20%: 8,00
Всего к оплате: 48,00`;

const parsed = detectAndParseDocument(raw).parsed;

test("reconstructs columns and wrapped descriptions on rotated and skewed pages", () => {
  const transforms = [0, 1, 2, 3].flatMap((turn) =>
    [0, -0.055, 0.055].map((slope) => ({ turn, slope })),
  );
  for (const { turn, slope } of transforms) {
    const transformed = regions.map(({ text, quad }) => ({
      text,
      quad: quad.map((point) => {
        let [x, y] = point;
        y += slope * x;
        for (let i = 0; i < turn; i++) [x, y] = [800 - y, x];
        return [x, y] satisfies [number, number];
      }),
    }));
    const layout = layoutPage(transformed);
    const candidate = repairSinglePaymentRow(raw, layout, parsed);
    assert.ok(candidate);
    const next = detectAndParseDocument(candidate).parsed;
    const [row] = next.lineItems;
    assert.equal(next.lineItems.length, 1);
    assert.equal(row.description, "Изготовление журнала «Демо» Спецвыпуск");
    assert.equal(row.quantity, "4");
    assert.equal(row.unitPrice, "10.00");
    assert.equal(row.lineBaseAmount, "40.00");
    assert.equal(row.lineTotalAmount, "48.00");
    assert.deepEqual(
      transformed.map(({ text }) => text),
      regions.map(({ text }) => text),
    );
  }
});

test("abstains when subtotal, ordinal, count or row alignment disagrees", () => {
  const [subtotal] = regions.slice(-1);
  const differentSubtotal = [...regions.slice(0, -1), { ...subtotal, text: "48,00" }];
  const wrongOrdinal = regions.map((region) =>
    region.text === "1" ? { ...region, text: "2" } : region,
  );
  const detachedPrice = regions.map((region) =>
    region.text === "10,00" ? block(region.text, 447, 281, 28) : region,
  );
  const extraRow = [...regions, block("2", 23, 295, 9), block("Новая строка", 49, 297, 90)];
  for (const input of [differentSubtotal, wrongOrdinal, detachedPrice, extraRow]) {
    assert.equal(repairSinglePaymentRow(raw, layoutPage(input), parsed), undefined);
  }
  assert.equal(
    repairSinglePaymentRow(`${raw}\nВсего наименований 2`, layoutPage(regions), parsed),
    undefined,
  );
});
