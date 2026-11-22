import type { DocumentReviewValues } from "@/lib/documents/review-schema";
import { expect, it } from "vitest";
import { IncompleteReviewTotalsError, previewReviewTotals } from "./review-totals";

const document = (): DocumentReviewValues => ({
  documentId: 1,
  expectedUpdatedAt: "2026-11-03T10:00:00.000Z",
  intent: "draft",
  contour: "RU",
  documentTypeId: 2,
  documentType: "",
  documentNumber: "1",
  documentDate: "2026-11-03",
  supplierId: 1,
  recipientId: 2,
  baseAmount: "100",
  vatAmount: "22",
  totalAmount: "122",
  lineItems: [
    {
      id: 1,
      description: "Печать",
      unitName: "шт",
      quantity: "1",
      unitPrice: "50",
      vatRate: "22%",
      lineBaseAmount: "50",
      lineVatAmount: "11",
      lineTotalAmount: "61",
    },
  ],
});

it("exposes the reduction caused by a missing OCR row without modifying the invoice", () => {
  const values = document();
  const original = structuredClone(values);
  expect(previewReviewTotals(values)).toEqual({
    baseAmount: { current: "100.00", proposed: "50.00", difference: "-50.00" },
    vatAmount: { current: "22.00", proposed: "11.00", difference: "-11.00" },
    totalAmount: { current: "122.00", proposed: "61.00", difference: "-61.00" },
  });
  expect(values).toEqual(original);
});

it("preserves document-level VAT for UA invoices with net-only rows", () => {
  const values = document();
  values.contour = "UA";
  values.lineItems[0].lineVatAmount = "0";
  values.lineItems[0].lineTotalAmount = "50";
  expect(previewReviewTotals(values).vatAmount).toEqual({
    current: "22.00",
    proposed: "22.00",
    difference: "0.00",
  });
  expect(previewReviewTotals(values).totalAmount.proposed).toBe("72.00");
});

it("uses exact arithmetic at the maximum accepted money precision", () => {
  const values = document();
  values.baseAmount = "9999999999999,99";
  values.lineItems[0].lineBaseAmount = "9999999999999,98";
  expect(previewReviewTotals(values).baseAmount).toEqual({
    current: "9999999999999.99",
    proposed: "9999999999999.98",
    difference: "-0.01",
  });
});

it("refuses to preview invalid or non-finite values", () => {
  const values = document();
  values.lineItems[0].lineTotalAmount = "Infinity";
  expect(() => previewReviewTotals(values)).toThrow();
  values.lineItems[0].lineBaseAmount = "unrecognized";
  expect(() => previewReviewTotals(values)).toThrow();
});

it.each(["quantity", "unitPrice", "lineBaseAmount", "lineVatAmount", "lineTotalAmount"] as const)(
  "rejects unknown %s instead of treating it as zero",
  (field) => {
    const values = document();
    values.lineItems[0][field] = "";
    expect(() => previewReviewTotals(values)).toThrow(IncompleteReviewTotalsError);
  },
);

it("refuses totals from an empty OCR table", () => {
  const values = document();
  values.lineItems = [];
  expect(() => previewReviewTotals(values)).toThrow(IncompleteReviewTotalsError);
});
