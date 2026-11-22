import { expect, it } from "vitest";
import { detectAndParseDocument } from "./registry";
import {
  type OcrWord,
  analyzeScanTable,
  composeScanTableCandidate,
  parseOcrWords,
  reconstructModernScanTable,
  renderOcrLines,
} from "./scan-layout";

const word = (text: string, x: number, y: number, width = 30): OcrWord => ({
  text,
  x,
  y,
  width,
  height: 12,
  confidence: 95,
});
const table = (): OcrWord[] => [
  word("Товары", 80, 10, 120),
  word("Кол-во", 300, 10, 45),
  word("Ед.", 370, 10),
  word("Цена", 440, 10),
  word("Сумма", 540, 10),
  word("1", 5, 50, 6),
  word("Печать", 30, 50, 50),
  word("журнала", 90, 50, 50),
  word("Демо", 30, 68, 40),
  word("100", 310, 55),
  word("шт", 370, 57),
  word("10,00", 440, 58),
  word("1000,00", 540, 60, 60),
  word("Итого:", 430, 100),
  word("1000,00", 540, 100, 60),
];

it("reconstructs skewed numeric columns and wrapped descriptions, then passes invoice validation", () => {
  const text = reconstructModernScanTable(table());
  expect(text).toContain("1\tПечать журнала Демо\tшт\t100\t10,00\t1000,00");
  const { parsed } = detectAndParseDocument(`Счет на оплату № 9001 от 1 мая 2031 г.
Поставщик (Исполнитель): ООО "Демо-печать", ИНН 1111111117
Покупатель (Заказчик): ООО "Демо-пресса", ИНН 2222222223
Основание: Договор
${text}
Без НДС Всего к оплате: 1000,00
Всего наименований 1`);
  expect(parsed.lineItems[0]).toMatchObject({
    quantity: "100",
    unitPrice: "10.00",
    lineTotalAmount: "1000.00",
  });
  expect(parsed.reviewRequired).toBe(false);
});

it("does not manufacture a decimal separator when a numeric cell is unreadable", () => {
  const words = table();
  const price = words.find((entry) => entry.text === "10,00");
  if (!price) throw new Error("Missing test price");
  price.text = "1000";
  expect(reconstructModernScanTable(words)).toContain(
    "1\tПечать журнала Демо\tшт\t100\t1000\t1000,00",
  );
});

it("splits an explicitly joined quantity/unit token while retaining all digits", () => {
  const words = table().filter((entry) => !["100", "шт"].includes(entry.text));
  words.push(word("100|шт", 310, 55, 90));
  expect(reconstructModernScanTable(words)).toContain("шт\t100\t10,00\t1000,00");
});

it("accepts only valid TSV word boxes and preserves the recognized text", () => {
  const header =
    "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext";
  expect(
    parseOcrWords(
      `${header}\n5\t1\t1\t1\t1\t1\t10\t20\t30\t12\t92\tДемо\n5\t1\t1\t1\t1\t2\tNaN\t20\t30\t12\t92\tBad`,
    ),
  ).toEqual(
    [word("Демо", 10, 20, 30)].map((entry) => ({ ...entry, confidence: 92, lineKey: "1:1:1:1" })),
  );
});

it("retains issue-number punctuation and excludes only a narrow table-rule remnant from numeric cells", () => {
  const words = table();
  words.push(word("№", 150, 50, 12), word("7", 170, 50, 8), word("1", 510, 59, 2));
  const text = reconstructModernScanTable(words);
  expect(text).toContain("№ 7");
  expect(text).toContain("10,00\t1000,00");
});

it("retains an unnumbered modern source row structurally without relying on publication keywords", () => {
  const words = table().filter((entry) => entry.text !== "1");
  const description = words.find((entry) => entry.text === "Печать");
  if (!description) throw new Error("Missing test description");
  description.text = "Заказ";
  const layout = analyzeScanTable(words);
  expect(layout?.rows).toHaveLength(1);
  expect(layout?.rows[0]).toMatchObject({ lineNo: "", description: "Заказ журнала Демо" });
  expect(layout?.rows[0].cells.find((cell) => cell.key === "quantity")?.value).toBe("100");
  expect(reconstructModernScanTable(words)).toContain(
    "\tЗаказ журнала Демо\tшт\t100\t10,00\t1000,00",
  );
});

it("preserves independent TSV line baselines and combines a table with the original physical footer", () => {
  const source = [
    { ...word("Счет №9001", 10, 0, 100), lineKey: "1:1:1:1" },
    { ...word("Итого НДС: 220-00", 10, 150, 150), lineKey: "1:1:1:4" },
    { ...word("Всего к оплате: 1220-00", 10, 170, 190), lineKey: "1:1:1:5" },
  ];
  const processed = [
    { ...word("1", 5, 50, 6), lineKey: "1:1:1:2" },
    { ...word("Печать Демо", 30, 55, 120), lineKey: "1:1:1:2" },
    { ...word("шт", 200, 65, 30), lineKey: "1:1:1:2" },
    { ...word("100 10-00 1000-00", 250, 68, 160), lineKey: "1:1:1:2" },
    { ...word("|", 230, 60, 2), lineKey: "1:1:1:2" },
    { ...word("2 Другая строка", 5, 80, 150), lineKey: "1:1:1:3" },
  ];
  expect(renderOcrLines(processed, true)).toBe(
    "1 Печать Демо шт 100 10-00 1000-00\n2 Другая строка",
  );
  const candidate = composeScanTableCandidate(processed, source, {
    left: 0,
    top: 30,
    width: 500,
    height: 80,
  });
  expect(candidate).toContain(
    "Счет №9001\n1 Печать Демо шт 100 10-00 1000-00\n2 Другая строка\nИтого НДС: 220-00",
  );
  expect(candidate).toContain("Всего к оплате: 1220-00");
});

it("keeps physical description line order when a later word has a higher glyph top", () => {
  const words = table().map((entry) => {
    if (entry.text === "Печать") return { ...entry, text: "Заказ", y: 57, lineKey: "body:1" };
    if (entry.text === "журнала") return { ...entry, y: 57, lineKey: "body:1" };
    if (entry.text === "Демо") return { ...entry, lineKey: "body:2" };
    return entry;
  });
  words.push({ ...word("Кит", 160, 47, 40), lineKey: "body:1" });
  expect(analyzeScanTable(words)?.rows[0].description).toBe("Заказ журнала Кит Демо");
});

it("excludes a narrow vertical artifact only where an explicit header divider proves a table rule", () => {
  const words = table();
  words.push(word("|", 293, 10, 2), word("І", 293, 50, 2), word("I", 200, 50, 2));
  const description = analyzeScanTable(words)?.rows[0].description;
  expect(description).not.toContain("І");
  expect(description).toBe("Печать журнала I Демо");
});

it("retains a narrow Roman I when no matching header divider proves it is a frame", () => {
  const words = table();
  words.push(word("I", 293, 50, 2));
  expect(analyzeScanTable(words)?.rows[0].description).toBe("Печать журнала I Демо");
});
