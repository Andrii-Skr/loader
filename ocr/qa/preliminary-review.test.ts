import assert from "node:assert/strict";
import test from "node:test";

import { tryParse } from "./packet-layout";
import type { LayoutWord, PageLayout } from "./page-layout";
import { preliminaryGrossReread, provePreliminaryReview } from "./preliminary-review";

const invoice = tryParse(`Акционерное общество "Демо-печать"
350000 Адрес поставщика ИНН 1111111117 KПП 111111111
Предварительный счет №195 Дата 23.10.2031
Плательщик ООО "Демо-пресса"
№ Наименование заказа Тираж Сумма НДС ВСЕГО
260345 Демо сканвордов №12 3000X1 3000 30 000,00 6 600,00 36 600,00
Всего к оплате: 30 000,00 6 600,00 36 600,00`);
assert.ok(invoice);
const parsed = {
  ...invoice,
  recipient: { ...invoice.recipient, name: 'ООО "Демо-пресса" Наименование заказа Тираж' },
};

function layout(): PageLayout {
  const rows = [
    ["ИНН 1111111117, KПП 111111111"],
    ["Предварительный счет №195"],
    ["Заказчик", 'ООО "Демо-пресса"'],
    ["Плательщик", 'ООО "Демо-пресса"'],
    ["Наименование заказа"],
    ["Всего к оплате:"],
  ].map((tokens, y) =>
    tokens.map(
      (text, x): LayoutWord => ({
        text,
        left: x * 150 + 30,
        right: x * 150 + 140,
        y: y * 30,
        height: 20,
        confidence: 0.98,
      }),
    ),
  );
  return { rows, text: rows.map((row) => row.map((word) => word.text).join(" ")).join("\n") };
}

test("keeps the printed payer name and resolves a mixed-script KPP label", () => {
  const verified = provePreliminaryReview(parsed, layout(), [preliminaryGrossReread]);
  assert.equal(verified?.supplier.kpp, "111111111");
  assert.equal(verified?.recipient.name, 'ООО "Демо-пресса"');
  assert.deepEqual(verified?.lineItems, parsed.lineItems);
});

test("abstains on conflicting printed roles, party IDs and unknown warnings", () => {
  const roles = layout();
  roles.rows[3][1].text = 'ООО "Другая организация"';
  const parties = layout();
  parties.rows[0][0].text = "ИНН 2222222223, КПП 111111111";
  assert.equal(provePreliminaryReview(parsed, roles, [preliminaryGrossReread]), undefined);
  assert.equal(provePreliminaryReview(parsed, parties, [preliminaryGrossReread]), undefined);
  assert.equal(
    provePreliminaryReview(parsed, layout(), ["orientation_uncertain", preliminaryGrossReread]),
    undefined,
  );
  assert.equal(provePreliminaryReview(parsed, layout(), []), undefined);
  const weak = layout();
  weak.rows[4][0].confidence = 0.4;
  assert.equal(
    provePreliminaryReview(parsed, weak, ["low_confidence_text", preliminaryGrossReread]),
    undefined,
  );
});
