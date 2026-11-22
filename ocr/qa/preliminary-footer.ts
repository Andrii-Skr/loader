import { isDeepStrictEqual } from "node:util";

import { detectAndParseDocument } from "@/lib/pdf/registry";
import { normalizeSpaces } from "@/lib/pdf/shared";
import type { ParsedVatInvoice } from "@/lib/pdf/types";

const PAYMENT_TOTAL = /(?<![\p{L}\p{N}])Всего\s+к\s*оплате:/giu;

function invoiceFacts(invoice: ParsedVatInvoice) {
  return [
    invoice.documentType,
    invoice.documentNumber,
    invoice.documentDate,
    invoice.supplier,
    invoice.recipient,
    invoice.baseAmount,
    invoice.vatAmount,
    invoice.totalAmount,
  ];
}

/** Keep parsed rows backed by the invoice body when trailing OCR looks like more rows. */
export function boundPreliminaryFooterRows(original: ParsedVatInvoice): ParsedVatInvoice {
  const { rawText, lineItems, incompleteLineItems } = original;
  if (
    original.documentType !== "Предварительный счет" ||
    !lineItems.length ||
    !incompleteLineItems?.length
  ) {
    return original;
  }

  const totals = [...rawText.matchAll(PAYMENT_TOTAL)];
  if (totals.length !== 1) return original;
  const [footer] = totals;
  const end = rawText.indexOf("\n", footer.index + footer[0].length);
  if (end < 0) return original;

  const prefix = rawText.slice(0, end);
  let bounded: ParsedVatInvoice;
  try {
    bounded = detectAndParseDocument(prefix).parsed;
  } catch {
    return original;
  }
  const retained = bounded.incompleteLineItems ?? [];
  if (
    retained.length >= incompleteLineItems.length ||
    !isDeepStrictEqual(invoiceFacts(original), invoiceFacts(bounded)) ||
    !isDeepStrictEqual(lineItems, bounded.lineItems) ||
    !isDeepStrictEqual(retained, incompleteLineItems.slice(0, retained.length))
  ) {
    return original;
  }

  const normalized = normalizeSpaces(rawText);
  const footerStart = normalizeSpaces(rawText.slice(0, footer.index)).length;
  const prefixEnd = normalizeSpaces(prefix).length;
  const provenTail = incompleteLineItems.slice(retained.length).every((row) => {
    const witness = normalizeSpaces(row.rawRowText);
    if (!witness) return false;
    const start = normalized.indexOf(witness);
    const end = start + witness.length;
    return (
      start >= footerStart &&
      end > prefixEnd &&
      normalized[start - 1] === " " &&
      (end === normalized.length || normalized[end] === " ") &&
      normalized.lastIndexOf(witness) === start
    );
  });
  return provenTail
    ? { ...original, incompleteLineItems: retained.length ? retained : undefined }
    : original;
}
