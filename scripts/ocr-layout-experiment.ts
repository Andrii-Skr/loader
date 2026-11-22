import { readFile, writeFile } from "node:fs/promises";

type Word = { text: string; x: number; y: number; height: number; confidence: number };
type Page = { file: string; name: string; page: number; words: Word[] };
type Column = { name: string; x: number };
const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const letters = (value: string) => /\p{L}/u.test(value);

// Exploration only: retain original OCR tokens and coordinates. No identities or numbers are repaired.
export function inspectLayout(page: Page) {
  const words = page.words;
  const header = words.find((word) =>
    /ПРЕДМЕТ\s+СЧЕТА|Товары\s*\(|Наименование(?:\s+заказа)?$/iu.test(word.text),
  );
  if (!header) return { ...page, words: undefined, status: "no-supported-table-header" };
  const height = median(words.map((word) => word.height));
  const headerWords = words.filter((word) => Math.abs(word.y - header.y) < height * 2.1);
  const columns: Column[] = [{ name: "description", x: header.x }];
  const preliminary = /заказа/iu.test(header.text);
  const names = preliminary
    ? [/^Тираж$/iu, /^Сумма$/iu, /^ВСЕГО$/iu]
    : [
        /^(?:Ед\.?|Единица)$/iu,
        /^Коли?[-ч]|^Кол-во$/iu,
        /^Цена$/iu,
        /^Став[-к]/iu,
        /^(?:Сумма(?:\s+НДС)?|CyMMa)$/iu,
      ];
  for (const pattern of names) {
    for (const word of headerWords
      .filter((word) => pattern.test(word.text))
      .sort((a, b) => a.x - b.x)) {
      columns.push({ name: word.text, x: word.x });
    }
  }
  columns.sort((a, b) => a.x - b.x);
  if (columns.length < 3)
    return { ...page, words: undefined, status: "ambiguous-column-anchors", headerWords };
  const descriptionEnd = (columns[0].x + columns[1].x) / 2;
  // Header labels are centred, but descriptions start at the left edge of their cell.
  // Keep their entire known left-hand region; never split a token using estimated text width.
  const descriptionRight = columns[1].x - height * 0.55;
  const footerLabel = words
    .filter(
      (word) =>
        word.y > header.y + height * 2 && /^(?:Итого:?|Всего к оплате:?)$/iu.test(word.text),
    )
    .sort((a, b) => a.y - b.y)[0];
  const footerY = footerLabel ? footerLabel.y - height * 0.7 : Number.POSITIVE_INFINITY;
  const candidates = words.filter(
    (word) =>
      /^\d{1,6}$/u.test(word.text) &&
      word.x < descriptionEnd &&
      word.y > header.y + height * 0.65 &&
      word.y < footerY,
  );
  const anchors = candidates.filter((anchor) =>
    words.some(
      (word) =>
        word.x > anchor.x + height * 0.5 &&
        word.x < descriptionRight &&
        Math.abs(word.y - anchor.y) < height * 0.55 &&
        letters(word.text),
    ),
  );
  anchors.sort((a, b) => a.y - b.y);
  const first = anchors[0];
  const skew = first
    ? median(
        words
          .filter(
            (word) =>
              word.x > descriptionRight &&
              word.x - first.x > height * 10 &&
              /^[\d ,.%-]+$/u.test(word.text) &&
              Math.abs(word.y - first.y) < height * 0.8,
          )
          .map((word) => (word.y - first.y) / (word.x - first.x)),
      )
    : 0;
  const baseline = (word: Word) => word.y - skew * word.x;
  const readOrder = (tokens: Word[]) => {
    const lines: Word[][] = [];
    for (const token of [...tokens].sort((a, b) => baseline(a) - baseline(b))) {
      const line = lines.find(
        (candidate) => Math.abs(baseline(candidate[0]) - baseline(token)) < height * 0.45,
      );
      if (line) line.push(token);
      else lines.push([token]);
    }
    return lines.flatMap((line) => line.sort((a, b) => a.x - b.x));
  };
  const rows = anchors.map((anchor, index) => {
    const cells = columns.map((column, columnIndex) => {
      const left =
        columnIndex === 0
          ? anchor.x + height * 0.5
          : columnIndex === 1
            ? descriptionRight
            : (columns[columnIndex - 1].x + column.x) / 2;
      const right =
        columnIndex === 0
          ? descriptionRight
          : columns[columnIndex + 1]
            ? (column.x + columns[columnIndex + 1].x) / 2
            : Number.POSITIVE_INFINITY;
      const tokens = readOrder(
        words.filter((word) => {
          if (word === anchor || word.x < left || word.x >= right || word.y >= footerY)
            return false;
          if (columnIndex === 0)
            return (
              baseline(word) >= baseline(anchor) - height * 0.55 &&
              baseline(word) <
                (anchors[index + 1] ? baseline(anchors[index + 1]) - height * 0.55 : footerY)
            );
          const nearest = anchors.reduce(
            (best, candidate) =>
              Math.abs(baseline(candidate) - baseline(word)) <
              Math.abs(baseline(best) - baseline(word))
                ? candidate
                : best,
            anchor,
          );
          return nearest === anchor && Math.abs(baseline(anchor) - baseline(word)) < height * 0.8;
        }),
      );
      return {
        column: column.name,
        tokens,
        rawText: tokens.map((word) => word.text).join(" "),
        uncertain: tokens.length === 0 || tokens.some((word) => word.confidence < 0.85),
      };
    });
    return { ordinal: anchor.text, anchor, cells };
  });
  return {
    name: page.name,
    page: page.page,
    file: page.file,
    status: "experimental-geometry-only",
    limitations: [
      "No widths/polygons in input; horizontal bands approximate.",
      "Skew can separate cells; retained coordinates allow source verification.",
      "No identities, units or numeric values are inferred.",
    ],
    header: words.filter((word) => word.y < header.y - height * 0.6),
    columnAnchors: columns,
    rows,
    footer: words.filter((word) => word.y >= footerY),
  };
}

const input = process.argv[2] ?? "/tmp/loader-rapidocr-results.json";
const output = process.argv[3] ?? "/tmp/loader-ocr-layout-experiment.json";
const pages = JSON.parse(await readFile(input, "utf8")) as Page[];
const result = pages.map(inspectLayout);
await writeFile(output, JSON.stringify(result, null, 2));
console.log(
  JSON.stringify(
    result.map((page) => ({
      name: page.name,
      page: page.page,
      status: page.status,
      rows: "rows" in page ? page.rows?.length : 0,
    })),
    null,
    2,
  ),
);
