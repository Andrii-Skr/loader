import Decimal from "decimal.js";
import { readOcrVatPaymentCells } from "./ocr-vat-payment-table";
import { inferPaymentPrice, inferPaymentQuantity } from "./payment-cell-inference";
import { hasConsistentPrintedAmount } from "./printed-amount";
import { parseOcrCellValue } from "./scan-layout";
import type { ParsedIncompleteLineItem, ParsedParty, ParsedVatInvoice } from "./types";

export const datedRuPaymentHeader =
  /^[ \t|]*Сч[её]т[ \t]*(?:№|N[oо]?)[ \t]*([\p{L}\d]+[-–][\d]+)[ \t]+Дата[ \t:]+(\d{1,2}[ \t]+[а-яё]+[ \t]+\d{4}[ \t]*г?\.?|\d{1,2}[.,]\d{1,2}[.,]\d{4})(?!\d)/imu;

const ExactDecimal = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
const money = (value: string) => {
  const parsed = parseOcrCellValue(value.replace(/\u202f/gu, " "), "amount");
  return parsed && /^\d{1,13}\.\d{2}$/u.test(parsed) ? parsed : null;
};
const unitPrice = (value: string) => money(value.replace(/([.,]\d{2})0+$/u, "$1"));
const quantity = (value: string) => {
  const parsed = parseOcrCellValue(value.replace(/\u202f/gu, " "), "quantity");
  return parsed && /^\d{1,12}(?:\.\d{1,3})?$/u.test(parsed) ? parsed : null;
};
const difference = (left: string, right: string) => {
  const value = new ExactDecimal(left).minus(right).toFixed(2);
  return /^\d{1,13}\.\d{2}$/u.test(value) ? value : null;
};
const sum = (left: string, right: string) => {
  const value = new ExactDecimal(left).plus(right).toFixed(2);
  return /^\d{1,13}\.\d{2}$/u.test(value) ? value : null;
};
const thousandsOfCopies = /^[тt]ыс[. ]*[шmw][ \t]*[тt]\.?$/iu;
const copies = /^(?:шт|экз)\.?$/iu;

export function readOcrVatPaymentRows(
  rawText: string,
  invoiceTotal: string | null = null,
  invoiceVat: string | null = null,
): ParsedIncompleteLineItem[] {
  const cellsByRow = readOcrVatPaymentCells(rawText);
  const grossByRow = cellsByRow.map((cells) => money(cells[8]));
  const clipped = cellsByRow.flatMap((cells, index) => {
    const parts = /^(\d{1,13})[.,](\d?)$/u.exec(cells[8].replace(/\s/gu, ""));
    return parts ? [{ index, prefix: parts[1], cents: parts[2] }] : [];
  });
  const minimum = [...grossByRow];
  for (const { index, prefix, cents } of clipped)
    minimum[index] = `${prefix}.${cents.padEnd(2, "0")}`;
  // When the visible prefixes already sum to the independently printed total,
  // no cropped digit can add even one cent. A single clipped cell has one remainder.
  if (invoiceTotal && clipped.length && minimum.every((value) => value !== null)) {
    const remainder = minimum.reduce(
      (value, cell) => value.minus(cell),
      new ExactDecimal(invoiceTotal),
    );
    if (remainder.isZero() || clipped.length === 1) {
      const candidates = clipped.map(({ index, prefix, cents }) => {
        const value = new ExactDecimal(minimum[index] ?? "0").plus(remainder).toFixed(2);
        const [major, minor] = value.split(".");
        const [, , count, , price, , , tax] = cellsByRow[index];
        const vat = money(tax);
        const net = vat && difference(value, vat);
        const availableQuantity = quantity(count);
        const availablePrice = unitPrice(price);
        const compatible =
          new ExactDecimal(major).eq(prefix) &&
          minor.startsWith(cents) &&
          net &&
          availableQuantity &&
          availablePrice &&
          hasConsistentPrintedAmount(availableQuantity, availablePrice, net);
        return { index, value: compatible ? value : null };
      });
      if (candidates.every(({ value }) => value !== null))
        for (const { index, value } of candidates) grossByRow[index] = value;
    }
  }
  return cellsByRow.map((cells, index) => {
    const [ordinal, description, count, unit, price, vatRate, base, vat, gross] = cells;
    const discounted = cells.length === 11;
    const unitName = thousandsOfCopies.test(unit)
      ? "тыс. шт"
      : (parseOcrCellValue(unit, "unit") ?? (unit || null));
    const row: ParsedIncompleteLineItem = {
      lineNo: index + 1,
      sourceLineNo: /^[1-9]\d{0,2}$/u.test(ordinal) ? Number(ordinal) : null,
      description,
      unitName,
      quantity: quantity(count),
      unitPrice: unitPrice(price),
      vatRate: /^(?:\d{1,2}(?:[.,]\d{1,2})?|100)%?$/u.test(vatRate)
        ? vatRate.replace("%", "").replace(",", ".")
        : null,
      lineBaseAmount: money(base),
      lineVatAmount: money(vat),
      lineTotalAmount: grossByRow[index],
      rawRowText: cells.join("\t"),
    };
    const inferredFields: NonNullable<ParsedIncompleteLineItem["inferredFields"]> = [];
    if (row.lineTotalAmount !== null && money(gross) === null)
      inferredFields.push("lineTotalAmount");
    const fill = (field: (typeof inferredFields)[number], value: string | null) => {
      if (value === null || row[field] !== null) return;
      row[field] = value;
      inferredFields.push(field);
    };
    if (discounted && cellsByRow.length === 1 && invoiceTotal === row.lineTotalAmount)
      fill("lineVatAmount", invoiceVat);
    if (row.lineBaseAmount && row.lineVatAmount)
      fill("lineTotalAmount", sum(row.lineBaseAmount, row.lineVatAmount));
    if (row.lineTotalAmount && row.lineVatAmount)
      fill("lineBaseAmount", difference(row.lineTotalAmount, row.lineVatAmount));
    if (row.lineTotalAmount && row.lineBaseAmount)
      fill("lineVatAmount", difference(row.lineTotalAmount, row.lineBaseAmount));
    if (
      !discounted &&
      row.unitPrice &&
      row.lineBaseAmount &&
      (unitName === "тыс. шт" || copies.test(unitName ?? ""))
    )
      fill(
        "quantity",
        inferPaymentQuantity(row.unitPrice, row.lineBaseAmount, unitName === "тыс. шт" ? 3 : 0),
      );
    if (!discounted && row.quantity && row.lineBaseAmount)
      fill("unitPrice", inferPaymentPrice(row.quantity, row.lineBaseAmount));
    if (inferredFields.length) row.inferredFields = inferredFields;
    return row;
  });
}

