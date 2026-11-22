import { arrangeScanWords } from "./scan-text";

export type OcrWord = {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  lineKey?: string;
};
export type ScanRectangle = { left: number; top: number; width: number; height: number };
export type OcrCellKey = "unit" | "quantity" | "unitPrice" | "amount";
export type OcrTableCell = {
  key: OcrCellKey;
  rawText: string;
  value: string | null;
  words: OcrWord[];
  rectangle: ScanRectangle;
};
export type OcrTableRow = {
  lineNo: string;
  description: string;
  rawText: string;
  cells: OcrTableCell[];
};
export type OcrTableLayout = {
  legacy: boolean;
  rows: OcrTableRow[];
  footer: string;
  rectangle: ScanRectangle;
};

export const parseOcrWords = (tsv: string | null | undefined): OcrWord[] =>
  (tsv ?? "")
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const fields = line.split("\t");
      if (fields[0] !== "5" || !fields[11]?.trim()) return [];
      const [x, y, width, height, confidence] = fields.slice(6, 11).map(Number);
      if (![x, y, width, height, confidence].every(Number.isFinite) || width <= 0 || height <= 0)
        return [];
      return [
        {
          text: fields.slice(11).join("\t").trim(),
          x,
          y,
          width,
          height,
          confidence,
          lineKey: fields.slice(1, 5).join(":"),
        },
      ];
    });

const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
const meaningful = (word: OcrWord) => /[\p{L}\d]/u.test(word.text);
const clean = (value: string) => value.replace(/[|\[\]]/gu, "").trim();

/** Preserve Tesseract's own baseline/paragraph grouping rather than mixing adjacent skewed lines. */
export const renderOcrLines = (words: OcrWord[], table = false): string => {
  const typicalHeight = median(words.filter(meaningful).map((word) => word.height));
  const filtered = table
    ? words.filter(
        (word) =>
          word.height >= typicalHeight * 0.35 &&
          !/^[|\[\]_.—-]+$/u.test(word.text) &&
          !(word.text === "1" && word.width < word.height * 0.2),
      )
    : words;
  if (!filtered.every((word) => word.lineKey)) return arrangeScanWords(filtered);
  const groups = new Map<string, OcrWord[]>();
  for (const word of filtered) {
    const key = word.lineKey ?? "";
    const line = groups.get(key) ?? [];
    line.push(word);
    groups.set(key, line);
  }
  return [...groups.values()]
    .map((line) =>
      line
        .sort((a, b) => a.x - b.x)
        .map((word) => (table ? word.text.replace(/[|\[\]]/gu, " ") : word.text))
        .join(" ")
        .replace(/ +/gu, " ")
        .trim(),
    )
    .filter(Boolean)
    .join("\n");
};
export const composeRenderedScanTable = (
  table: string,
  outsideWords: OcrWord[],
  rectangle: ScanRectangle,
): string =>
  [
    renderOcrLines(outsideWords.filter((word) => word.y + word.height / 2 < rectangle.top)),
    table,
    renderOcrLines(
      outsideWords.filter((word) => word.y + word.height / 2 > rectangle.top + rectangle.height),
    ),
  ]
    .filter(Boolean)
    .join("\n");

export const composeScanTableCandidate = (
  tableWords: OcrWord[],
  outsideWords: OcrWord[],
  rectangle: ScanRectangle,
): string =>
  [
    renderOcrLines(outsideWords.filter((word) => word.y + word.height / 2 < rectangle.top)),
    renderOcrLines(
      tableWords.filter(
        (word) =>
          word.y + word.height / 2 >= rectangle.top &&
          word.y + word.height / 2 <= rectangle.top + rectangle.height,
      ),
      true,
    ),
    renderOcrLines(
      outsideWords.filter((word) => word.y + word.height / 2 > rectangle.top + rectangle.height),
    ),
  ]
    .filter(Boolean)
    .join("\n");

export const findScanTable = (
  words: OcrWord[],
  width: number,
  height: number,
): ScanRectangle | null => {
  const heading = words.find((word) => /Товары|Тираж|ПРЕДМЕТ|Наименование/iu.test(word.text));
  if (!heading) return null;
  const footer = words
    .filter(
      (word) => /^(?:Итого:?|Всего)$/iu.test(word.text) && word.y > heading.y + heading.height * 3,
    )
    .sort((a, b) => a.y - b.y)[0];
  if (!footer) return null;
  const top = Math.max(0, Math.floor(heading.y - heading.height * 1.6));
  const bottom = Math.min(height, Math.ceil(footer.y + footer.height * 1.1));
  return bottom > top ? { left: 0, top, width, height: bottom - top } : null;
};

export const replaceScanTable = (
  words: OcrWord[],
  rectangle: ScanRectangle,
  table: string,
): string =>
  [
    arrangeScanWords(words.filter((word) => word.y + word.height / 2 < rectangle.top)),
    table,
    arrangeScanWords(
      words.filter((word) => word.y + word.height / 2 > rectangle.top + rectangle.height),
    ),
  ]
    .filter(Boolean)
    .join("\n");

