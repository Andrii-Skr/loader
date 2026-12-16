import Decimal from "decimal.js";
import { normalizeMoney, normalizeSpaces } from "./shared";
import type { ParsedLineItem } from "./types";

const columnNumbers =
  /^[АA]\s+1\s+1[аa]\s+1[б6]\s+2\s+2[аa]\s+3\s+4\s+5\s+6\s+7\s+8\s+9\s+10\s+10[аa]\s+11\s+12\s+12[аa]\s+13\s+14\s*$/imu;
const printedMoney = String.raw`\d+(?:[ \u00a0]\d{3})*[.,]\d{2}`;
const totalRow = new RegExp(
  String.raw`^Всего к оплате[ \t]+\(9\)[ \t]+(${printedMoney})[ \t]+(?:[xх][ \t]+)?(${printedMoney})[ \t]+(${printedMoney})[ \t]*$`,
  "imu",
);
const rowStart = /^\s*(\d{2,8})[ \t]+(?=(?:Журнал|Газета)\s+["«])/gimu;
const rowValues = new RegExp(
  String.raw`^(\d{1,3})[ \t]+.+?[ \t]+(\d{3})[ \t]+([\p{L}.]+)[ \t]+(\d+(?:[ \u00a0]\d{3})*)[ \t]+(${printedMoney})[ \t]+(${printedMoney})[ \t]+(?:акциза|без акциза)[ \t]+(\d{1,2}%)[ \t]+(${printedMoney})[ \t]+(${printedMoney})(?=[ \t]*$)`,
  "imu",
);
const supplementalTitle =
  /^[ \t]*(?:(\d{1,3})[ \t]+)?(\d{2,8})[ \t]+((?:Журнал|Газета)\s+["«][^"»\n]*(?:\n[^"»\n]+)?["»])(?:[ \t]*№[ \t]*(\d+(?:\/\d+)?(?:-\d{2})?))?/gimu;
const trailingIssue = /[№N][ \t]*(\d+(?:\/\d+)?(?:-\d{2})?)[ \t]*$/imu;

/** Read the 2026 transfer form whose supplementary table repeats titles by product code. */
export function readRuTransferRows(text: string) {
  const header = columnNumbers.exec(text);
  const total = totalRow.exec(text);
  if (!header || !total || header.index >= total.index) return null;

  const body = text.slice(header.index + header[0].length, total.index);
  const starts = [...body.matchAll(rowStart)];
  const titles = [...text.slice(total.index + total[0].length).matchAll(supplementalTitle)];
  const lineItems: ParsedLineItem[] = [];
  for (const [index, start] of starts.entries()) {
    const code = start[1];
    const raw = body.slice(start.index, starts[index + 1]?.index).trim();
    const values = rowValues.exec(raw);
    if (!values || Number(values[1]) !== index + 1) return null;
    const matches = titles.filter(
      (title) => title[2] === code && (!title[1] || Number(title[1]) === index + 1),
    );
    if (matches.length !== 1) return null;
    const [, , , title, supplementIssue] = matches[0];
    const primaryIssue = trailingIssue.exec(raw)?.[1];
    if (supplementIssue && primaryIssue && supplementIssue !== primaryIssue) return null;
    const issue = supplementIssue ?? primaryIssue;
    if (!issue) return null;
    const [, ordinal, unitCode, unitName, quantity, unitPrice, base, vatRate, vat, gross] = values;
    if (!new Decimal(normalizeMoney(base)).plus(normalizeMoney(vat)).eq(normalizeMoney(gross)))
      return null;
    lineItems.push({
      lineNo: Number(ordinal),
      description: `${normalizeSpaces(title)} №${issue}`,
      sourceRowCode: code,
      serviceCode: null,
      itemTypeCode: null,
      unitCode,
      unitName: unitName.toLocaleLowerCase("ru-RU"),
      quantity: normalizeMoney(quantity),
      unitPrice: normalizeMoney(unitPrice),
      vatRate,
      benefitCode: null,
      lineBaseAmount: normalizeMoney(base),
      lineVatAmount: normalizeMoney(vat),
      lineTotalAmount: normalizeMoney(gross),
      exciseAmount: null,
      countryCode: null,
      countryName: null,
      customsDeclarationNumber: null,
      rawRowText: normalizeSpaces(raw),
    });
  }

  const [baseAmount, vatAmount, totalAmount] = total.slice(1).map(normalizeMoney);
  const reconciles = [
    ["lineBaseAmount", baseAmount],
    ["lineVatAmount", vatAmount],
    ["lineTotalAmount", totalAmount],
  ] as const;
  if (
    !lineItems.length ||
    !reconciles.every(([field, expected]) =>
      lineItems.reduce((sum, row) => sum.plus(row[field] ?? 0), new Decimal(0)).eq(expected),
    )
  )
    return null;

  return { baseAmount, vatAmount, totalAmount, lineItems };
}
