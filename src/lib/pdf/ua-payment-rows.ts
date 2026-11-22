import { normalizeMoney, normalizeSpaces } from "@/lib/pdf/shared";
import Decimal from "decimal.js";

const ExactDecimal = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
const number = "\\d+(?:[ \\u00a0\\u202f]\\d{3})*";
const unit = "(?:ш[тt]|[тt][иi][сs]\\.\\s*п(?:р[иі]м?|[иі]))";
const rowCells = new RegExp(
  `^(.*?[^№\\s])\\s+(${number}(?:[,.]\\d{1,6})?)\\s*(${unit})\\s*(${number}[,.]\\d{2,10})\\s+(${number}[,.]\\d{2})(?!\\d)(?:[^\\S\\r\\n]*(?:\\n(.*))?)$`,
  "isu",
);
const orderStart = /^([1-9]\d{0,2})\s+\d{3,}\s+\d{2}\.\d{2}\.\d{4}(?:\s+|$)/u;

const normalizeOrderDescription = (description: string): string =>
  normalizeSpaces(description)
    .replace(/(?<![\p{L}\d])[Nn][oо](?=\s*\d)|№[oо](?=\s*\d)/gu, "№")
    .replace(
      /(№\s*\d+\s+|сто?р\s+|\/\s*)([AB])(?=\d{1,2}(?![\p{L}\d]))/gu,
      (_, prefix, letter) => `${prefix}${letter === "A" ? "А" : "В"}`,
    )
    .replace(/(?<=\d)\s*[cс]то[pр](?!\p{L})/gu, " стор")
    .replace(/(?<=\/|\d)[yу][kк][pр](?=\s|\/|$)/gu, "укр");

const parseRow = (lineNo: number, body: string, rawRowText: string, orderTable: boolean) => {
  const match = rowCells.exec(body);
  if (!match) return null;
  const [, description, quantity, unitName, unitPrice, lineBaseAmount, continuation] = match;
  const count = normalizeMoney(quantity);
  const price = normalizeMoney(unitPrice);
  const base = normalizeMoney(lineBaseAmount);
  const q = new ExactDecimal(count);
  if (!q.gt(0) || q.times(price).toDecimalPlaces(2).minus(base).abs().gt("0.01")) return null;
  const label = `${description} ${continuation ?? ""}`;
  return {
    lineNo,
    description: orderTable ? normalizeOrderDescription(label) : normalizeSpaces(label),
    quantity: count,
    unitName: /^ш/iu.test(unitName) ? "шт" : "тис.прим",
    unitPrice: price,
    lineBaseAmount: base,
    rawRowText,
  };
};

/** Read scanned payment rows only when the printed row count and subtotal corroborate them. */
export const recoverUaPaymentRows = (rawText: string, subtotal: string) => {
  const lines = rawText.split("\n").map((line) => line.trim());
  const start = lines.findIndex(
    (line) => /^[#$]?№[оo$°]*\s+/iu.test(line) && /Товар|Найменування/iu.test(line),
  );
  if (start < 0) return null;
  const end = lines.findIndex(
    (line, index) => index > start && /^(?:Всього|Разом)\s*:/iu.test(line),
  );
  if (end <= start + 1) return null;
  const heading = lines.slice(start, Math.min(start + 3, end)).join(" ");
  if (!/Кіл/iu.test(heading) || !/Ц[іи]на\s+без/iu.test(heading) || !/Сума\s+без/iu.test(heading))
    return null;
  if (/Знижка/iu.test(heading)) return null;

  const count = Number(
    lines
      .slice(end + 1)
      .join("\n")
      .match(/^(?:Всього|Усього)\s+найменувань\s+([1-9]\d{0,2})(?!\d)/imu)?.[1],
  );
  if (!count) return null;
  const table = lines.slice(start + 1, end);
  const orderTable = /Дата.{0,60}замовлення/iu.test(heading);
  const anchors = table.flatMap((line, index) => {
    const match = orderStart.exec(line);
    return match ? [{ index, match }] : [];
  });

  const rows = orderTable
    ? anchors.map(({ index, match }, position) => {
        const rawRow = table.slice(index, anchors[position + 1]?.index).join("\n");
        return parseRow(Number(match[1]), rawRow.slice(match[0].length).trim(), rawRow, true);
      })
    : table.flatMap((line, index) => {
        // A scan may move the printed ordinal just above or below its cells.
        if (count !== 1) return [];
        const inline = /^1\s+/u.exec(line);
        if (!inline && table[index - 1] !== "1" && table[index + 1] !== "1") return [];
        let body = inline ? line.slice(inline[0].length) : line;
        if (/Код\s+Товар/iu.test(heading)) {
          const stockCode = /^\d{5,}\s+/u.exec(body);
          if (!stockCode) return [];
          body = body.slice(stockCode[0].length);
        }
        const rawRow = inline ? line : table[index - 1] === "1" ? `1\n${line}` : `${line}\n1`;
        const row = parseRow(1, body, rawRow, false);
        return row ? [row] : [];
      });

  if (rows.length !== count || rows.some((row, index) => row?.lineNo !== index + 1)) return null;
  const complete = rows.filter((row) => row !== null);
  const printedBase = complete.reduce(
    (sum, row) => sum.plus(row.lineBaseAmount),
    new ExactDecimal(0),
  );
  return printedBase.eq(subtotal) ? complete : null;
};
