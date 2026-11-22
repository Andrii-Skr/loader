import assert from "node:assert/strict";
import { test } from "node:test";

import type { ParsedVatInvoice } from "@/lib/pdf/types";
import { describeReview, summarizeGroupReviews } from "./review-diagnostics";

const party = { name: "Example", taxId: null, kpp: null };
const parsed: ParsedVatInvoice = {
  documentType: "Example",
  documentNumber: "123",
  documentDate: "01.01.2026",
  supplier: party,
  recipient: party,
  baseAmount: "10.00",
  vatAmount: "2.00",
  totalAmount: "12.00",
  rawText: "raw content must stay out of the report",
  reviewRequired: true,
  lineItems: [
    {
      lineNo: 1,
      description: "Example item",
      sourceRowCode: null,
      serviceCode: null,
      itemTypeCode: null,
      unitName: null,
      unitCode: null,
      quantity: "1",
      unitPrice: "10.00",
      vatRate: "20",
      benefitCode: null,
      lineBaseAmount: "10.00",
      lineVatAmount: "2.00",
      exciseAmount: null,
      lineTotalAmount: "12.00",
      countryCode: null,
      countryName: null,
      customsDeclarationNumber: null,
      rawRowText: "Example row",
    },
  ],
};
const base = {
  eligible: false,
  attachmentReview: false,
  warningMetadata: [],
  parsed,
  contour: "RU" as const,
  parserVersion: "invoice-ru-pdf-v1",
  recoveredRow: false,
};

test("keeps missing legacy warning data unknown and does not copy arbitrary warnings", () => {
  const diagnostic = describeReview({
    ...base,
    eligible: true,
    warningMetadata: [[], undefined, ["low_confidence_text", "unexpected raw content"]],
  });
  assert.deepEqual(diagnostic, {
    eligible: true,
    reasons: [],
    ocrWarnings: {
      knownPages: 2,
      unknownPages: 1,
      codes: ["low_confidence_text", "other"],
    },
  });
  assert.equal(JSON.stringify(diagnostic).includes("raw content"), false);
});

test("distinguishes parse, date and attachment evidence from OCR warnings", () => {
  const diagnostic = describeReview({
    eligible: false,
    invalidDate: true,
    attachmentReview: true,
    warningMetadata: [["orientation_uncertain", "orientation_uncertain"]],
  });
  assert.deepEqual(diagnostic.reasons, ["parse", "header", "warnings", "attachments"]);
  assert.deepEqual(diagnostic.ocrWarnings.codes, ["orientation_uncertain"]);
});

test("uses row and total integrity on their respective inputs", () => {
  assert.deepEqual(
    describeReview({ ...base, parsed: { ...parsed, lineItems: [], totalAmount: "99" } }).reasons,
    ["rows"],
  );
  assert.deepEqual(describeReview({ ...base, parsed: { ...parsed, totalAmount: "99" } }).reasons, [
    "totals",
  ]);
  assert.deepEqual(describeReview({ ...base, recoveredRow: true }).reasons, ["rows"]);
  assert.deepEqual(
    describeReview({ ...base, parsed: { ...parsed, supplier: { ...party, taxId: "123" } } })
      .reasons,
    ["header"],
  );
});

test("reuses regular Ukrainian footer VAT behavior and retains unattributed review", () => {
  const item = { ...parsed.lineItems[0], lineVatAmount: "0.00", lineTotalAmount: null };
  const diagnostic = describeReview({
    ...base,
    parsed: { ...parsed, lineItems: [item] },
    contour: "UA",
    parserVersion: "invoice-ua-pdf-v2",
    warningMetadata: [["low_confidence_text"]],
  });
  assert.deepEqual(diagnostic.reasons, ["warnings", "unclassified"]);
  const summary = summarizeGroupReviews([{ id: "01", pages: [1], ...diagnostic }], ["02"]);
  assert.equal(summary.counts.eligibleGroups, 0);
  assert.equal(summary.counts.reviewGroups, 1);
  assert.equal(summary.counts.byReason.warnings, 1);
  assert.equal(summary.counts.byReason.unclassified, 1);
  assert.equal(summary.counts.groupsWithOcrWarnings, 1);
  assert.equal(summary.counts.unavailableSources, 1);
});
