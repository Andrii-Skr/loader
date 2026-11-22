import { describe, expect, it } from "vitest";
import {
  type Candidate,
  type Expected,
  compare,
  expectationsSchema,
  summarizeCohorts,
} from "../../../scripts/ocr-verify-corpus";
import type { ParsedLineItem } from "./types";

const source: Expected = {
  fileName: "synthetic.pdf",
  addedInCohort: "original17",
  pages: [1],
  documentNumber: "42",
  documentDate: "01.04.2026",
  totalAmount: "60",
  lineCount: 1,
  lineItems: [{ lineNo: 1, quantity: "10", unitPrice: "5", lineTotalAmount: "60" }],
  coverage: "partial",
  verification: "source-image",
};
const line: ParsedLineItem = {
  lineNo: 1,
  description: "Synthetic printed item",
  quantity: "10.000",
  unitPrice: "5.00",
  lineBaseAmount: "50.00",
  lineVatAmount: "10.00",
  lineTotalAmount: "60.00",
  sourceRowCode: null,
  serviceCode: null,
  itemTypeCode: null,
  unitName: "шт",
  unitCode: null,
  vatRate: "20",
  benefitCode: null,
  exciseAmount: null,
  countryCode: null,
  countryName: null,
  customsDeclarationNumber: null,
  rawRowText: "Synthetic printed item 10 5.00 60.00",
};
const candidate = (): Candidate => ({
  pages: [1],
  metadataAvailable: true,
  qualityWarnings: [],
  parsed: {
    documentType: "Synthetic invoice",
    documentNumber: "42",
    documentDate: "01.04.2026",
    supplier: { name: "Supplier", taxId: null, kpp: null },
    recipient: { name: "Recipient", taxId: null, kpp: null },
    baseAmount: "50.00",
    vatAmount: "10.00",
    totalAmount: "60.00",
    lineItems: [{ ...line }],
    rawText: "Synthetic source",
    reviewRequired: false,
  },
});