function role(block: string, label: RegExp): ParsedParty {
  const names = Array.from(block.matchAll(label), (match) => match[1].trim());
  const name = names.length === 1 ? names[0] : "";
  const codes = Array.from(
    block.matchAll(/ИНН\s*(?:\/[КK]ПП\s*)?:?\s*(\d{12}|\d{10})(?!\d)(?:\s*\/\s*(\d{9})(?!\d))?/giu),
  );
  return {
    name: name.split(/[,;]?\s+ИНН(?=\s|:)/iu, 1)[0],
    taxId: codes.length === 1 ? codes[0][1] : null,
    kpp:
      (codes.length === 1 ? codes[0][2] : null) ??
      /КПП\s*:?\s*(\d{9})(?!\d)/iu.exec(block)?.[1] ??
      null,
  };
}

/** This form has separate price, rate, net, VAT and gross columns. */
export function parseOcrVatPaymentInvoice(
  rawText: string,
  header: RegExpMatchArray | null,
  parseDate: (value: string) => string,
): ParsedVatInvoice | null {
  if (!header || header.index === undefined || !readOcrVatPaymentCells(rawText).length) return null;
  const supplierLabel = /^[ \t]*(?:Поставщик|Продавец)[ \t:]+(.+)$/gimu;
  const beforeHeader = rawText.slice(0, header.index);
  const afterHeader = rawText.slice(header.index + header[0].length).split("\t", 1)[0];
  const buyerStarts = /^[ \t]*(?:Покупатель|Заказчик|Платель[щш]ик)[ \t:]+/imu.exec(afterHeader);
  const above = role(beforeHeader, supplierLabel);
  const supplier = above.name
    ? above
    : role(afterHeader.slice(0, buyerStarts?.index ?? afterHeader.length), supplierLabel);
  const recipientBlock = buyerStarts ? afterHeader.slice(buyerStarts.index) : "";
  const payer = role(recipientBlock, /^[ \t]*Платель[щш]ик[ \t:]+(.+)$/gimu);
  const recipient = payer.name
    ? payer
    : role(recipientBlock, /^[ \t]*(?:Заказчик|Покупатель)[ \t:]+(.+)$/gimu);
  const readFooter = (label: RegExp) => {
    const matches = Array.from(rawText.matchAll(label));
    return matches.length === 1 ? money(matches[0][1]) : null;
  };
  const writtenTotal = Array.from(
    rawText.matchAll(
      /^Всего[ \t]+по[ \t]+сч[её]ту[ \t]*:[^\n]*(?:\n[^\n]*)?\(\s*(\d{1,13})\s+руб\.\s+(\d{2})\s+коп\.\s*\)/gimu,
    ),
  );
  const totalAmount =
    readFooter(/^[ \t]*Итого[ \t]*:[ \t]+([^\r\n]+)$/gimu) ??
    (writtenTotal.length === 1 ? `${writtenTotal[0][1]}.${writtenTotal[0][2]}` : null);
  if (!totalAmount) return null;
  const vatAmount =
    readFooter(/^[ \t]*в[ \t]*т\.[ \t]*ч\.[ \t]*НДС[ \t:]+([^\r\n]+)$/gimu) ??
    readFooter(/^[ \t]*В том числе НДС[ \t]+\d+(?:[.,]\d+)?%[ \t:]+([^\r\n]+)$/gimu) ??
    readFooter(
      /^[ \t]*Итого[ \t]*:[ \t]+(\d+(?:[ \u00a0]\d{3})*[.,]\d{2})[ \t]+\d+(?:[ \u00a0]\d{3})*[.,]\d{0,2}[ \t]*$/gimu,
    );
  const rows = readOcrVatPaymentRows(rawText, totalAmount, vatAmount);
  return {
    documentType: "Счет",
    documentNumber: header[1].replace("–", "-"),
    documentDate: parseDate(header[2]),
    supplier,
    recipient,
    totalAmount,
    vatAmount,
    baseAmount: vatAmount === null ? null : difference(totalAmount, vatAmount),
    lineItems: [],
    incompleteLineItems: rows,
    rawText,
    reviewRequired: true,
  };
}