export const parseOcrCellValue = (value: string, key: OcrCellKey): string | null => {
  const raw = clean(value);
  if (key === "unit")
    return /^(?:шт|экз|[шw][тtr]|[eе][tт])$/iu.test(raw)
      ? /^экз$/iu.test(raw)
        ? "экз"
        : "шт"
      : null;
  if (
    !(
      key === "quantity"
        ? /^\d+(?:[ \u00a0]\d{3})*(?:[.,]\d+)?$/u
        : /^\d+(?:[ \u00a0]\d{3})*[.,-]\d{2}$/u
    ).test(raw)
  )
    return null;
  return raw
    .replace(/\s/gu, "")
    .replace(",", ".")
    .replace(/-(\d{2})$/u, ".$1");
};

/** Retain every geometrically located row, including missing or invalid numeric cells. */
export const analyzeScanTable = (words: OcrWord[]): OcrTableLayout | null => {
  const heading = words.find((word) => /^(?:Товары|Наименование)$/iu.test(word.text));
  if (!heading) return null;
  const height = median(words.filter(meaningful).map((word) => word.height));
  if (!height) return null;
  const headers = words.filter((word) => Math.abs(word.y - heading.y) < height * 1.6);
  const legacy = /^Наименование$/iu.test(heading.text);
  const quantity = headers.find((word) => /^(?:Кол-во|Коли?-|чество)$/iu.test(word.text));
  const unit = headers.find((word) => /^(?:Е[дп]|E[dgpn]|Единица)\.?$/iu.test(word.text));
  const price = headers.find((word) => /^Цена$/iu.test(word.text));
  const amount = headers.find((word) => /^(?:Сумма|Cymma)$/iu.test(word.text));
  if (
    !quantity ||
    !unit ||
    !price ||
    !amount ||
    !(
      heading.x < Math.min(quantity.x, unit.x) &&
      Math.max(quantity.x, unit.x) < price.x &&
      price.x < amount.x
    )
  )
    return null;
  const footer = words
    .filter((word) => /^Итого:?$/iu.test(word.text) && word.y > heading.y + height * 2)
    .sort((a, b) => a.y - b.y)[0];
  if (!footer) return null;
  const center = (word: OcrWord) => word.x + word.width / 2;
  const columns = [
    { key: "quantity" as const, word: quantity },
    { key: "unit" as const, word: unit },
    { key: "unitPrice" as const, word: price },
    { key: "amount" as const, word: amount },
  ].sort((a, b) => a.word.x - b.word.x);
  const boundaries = columns.map((column, index) =>
    index === 0
      ? column.word.x - height * 0.25
      : (center(columns[index - 1].word) + center(column.word)) / 2,
  );
  // Only an explicit slim header rule can establish a divider. Do not remove
  // a real Roman/Cyrillic I merely because its glyph is narrow.
  const descriptionDividers = headers.filter(
    (word) =>
      word.text === "|" &&
      word.width < word.height * 0.2 &&
      Math.abs(center(word) - boundaries[0]) < height * 0.75,
  );
  const isDescriptionRule = (word: OcrWord) =>
    /^[IІ|]$/u.test(word.text) &&
    word.width < word.height * 0.2 &&
    descriptionDividers.some((divider) => Math.abs(center(divider) - center(word)) <= 3);
  const anchors = words
    .filter(
      (word) =>
        /^(?:\d{1,3}|З)$/iu.test(clean(word.text)) &&
        word.x < heading.x &&
        word.y > heading.y + height * 0.65 &&
        word.y < footer.y - height * 0.5,
    )
    .sort((a, b) => a.y - b.y);
  // A damaged/missing ordinal must not erase a row whose description and numeric
  // columns still establish its physical position.
  for (const word of words.filter(
    (word) =>
      /\p{L}/u.test(clean(word.text)) &&
      word.x < boundaries[0] * 0.65 &&
      word.y > heading.y + height &&
      word.y < footer.y - height,
  )) {
    if (anchors.some((anchor) => Math.abs(anchor.y - word.y) < height)) continue;
    const numeric = columns.flatMap((column, index) => {
      if (column.key === "unit") return [];
      const candidates = words.filter(
        (other) =>
          center(other) >= boundaries[index] &&
          center(other) < (boundaries[index + 1] ?? Number.POSITIVE_INFINITY) &&
          Math.abs(other.y - word.y) < height * 1.7 &&
          /\d/u.test(other.text),
      );
      candidates.sort((left, right) => Math.abs(left.y - word.y) - Math.abs(right.y - word.y));
      return candidates.length ? [candidates[0]] : [];
    });
    if (numeric.length < 2) continue;
    const slopes = numeric.flatMap((left, index) =>
      numeric
        .slice(index + 1)
        .filter((right) => Math.abs(right.x - left.x) > height * 5)
        .map((right) => (right.y - left.y) / (right.x - left.x)),
    );
    const slope = median(slopes);
    const predictedY = median(numeric.map((other) => other.y + slope * (word.x - other.x)));
    if (Math.abs(word.y - predictedY) > height * 0.6) continue;
    anchors.push({ ...word, text: "", x: Math.max(0, word.x - height), width: 0 });
  }
  anchors.sort((a, b) => a.y - b.y);
  if (!anchors.length || anchors.length > 50) return null;
  const first = anchors[0];
  const skew = median(
    words
      .filter(
        (word) =>
          word.x > quantity.x &&
          Math.abs(word.y - first.y) < height &&
          /^[\d ,.%-]+$/u.test(word.text),
      )
      .map((word) => (word.y - first.y) / (word.x - first.x)),
  );
  const baseline = (word: OcrWord) => word.y - skew * word.x;
  const rows = anchors.map((anchor, index): OcrTableRow => {
    const rowWords = words.filter(
      (word) =>
        word !== anchor &&
        word.y < footer.y - height * 0.4 &&
        Math.abs(baseline(word) - baseline(anchor)) < height * 0.9,
    );
    const cells: OcrTableCell[] = columns.map((column, columnIndex) => {
      const left = boundaries[columnIndex];
      const right =
        boundaries[columnIndex + 1] ??
        Math.max(...words.map((word) => word.x + word.width)) + height;
      const tokens = rowWords
        .filter((word) => center(word) >= left && center(word) < right)
        .sort((a, b) => a.x - b.x);
      const y = anchor.y + skew * ((left + right) / 2 - anchor.x);
      return {
        key: column.key,
        words: tokens,
        rawText: "",
        value: null,
        rectangle: {
          left: Math.max(0, Math.floor(left)),
          top: Math.max(0, Math.floor(y - height * 0.4)),
          width: Math.ceil(right - left),
          height: Math.ceil(height * 1.9),
        },
      };
    });
    for (const token of rowWords) {
      const joined = token.text.match(/^(\d+(?:[.,]\d+)?)[|]?(шт|экз)$/iu);
      if (!joined || center(token) < boundaries[0] || token.x >= boundaries[2]) continue;
      for (const cell of cells) cell.words = cell.words.filter((word) => word !== token);
      cells.find((cell) => cell.key === "quantity")?.words.push({ ...token, text: joined[1] });
      cells.find((cell) => cell.key === "unit")?.words.push({ ...token, text: joined[2] });
    }
    for (const cell of cells) {
      cell.rawText = clean(
        cell.words
          .filter(
            (word) => meaningful(word) && !(word.text === "1" && word.width < word.height * 0.2),
          )
          .map((word) => word.text)
          .join(" "),
      );
      cell.value = parseOcrCellValue(cell.rawText, cell.key);
    }
    const descriptionWords = words.filter(
      (word) =>
        /[\p{L}\d№«»"“”]/u.test(word.text) &&
        !isDescriptionRule(word) &&
        word.height >= height * 0.35 &&
        word.x > anchor.x + anchor.width &&
        center(word) < boundaries[0] &&
        baseline(word) >= baseline(anchor) - height * 0.65 &&
        baseline(word) <
          (anchors[index + 1]
            ? baseline(anchors[index + 1]) - height * 0.65
            : baseline(footer) - height * 0.5),
    );
    return {
      lineNo: /^З$/iu.test(clean(anchor.text)) ? "3" : clean(anchor.text),
      description: clean(renderOcrLines(descriptionWords, true)).replace(/\n/gu, " "),
      rawText: arrangeScanWords([
        ...descriptionWords,
        ...rowWords.filter((word) => center(word) >= boundaries[0]),
      ]),
      cells,
    };
  });
  const printedCount = renderOcrLines(words).match(/Всего\s+наименований\s+(\d+)/iu)?.[1];
  if (printedCount && rows.length > Number(printedCount)) return null;
  return {
    legacy,
    rows,
    footer: arrangeScanWords(
      words.filter((word) => word.y >= footer.y - height * 0.4 && word.y < footer.y + height * 1.3),
    ),
    rectangle: {
      left: 0,
      top: Math.max(0, heading.y - height),
      width: Math.max(...words.map((word) => word.x + word.width)),
      height: footer.y - heading.y + height * 2,
    },
  };
};

export const renderScanTable = (layout: OcrTableLayout): string =>
  [
    layout.legacy
      ? "№ Наименование товара Единица измерения Количество Цена Сумма"
      : "№ Товары (работы, услуги) Кол-во Ед. Цена Сумма",
    ...layout.rows.map((row) =>
      [
        row.lineNo,
        row.description,
        ...(["unit", "quantity", "unitPrice", "amount"] as const).map(
          (key) => row.cells.find((cell) => cell.key === key)?.rawText ?? "",
        ),
      ].join("\t"),
    ),
    layout.footer,
  ].join("\n");

/** Compatible entry point; incomplete cells remain empty/raw instead of dropping their row. */
export const reconstructModernScanTable = (words: OcrWord[]): string | null => {
  const layout = analyzeScanTable(words);
  return layout ? renderScanTable(layout) : null;
};
