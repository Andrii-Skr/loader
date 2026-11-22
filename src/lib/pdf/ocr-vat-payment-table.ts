import { type LayoutWord, type OcrRegion, type PageLayout, layoutPage } from "./ocr-reading-order";

const center = (word: LayoutWord) => (word.left + word.right) / 2;
const trimBorders = (text: string) => text.replace(/^[\s|\[\]_$]+|[\s|\[\]_$]+$/gu, "");
const ordinal = /^[1-9]\d{0,2}$/u;
const money = /^\d+(?:[ \u00a0\u202f]\d{3})*[,.]\d{2}$/u;
const footerLabel = /^Итого\s*:$/iu;
const ordinalHeading = /^(?:№[oо]*|N[oоº°])$/iu;
const priceHeading = /^Цена$/iu;
const netHeadings = [
  ordinalHeading,
  /^Наименование(?:\s+товара)?$/iu,
  /^Кол\s*[-–]\s*во$|^Количество$/iu,
  /^Ед\.$/iu,
  priceHeading,
  /^[сc][тt]\.$/iu,
  /^Сумма$/iu,
  /^Сумма$/iu,
  /^Итого$/iu,
];
const grossHeadings = [
  ordinalHeading,
  /^Предмет\s+сч[её]та$/iu,
  /^Ед\.$/iu,
  /^Количество$|^Коли[-–]$/iu,
  priceHeading,
  /^[сc]тав(?:ка(?:\s+НДС)?|[-–])$/iu,
  /^Сумма\s+НДС$/iu,
  /^Сумма\s+руб\.?$/iu,
];
const discountHeadings = [
  ordinalHeading,
  /^Товар\s*\(Услуга\)$/iu,
  /^Код$/iu,
  /^Кол\s*[-–]\s*во$|^Количество$/iu,
  /^Ед\.$/iu,
  priceHeading,
  /^Скидка$/iu,
  /^[сc][уy][мm][мm][аa]$/iu,
];
const tableHeadings = { net: netHeadings, gross: grossHeadings, discount: discountHeadings };
type TableKind = keyof typeof tableHeadings;

function columnsFor(words: LayoutWord[], headings: RegExp[]): LayoutWord[] | null {
  const ordered = words.filter(({ text }) =>
    headings.some((pattern) => pattern.test(trimBorders(text))),
  );
  if (
    ordered.length !== headings.length ||
    !ordered.every(({ text }, index) => headings[index].test(trimBorders(text)))
  )
    return null;
  return ordered;
}

function readTable({ rows }: PageLayout) {
  const headings = rows.flatMap((words, index) => {
    for (const kind of ["net", "gross", "discount"] as const) {
      const columns = columnsFor(words, tableHeadings[kind]);
      if (columns) return [{ index, columns, kind }];
    }
    return [];
  });
  if (headings.length !== 1) return null;
  const [{ index, columns, kind }] = headings;
  const end = rows.findIndex(
    (words, row) => row > index && words.some(({ text }) => footerLabel.test(trimBorders(text))),
  );
  if (end < index + 2) return null;
  const boundaries = columns.slice(1).map((word, i) => (center(columns[i]) + center(word)) / 2);
  boundaries[0] = columns[0].right + columns[0].height * 0.35;
  boundaries[1] = columns[2].left;
  const inColumns = (words: LayoutWord[]) => {
    const cells: string[][] = columns.map(() => []);
    for (const word of words) {
      const index = boundaries.findIndex((boundary) => center(word) < boundary);
      const cell = index === -1 ? cells.at(-1) : cells[index];
      const value = trimBorders(word.text);
      if (value) cell?.push(value);
    }
    return cells.map((cell) => cell.join(" "));
  };
  const found: string[][] = [];
  let current: string[] | undefined;
  let start = -1;
  for (let i = index + 1; i < end; i += 1) {
    const rawCells = inColumns(rows[i]);
    if (rawCells.every((value, column) => value === String(column + 1))) continue;
    const cells = toModelCells(rawCells, kind);
    const amountCount = cells
      .slice(kind === "net" ? 6 : 4)
      .filter((value) => money.test(value)).length;
    if (ordinal.test(cells[0]) || amountCount >= 2 || /^Заказ\s+\d/iu.test(cells[1])) {
      if (start === -1) start = i;
      current = cells;
      found.push(current);
    } else if (current && !cells[0] && !cells[2] && cells.slice(4).every((cell) => !cell)) {
      for (const column of [1, 3]) {
        if (cells[column]) current[column] = [current[column], cells[column]].join(" ").trim();
      }
    }
  }
  if (start === -1 || !found.length) return null;
  return { start, end, found };
}

function toModelCells(cells: string[], kind: TableKind): string[] {
  if (kind === "net") return cells;
  if (kind === "gross") {
    const [ordinal, name, unit, count, price, rate, vat, gross] = cells;
    return [ordinal, name, count, unit, price, rate, "", vat, gross];
  }
  const [ordinal, name, code, count, unit, price, discount, gross] = cells;
  return [ordinal, name, count, unit, price, "", "", "", gross, code, discount];
}

/** Keep physical columns and empty cells on payment forms with VAT or a discount. */
export function formatOcrVatPaymentTable(regions: OcrRegion[]): string | null {
  if (
    regions.filter(({ text }) => /^Сумма$/iu.test(trimBorders(text))).length < 2 &&
    !regions.some(({ text }) =>
      /^(?:Предмет\s+сч[её]та|Товар\s*\(Услуга\))$/iu.test(trimBorders(text)),
    )
  )
    return null;
  const page = layoutPage(regions);
  const table = readTable(page);
  if (!table) return null;
  const text = (rows: LayoutWord[][]) => rows.map((row) => row.map((word) => word.text).join(" "));
  return [
    ...text(page.rows.slice(0, table.start)),
    ...table.found.map((row) => row.map((cell) => cell.replace(/[\t\r\n]+/gu, " ")).join("\t")),
    ...text(page.rows.slice(table.end)),
  ].join("\n");
}

export function readOcrVatPaymentCells(rawText: string): string[][] {
  return rawText.split(/\r?\n/u).flatMap((line) => {
    const cells = line.split("\t");
    return cells.length === 9 || cells.length === 11 ? [cells] : [];
  });
}
