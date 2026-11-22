import Decimal from "decimal.js";
import { readCanonicalPaymentRows } from "./incomplete-rows";
import { readOcrVatPaymentRows } from "./ocr-vat-payment-invoice";
import { readOcrVatPaymentCells } from "./ocr-vat-payment-table";
import {
  inferPaymentAmount,
  inferPaymentPrice,
  inferPaymentQuantity,
} from "./payment-cell-inference";
import { readObservedRuPaymentTable } from "./ru-payment-layout";
import type { ParsedIncompleteLineItem, ParsedVatInvoice } from "./types";

const ExactDecimal = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
const money = (value: Decimal) => {
  const result = value.toFixed(2);
  return /^\d{1,13}\.\d{2}$/u.test(result) ? result : null;
};
const printedSubtotal = /^[ \t|]*Итого\s*:[ \t]*(\d+(?:[ \u00a0]\d{3})*[.,-]\d{2})(?![\d.,])/imu;
const copies = /^(?:шт|экз)\.?$/iu;

function isGrossTable(rawText: string, vat: { included: boolean } | null = null) {
  return (
    vat?.included ??
    (/В том числе\s+НДС/iu.test(rawText) ||
      (/Платель[щш]ик/iu.test(rawText) && !/Покупатель/iu.test(rawText)))
  );
}

const observedRows = (
  table: ReturnType<typeof readObservedRuPaymentTable>,
  rawText: string,
): ParsedIncompleteLineItem[] =>
  table?.rows.map((row) => {
    const gross = isGrossTable(rawText, table.vat);
    return {
      ...row,
      lineBaseAmount: gross ? null : row.amount,
      lineVatAmount: null,
      lineTotalAmount: gross ? row.amount : null,
      vatRate: table.vat?.rate ?? null,
      rawRowText: row.raw,
    };
  }) ?? [];

export function readScannedInvoiceRows(rawText: string): ParsedIncompleteLineItem[] {
  const positioned = readOcrVatPaymentRows(rawText);
  if (positioned.length) return positioned;
  const table = readObservedRuPaymentTable(rawText);
  const canonical = readCanonicalPaymentRows(rawText, isGrossTable(rawText, table?.vat));
  return canonical.length ? canonical : observedRows(table, rawText);
}

function printedRowAmount(row: ParsedIncompleteLineItem, gross: boolean) {
  return gross ? row.lineTotalAmount : row.lineBaseAmount;
}

export function completeScannedPaymentRows(invoice: ParsedVatInvoice): ParsedVatInvoice {
  // These two forms have explicit row VAT columns and their own cell arithmetic.
  if (
    readOcrVatPaymentCells(invoice.rawText).length ||
    /^Предварительный/iu.test(invoice.documentType)
  )
    return invoice;
  const table = readObservedRuPaymentTable(invoice.rawText);
  const partial = [...(invoice.incompleteLineItems ?? [])];
  const seen = new Set([...invoice.lineItems, ...partial].map((row) => row.lineNo));
  const countText = /Всего\s+наименований\s+(\d{1,3})(?!\d)/iu.exec(invoice.rawText)?.[1];
  const count = table?.count ?? (countText ? Number(countText) : null);
  if (
    count !== null &&
    count > seen.size &&
    table?.rows.length === count &&
    table.rows.every((row, index) => row.sourceLineNo === index + 1)
  ) {
    partial.push(...observedRows(table, invoice.rawText).filter((row) => !seen.has(row.lineNo)));
  }
  if (!partial.length) return invoice;
  const gross = isGrossTable(invoice.rawText, table?.vat);
  const amountField = gross ? "lineTotalAmount" : "lineBaseAmount";
  const subtotal =
    table?.subtotal ??
    printedSubtotal.exec(invoice.rawText)?.[1].replace(/\s/gu, "").replace(/[,-]/gu, ".") ??
    null;
  const rows = partial.map((row) => ({ ...row, inferredFields: [...(row.inferredFields ?? [])] }));
  const all = [...invoice.lineItems, ...rows];
  const ordinalSet = new Set(all.map((row) => row.lineNo));
  const missingAmount = rows.filter((row) => row[amountField] === null);
  if (
    subtotal !== null &&
    subtotal === (gross ? invoice.totalAmount : invoice.baseAmount) &&
    count === all.length &&
    ordinalSet.size === count &&
    all.every((row) => row.lineNo >= 1 && row.lineNo <= count) &&
    missingAmount.length === 1
  ) {
    const [row] = missingAmount;
    const otherAmounts = all.filter((other) => other !== row).map((other) => other[amountField]);
    if (row.quantity && row.unitPrice && otherAmounts.every((value) => value !== null)) {
      const value = inferPaymentAmount(row.quantity, row.unitPrice, subtotal, otherAmounts);
      if (value) {
        row[amountField] = value;
        row.inferredFields.push(amountField);
      }
    }
  }

  for (const row of rows) {
    const amount = printedRowAmount(row, gross);
    if (amount && row.quantity && !row.unitPrice) {
      row.unitPrice = inferPaymentPrice(row.quantity, amount);
      if (row.unitPrice) row.inferredFields.push("unitPrice");
    }
    if (amount && row.unitPrice && row.quantity === null && copies.test(row.unitName ?? "")) {
      row.quantity = inferPaymentQuantity(row.unitPrice, amount, 0);
      if (row.quantity) row.inferredFields.push("quantity");
    }
  }

  const missingVat = rows.filter((row) => row.lineVatAmount === null);
  const printedAmounts = all.map((row) => row[amountField]);
  if (
    subtotal !== null &&
    invoice.vatAmount !== null &&
    invoice.baseAmount !== null &&
    new ExactDecimal(invoice.baseAmount).plus(invoice.vatAmount).eq(invoice.totalAmount) &&
    printedAmounts.every((value) => value !== null) &&
    printedAmounts.reduce((total, value) => total.plus(value), new ExactDecimal(0)).eq(subtotal) &&
    missingVat.length === 1
  ) {
    const [row] = missingVat;
    const otherVat = all.filter((other) => other !== row).map((other) => other.lineVatAmount);
    if (otherVat.every((value) => value !== null)) {
      const value = money(
        otherVat.reduce(
          (remaining, vat) => remaining.minus(vat),
          new ExactDecimal(invoice.vatAmount),
        ),
      );
      if (value !== null) {
        row.lineVatAmount = value;
        row.inferredFields.push("lineVatAmount");
      }
    }
  }
  for (const row of rows) {
    if (row.lineVatAmount === null || row[amountField] === null) continue;
    const otherField = gross ? "lineBaseAmount" : "lineTotalAmount";
    if (row[otherField] !== null) continue;
    const amount = new ExactDecimal(row[amountField]);
    row[otherField] = money(
      gross ? amount.minus(row.lineVatAmount) : amount.plus(row.lineVatAmount),
    );
    if (row[otherField] !== null) row.inferredFields.push(otherField);
  }
  return {
    ...invoice,
    incompleteLineItems: rows.sort((a, b) => a.lineNo - b.lineNo),
    reviewRequired: true,
  };
}
