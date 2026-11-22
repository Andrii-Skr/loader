import { needsInvoiceReview } from "./integrity";
import { countRuPaymentInvoices, getRuInvoiceIdentity, parseRuPaymentInvoice } from "./invoice-ru";
import { type OcrRegion, layoutPage } from "./ocr-reading-order";
import { hasConsistentPrintedAmount } from "./printed-amount";
import { isValidRuTaxId } from "./tax-id";
import type { ParsedVatInvoice } from "./types";

function tryParse(text: string): ParsedVatInvoice | null {
  try {
    return parseRuPaymentInvoice(text);
  } catch {
    return null;
  }
}

function preservesParsedFields(previous: ParsedVatInvoice, candidate: ParsedVatInvoice) {
  const headers = [
    "documentNumber",
    "documentDate",
    "documentType",
    "baseAmount",
    "vatAmount",
    "totalAmount",
  ] as const;
  if (headers.some((key) => previous[key] !== candidate[key])) return false;
  for (const role of ["supplier", "recipient"] as const) {
    if (
      previous[role].name !== candidate[role].name ||
      previous[role].taxId !== candidate[role].taxId ||
      previous[role].kpp !== candidate[role].kpp
    )
      return false;
  }
  return [...previous.lineItems, ...(previous.incompleteLineItems ?? [])].every((row) => {
    const next = candidate.lineItems[row.lineNo - 1];
    return (
      next &&
      Object.entries(row).every(
        ([key, value]) =>
          key === "rawRowText" ||
          key === "sourceLineNo" ||
          value == null ||
          value === "" ||
          value === Reflect.get(next, key),
      )
    );
  });
}

function confirmsPrintedTotals(text: string, { totalAmount, vatAmount }: ParsedVatInvoice) {
  const amounts = new Set<string>();
  for (const line of text.split("\n")) {
    if (
      !/^[ \t|]*(?:Итого(?:\s+(?:с\s+)?НДС)?\s*:|Всего\s+(?:к\s*оплате|по\s+счету)\s*:|В\s+том\s+числе\s+НДС)/iu.test(
        line,
      )
    )
      continue;
    for (const [money] of line.matchAll(
      /(?<![\d.,+\-])\d+(?:[ \u00a0]\d{3})*[.,-]\d{2}(?![\d.,])/gu,
    ))
      amounts.add(money.replace(/\s/gu, "").replace(/[,-]/gu, "."));
  }
  return vatAmount !== null && amounts.has(totalAmount) && amounts.has(vatAmount);
}

/** Try the skew-corrected line order only when it restores a reconciled payment table. */
export function recoverRuPaymentReadingOrder(baseline: string, regions: OcrRegion[]): string {
  const identity = getRuInvoiceIdentity(baseline);
  if (!identity || countRuPaymentInvoices(baseline) !== 1) return baseline;
  const previous = tryParse(baseline);
  if (previous && !needsInvoiceReview(previous)) return baseline;

  const { text } = layoutPage(regions);
  if (
    text === baseline ||
    getRuInvoiceIdentity(text) !== identity ||
    countRuPaymentInvoices(text) !== 1
  )
    return baseline;
  const candidate = tryParse(text);
  if (
    !candidate ||
    candidate.lineItems.length <= (previous?.lineItems.length ?? 0) ||
    needsInvoiceReview(candidate) ||
    !confirmsPrintedTotals(text, candidate) ||
    (previous && !preservesParsedFields(previous, candidate))
  )
    return baseline;

  for (const party of [candidate.supplier, candidate.recipient]) {
    if (!party.name || (party.taxId !== null && !isValidRuTaxId(party.taxId))) return baseline;
  }
  const printedCount = /Всего\s+наименований\s+(\d+)/iu.exec(text)?.[1];
  if (printedCount && Number(printedCount) !== candidate.lineItems.length) return baseline;
  const amountsAgree = candidate.lineItems.every(
    ({ quantity, unitPrice, lineBaseAmount, lineTotalAmount }) =>
      hasConsistentPrintedAmount(quantity, unitPrice, lineBaseAmount) ||
      (lineTotalAmount !== null &&
        hasConsistentPrintedAmount(quantity, unitPrice, lineTotalAmount)),
  );
  return amountsAgree ? text : baseline;
}