describe("independent OCR corpus verification", () => {
  it("compares printed numeric values without requiring identical formatting", () => {
    expect(compare(source, candidate())).toEqual([]);
  });

  it("counts retained partial rows but reports unknown cells as mismatches", () => {
    const actual = candidate();
    if (!actual.parsed) throw new Error("Missing test candidate");
    actual.parsed.lineItems = [];
    actual.parsed.incompleteLineItems = [{ ...line, unitPrice: null }];
    actual.parsed.reviewRequired = true;
    expect(compare(source, actual)).toEqual([
      { field: "lineItems.1.unitPrice", expected: "5", actual: null },
    ]);
  });

  it("does not turn an unknown numeric cell into a matching printed zero", () => {
    const zeroSource = {
      ...source,
      totalAmount: "0",
      lineItems: [{ lineNo: 1, quantity: "10", unitPrice: "0", lineTotalAmount: "0" }],
    };
    const actual = candidate();
    if (!actual.parsed) throw new Error("Missing test candidate");
    actual.parsed.totalAmount = "0.00";
    actual.parsed.baseAmount = "0.00";
    actual.parsed.vatAmount = "0.00";
    actual.parsed.lineItems = [];
    actual.parsed.incompleteLineItems = [
      {
        ...line,
        unitPrice: null,
        lineBaseAmount: "0.00",
        lineVatAmount: "0.00",
        lineTotalAmount: "0.00",
      },
    ];
    actual.parsed.reviewRequired = true;
    expect(compare(zeroSource, actual)).toEqual([
      { field: "lineItems.1.unitPrice", expected: "0", actual: null },
    ]);
  });

  it("keeps a corrupt singleton ordinal visible while still checking its numeric cells", () => {
    const actual = candidate();
    if (!actual.parsed) throw new Error("Missing test candidate");
    actual.parsed.lineItems[0].lineNo = 177;
    actual.parsed.lineItems[0].quantity = "9";
    expect(compare(source, actual)).toEqual([
      { field: "lineItems.1.lineNo", expected: 1, actual: 177 },
      { field: "lineItems.1.quantity", expected: "10", actual: "9" },
    ]);
  });

  it("does not accept the right invoice number with an unrelated attachment", () => {
    const actual = candidate();
    actual.pages = [1, 5];
    expect(compare(source, actual)).toEqual([{ field: "pages", expected: [1], actual: [1, 5] }]);
  });

  it.each(["identityDisagreement", "unresolvedRowLabel"])(
    "detects lost review propagation for %s even when all source fields match",
    (warning) => {
      const actual = candidate();
      actual.qualityWarnings = [warning];
      expect(compare(source, actual)).toEqual([
        { field: "pipeline.reviewRequired", expected: true, actual: false },
      ]);
      actual.reviewForced = true;
      expect(compare(source, actual)).toEqual([]);
    },
  );

  it("permits resolved attachment warnings without inventing review propagation", () => {
    const actual = candidate();
    actual.qualityWarnings = ["uncertainAttachment"];
    expect(compare(source, actual)).toEqual([]);
  });

  it("does not require unannotated fields to match or call partial coverage complete", () => {
    const actual = candidate();
    if (!actual.parsed) throw new Error("Missing test candidate");
    actual.parsed.recipient.name = "Unverified OCR name";
    expect(source.coverage).toBe("partial");
    expect(compare(source, actual)).toEqual([]);
  });

  it("scores partial source annotations without inventing an untranscribed total", () => {
    const fixture = expectationsSchema.parse({
      version: 1,
      notes: [],
      documents: [{ ...source, totalAmount: undefined }],
    });
    const expected = fixture.documents[0];
    const actual = candidate();
    if (!actual.parsed) throw new Error("Missing test candidate");
    actual.parsed.totalAmount = "999.00";
    expect(expected.totalAmount).toBeUndefined();
    expect(compare(expected, actual)).toEqual([]);
    actual.parsed.lineItems[0].quantity = "9";
    expect(compare(expected, actual)).toEqual([
      { field: "lineItems.1.quantity", expected: "10", actual: "9" },
    ]);
  });

  it("requires a transcribed total when source annotations claim complete coverage", () => {
    const fixture = expectationsSchema.safeParse({
      version: 1,
      notes: [],
      documents: [{ ...source, coverage: "complete", totalAmount: undefined }],
    });
    expect(fixture.success).toBe(false);
    if (fixture.success) throw new Error("Unexpected complete annotation");
    expect(fixture.error.issues).toEqual([
      expect.objectContaining({ path: ["documents", 0, "totalAmount"] }),
    ]);
  });

  it("keeps historical denominators separate from newly added failures", () => {
    const scored = {
      parsed: true,
      metadataAvailable: true,
      testedCriticalFieldsMatch: true,
      testedCriticalFieldFalseAccept: false,
    };
    const result = summarizeCohorts([
      { ...scored, addedInCohort: "original17" },
      { ...scored, addedInCohort: "expanded18" },
      {
        ...scored,
        addedInCohort: "expanded19",
        testedCriticalFieldsMatch: false,
        testedCriticalFieldFalseAccept: true,
      },
    ]);
    expect(result.original17).toMatchObject({
      expectedDocuments: 1,
      testedCriticalFieldsMatch: 1,
      testedCriticalFieldFalseAccept: 0,
    });
    expect(result.expanded18).toMatchObject({
      expectedDocuments: 2,
      testedCriticalFieldsMatch: 2,
      testedCriticalFieldFalseAccept: 0,
    });
    expect(result.expanded19).toMatchObject({
      expectedDocuments: 3,
      testedCriticalFieldsMatch: 2,
      testedCriticalFieldFalseAccept: 1,
    });
  });

  it("assigns legacy annotations to the original cohort without changing their truth", () => {
    const { addedInCohort: _cohort, ...legacy } = source;
    const fixture = expectationsSchema.parse({ version: 1, notes: [], documents: [legacy] });
    expect(fixture.documents[0]).toEqual(source);
  });
});
