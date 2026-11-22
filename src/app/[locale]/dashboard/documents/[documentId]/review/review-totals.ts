import Decimal from "decimal.js";

import { type DocumentReviewValues, usesDocumentLevelVat } from "@/lib/documents/review-schema";

const ExactDecimal = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
const fields = ["baseAmount", "vatAmount", "totalAmount"] as const;
export type ReviewTotalsPreview = Record<
  (typeof fields)[number],
  { current: string; proposed: string; difference: string }
>;

export class IncompleteReviewTotalsError extends Error {
  constructor() {
    super("Invoice rows contain unrecognized fields");
    this.name = "IncompleteReviewTotalsError";
  }
}

/** Preview a deliberate replacement of document totals without changing recognized rows. */
export function previewReviewTotals(values: DocumentReviewValues): ReviewTotalsPreview {
  if (
    values.lineItems.length === 0 ||
    values.lineItems.some((row) =>
      [
        row.quantity,
        row.unitPrice,
        row.lineBaseAmount,
        row.lineVatAmount,
        row.lineTotalAmount,
      ].some((value) => value.trim() === ""),
    )
  )
    throw new IncompleteReviewTotalsError();
  const decimal = (value: string) => new ExactDecimal(value.replace(/\s/gu, "").replace(",", "."));
  const base = values.lineItems.reduce(
    (sum, row) => sum.plus(decimal(row.lineBaseAmount)),
    new ExactDecimal(0),
  );
  const documentLevelVat = usesDocumentLevelVat(values);
  const vat = documentLevelVat
    ? decimal(values.vatAmount)
    : values.lineItems.reduce(
        (sum, row) => sum.plus(decimal(row.lineVatAmount)),
        new ExactDecimal(0),
      );
  const total = documentLevelVat
    ? base.plus(vat)
    : values.lineItems.reduce(
        (sum, row) => sum.plus(decimal(row.lineTotalAmount)),
        new ExactDecimal(0),
      );
  const proposed = { baseAmount: base, vatAmount: vat, totalAmount: total };
  const result = {} as ReviewTotalsPreview;
  for (const field of fields) {
    const current = decimal(values[field]);
    const value = proposed[field];
    if (!current.isFinite() || !value.isFinite()) throw new Error("Invalid document totals");
    result[field] = {
      current: current.toFixed(2),
      proposed: value.toFixed(2),
      difference: value.minus(current).toFixed(2),
    };
  }
  return result;
}
