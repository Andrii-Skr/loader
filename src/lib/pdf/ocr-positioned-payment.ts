import { type LayoutWord, type OcrRegion, layoutPage } from "./ocr-reading-order";
import { type OcrCellKey, parseOcrCellValue } from "./scan-layout";

const subjectHeader = /^(?:Наименование(?: товара)?|Товары(?:\s*\(работы,\s*услуги\))?)$/iu;
const subjectLine = /(?:^|\s)(?:Наименование|Товары)(?=\s|\(|$)/iu;
const ordinalHeader = /^(?:№[oо]*|N[oоº°])$/iu;
const ordinalValue = /^[1-9]\d{0,2}$/u;
const unitHeader = /^(?:Единица|[еe][дd]\.?)$/iu;
const quantityHeader = /^(?:Кол[-–]во|Коли[-–]|Количество)$/iu;
const joinedHeader = /^(?:Кол[-–]во|Количество)\s*[еe][дd]\.$/iu;
const priceHeader = /^Цена$/iu;
const amountHeader = /^[сc][уy][мm][мm][аa]$/iu;
const unsupportedHeader = /^(?:Артикул|Код|Скидка|Став[-–]?|Ставка|НДС|Сумма НДС)$/iu;
const footerHeader = /^Итого\s*:?$/iu;
const footerLine = /^\s*[|\[]?\s*Итого\s*:/iu;
const printedCount = /(?:^|\n)[ \t]*Всего\s+наименований\s+(\d{1,3})(?=[,\s]|$)/giu;

type Column = OcrCellKey | "quantityUnit";
type AnchoredColumn = { key: Column; word: LayoutWord };
type Item = { ordinal: string; description: string[]; cells: Record<OcrCellKey, string[]> };

const numericCells = ["quantity", "unitPrice", "amount"] as const;
const cellOrder = ["unit", ...numericCells] as const;
const center = (word: LayoutWord) => (word.left + word.right) / 2;
const label = (value: string) =>
  value
    .replace(/[\t\r\n]+/gu, " ")
    .trim()
    .replace(/^[|\[\]_$]+|[|\[\]_$]+$/gu, "")
    .trim();
const emptyItem = (): Item => ({
  ordinal: "",
  description: [],
  cells: { unit: [], quantity: [], unitPrice: [], amount: [] },
});

function only<T>(items: T[]): T | undefined {
  return items.length === 1 ? items[0] : undefined;
}

function tableColumns(words: LayoutWord[]) {
  const subject = only(words.filter((word) => subjectHeader.test(label(word.text))));
  if (!subject || subject.height <= 0) return null;
  const nearby = words.filter((word) => Math.abs(word.y - subject.y) <= 1.5 * subject.height);
  if (nearby.some((word) => unsupportedHeader.test(label(word.text)))) return null;
  const find = (pattern: RegExp) => only(nearby.filter((word) => pattern.test(label(word.text))));
  const ordinal = find(ordinalHeader);
  const price = find(priceHeader);
  const amount = find(amountHeader);
  if (!ordinal || !price || !amount) return null;
  const joined = find(joinedHeader);
  const quantity = find(quantityHeader);
  const unit = find(unitHeader);
  let columns: AnchoredColumn[];
  if (joined && !quantity && !unit) {
    columns = [{ key: "quantityUnit", word: joined }];
  } else if (!joined && quantity && unit) {
    columns = [
      { key: "quantity", word: quantity },
      { key: "unit", word: unit },
    ];
    columns.sort((left, right) => center(left.word) - center(right.word));
  } else {
    return null;
  }
  const first = columns[0].word;
  const last = columns[columns.length - 1].word;
  if (
    !(
      center(ordinal) < subject.left &&
      subject.right < center(first) &&
      center(last) < center(price) &&
      center(price) < center(amount)
    )
  )
    return null;
  columns.push({ key: "unitPrice", word: price }, { key: "amount", word: amount });
  return {
    subject,
    ordinal,
    rightEdge: amount.right + 0.75 * (amount.right - amount.left),
    keys: columns.map(({ key }) => key),
    leftEdges: columns.map(({ word }, i) =>
      i === 0
        ? first.left - 0.25 * subject.height
        : (center(columns[i - 1].word) + center(word)) / 2,
    ),
    firstY: Math.max(subject.y, ordinal.y, price.y, amount.y) + 0.55 * subject.height,
  };
}

function addQuantityAndUnit(item: Item, text: string) {
  if (parseOcrCellValue(text, "quantity")) {
    item.cells.quantity.push(text);
    return;
  }
  const compound = /^(\d+(?:[ \u00a0]\d{3})*(?:[,.]\d+)?)\s*(\p{L}[\p{L}.]{0,11})$/u.exec(text);
  if (compound) {
    item.cells.quantity.push(compound[1]);
    item.cells.unit.push(compound[2]);
    return;
  }
  // An unrecognized alphabetic unit and a damaged count remain in their source columns.
  item.cells[/^\p{L}/u.test(text) ? "unit" : "quantity"].push(text);
}

type TableColumns = NonNullable<ReturnType<typeof tableColumns>>;

function readBand(words: LayoutWord[], table: TableColumns): Item | null {
  const band = emptyItem();
  const ordinalLimit = table.ordinal.right + 0.25 * table.subject.height;
  for (const word of words) {
    const text = label(word.text);
    if (!/[\p{L}\d]/u.test(text)) continue;
    const x = center(word);
    if (x < table.ordinal.left - table.subject.height || x > table.rightEdge) continue;
    if (x <= ordinalLimit && ordinalValue.test(text)) {
      if (band.ordinal) return null;
      band.ordinal = text;
      continue;
    }
    if (x < table.leftEdges[0]) {
      const attached =
        word.left <= center(table.ordinal) ? /^([1-9]\d{0,2})\s+(?=\p{L})(.+)$/u.exec(text) : null;
      if (attached) {
        if (band.ordinal) return null;
        band.ordinal = attached[1];
        band.description.push(attached[2]);
      } else if (x > ordinalLimit) {
        band.description.push(text);
      }
      continue;
    }
    const next = table.leftEdges.findIndex((edge) => x < edge);
    const key = table.keys[next === -1 ? table.keys.length - 1 : next - 1];
    if (key === "quantityUnit") addQuantityAndUnit(band, text);
    else band.cells[key].push(text);
  }
  return band;
}

function readRows(
  bands: LayoutWord[][],
  table: TableColumns,
  end: number,
  expected: number | undefined,
): Item[] | null {
  const rows: Item[] = [];
  for (const words of bands) {
    const active = words.filter(({ y }) => y >= table.firstY && y < end);
    if (!active.length) continue;
    const band = readBand(active, table);
    if (!band) return null;
    const previous = rows.at(-1);
    if (band.ordinal) {
      rows.push(band);
      continue;
    }
    const populated = numericCells.filter((key) =>
      band.cells[key].some((text) => /\d/u.test(text)),
    );
    const conflict = previous && populated.some((key) => previous.cells[key].length);
    if (
      (!previous || conflict) &&
      populated.length >= 2 &&
      band.description.some((text) => /\p{L}/u.test(text))
    ) {
      rows.push(band);
    } else if (previous) {
      if (conflict) return null;
      previous.description.push(...band.description);
      for (const key of cellOrder) previous.cells[key].push(...band.cells[key]);
    }
  }
  if (
    !rows.length ||
    rows.length > 50 ||
    (expected !== undefined && rows.length !== expected) ||
    rows.some((row, index) => {
      const hasDescription = row.description.some((text) => /[\p{L}\d]/u.test(text));
      const hasOtherEvidence =
        row.ordinal &&
        expected !== undefined &&
        numericCells.filter((key) => row.cells[key].some((text) => /\d/u.test(text))).length >= 2;
      return (
        (!hasDescription && !hasOtherEvidence) ||
        (row.ordinal ? Number(row.ordinal) !== index + 1 : expected === undefined)
      );
    })
  )
    return null;
  return rows;
}

function alreadyAligned(rows: Item[], lines: string[]): boolean {
  return rows.every((row) => {
    if (!row.ordinal || !row.description.length) return false;
    const line = only(
      lines.filter(
        (value) => /^\s*([1-9]\d{0,2})(?:\s|(?=\p{L}))/u.exec(value)?.[1] === row.ordinal,
      ),
    );
    return Boolean(
      line &&
        /\p{L}/u.test(line) &&
        cellOrder.every((key) => row.cells[key].every((text) => line.includes(text))),
    );
  });
}

/** Reassemble the regular six-column payment table while retaining the surrounding OCR. */
export function formatPositionedRuPaymentTable(
  regions: OcrRegion[],
  baseline: string,
): string | null {
  const lines = baseline.split("\n");
  const start = only(lines.flatMap((line, index) => (subjectLine.test(line) ? [index] : [])));
  if (start === undefined) return null;
  const end = lines.findIndex((line, index) => index > start && footerLine.test(line));
  if (end <= start + 1) return null;
  const counts = Array.from(baseline.matchAll(printedCount), ([, count]) => Number(count));
  if (counts.length > 1) return null;
  const layout = layoutPage(regions);
  const words = layout.rows.flat();
  const table = tableColumns(words);
  if (!table) return null;
  const footer = words.find((word) => word.y > table.firstY && footerHeader.test(label(word.text)));
  if (!footer) return null;
  const rows = readRows(layout.rows, table, footer.y - 0.25 * table.subject.height, counts[0]);
  if (!rows || alreadyAligned(rows, lines.slice(start + 1, end))) return null;
  const caption = /^Наименование/iu.test(table.subject.text)
    ? "№ Наименование товара Единица измерения Количество Цена Сумма"
    : "№ Товары (работы, услуги) Кол-во Ед. Цена Сумма";
  return [
    ...lines.slice(0, start),
    caption,
    ...rows.map((row) =>
      [
        row.ordinal,
        row.description.join(" "),
        ...cellOrder.map((key) => row.cells[key].join(" ")),
      ].join("\t"),
    ),
    ...lines.slice(end),
  ].join("\n");
}
