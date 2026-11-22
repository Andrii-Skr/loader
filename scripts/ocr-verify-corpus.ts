import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Decimal from "decimal.js";
import { z } from "zod";

import type { PdfPageDetails } from "../src/lib/pdf/extract-pdf-text";
import { detectAndParseDocument } from "../src/lib/pdf/registry";
import { groupInvoicePages } from "../src/lib/pdf/split-invoices";
import type { ParsedVatInvoice } from "../src/lib/pdf/types";

// The fixture contains independent source-image transcription, never generated OCR expectations.
const decimal = z.string().regex(/^\d+(?:\.\d+)?$/u);
const rowSchema = z.object({
  lineNo: z.number().int().positive(),
  description: z.string().optional(),
  unitName: z.string().nullable().optional(),
  sourceRowCode: z.string().nullable().optional(),
  quantity: decimal.optional(),
  unitPrice: decimal.optional(),
  lineBaseAmount: decimal.optional(),
  lineVatAmount: decimal.optional(),
  lineTotalAmount: decimal.optional(),
});
export const expectationsSchema = z.object({
  version: z.literal(1),
  notes: z.array(z.string()),
  documents: z.array(
    z
      .object({
        fileName: z.string(),
        addedInCohort: z.enum(["original17", "expanded18", "expanded19"]).default("original17"),
        pages: z.array(z.number().int().positive()).min(1),
        documentNumber: z.string(),
        documentDate: z.string().regex(/^\d{2}\.\d{2}\.\d{4}$/u),
        totalAmount: decimal.optional(),
        baseAmount: decimal.optional(),
        vatAmount: decimal.optional(),
        footerVatRate: decimal.optional(),
        supplierName: z.string().optional(),
        supplierTaxId: z.string().nullable().optional(),
        supplierKpp: z.string().nullable().optional(),
        recipientName: z.string().optional(),
        recipientTaxId: z.string().nullable().optional(),
        recipientKpp: z.string().nullable().optional(),
        lineCount: z.number().int().nonnegative(),
        lineItems: z.array(rowSchema),
        coverage: z.enum(["complete", "partial"]),
        verification: z.literal("source-image"),
        notes: z.array(z.string()).optional(),
        rendering: z
          .array(
            z.object({
              page: z.number().int().positive(),
              width: z.number().int().positive(),
              height: z.number().int().positive(),
              dpi: z.number().positive(),
              source: z.enum(["native", "render"]),
            }),
          )
          .optional(),
      })
      .superRefine((document, context) => {
        if (document.coverage === "complete" && document.totalAmount === undefined)
          context.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["totalAmount"],
            message: "Complete source annotations require the printed total",
          });
      }),
  ),
});
export type Expected = z.infer<typeof expectationsSchema>["documents"][number];
type Mismatch = { field: string; expected: unknown; actual: unknown };
export type Candidate = {
  pages: number[];
  parsed?: ParsedVatInvoice;
  error?: string;
  reviewForced?: boolean;
  metadataAvailable?: boolean;
  qualityWarnings?: string[];
  rendering?: Array<{
    page: number;
    width: number;
    height: number;
    dpi: number;
    source: "native" | "render";
  }>;
};
const pageDetailsSchema = z.array(
  z.object({
    text: z.string(),
    qualityWarnings: z
      .array(z.enum(["identityDisagreement", "uncertainAttachment", "unresolvedRowLabel"]))
      .optional(),
    rendering: z
      .object({
        width: z.number().int().positive(),
        height: z.number().int().positive(),
        dpi: z.number().positive(),
        source: z.enum(["native", "render"]),
      })
      .optional(),
  }),
);

const textKey = (value: string) =>
  value
    .normalize("NFKC")
    .toLocaleLowerCase("ru")
    .replace(/ё/gu, "е")
    .replace(/[^\p{L}\p{N}]/gu, "");
const sameNumber = (expected: string, actual: unknown) => {
  try {
    return typeof actual === "string" && new Decimal(expected).eq(actual);
  } catch {
    return false;
  }
};

export const compare = (expected: Expected, candidate: Candidate): Mismatch[] => {
  const differences: Mismatch[] = [];
  const check = (field: string, wanted: unknown, actual: unknown, equal = wanted === actual) => {
    if (!equal) differences.push({ field, expected: wanted, actual: actual ?? null });
  };
  check(
    "pages",
    expected.pages,
    candidate.pages,
    expected.pages.join(",") === candidate.pages.join(","),
  );
  for (const expectedImage of expected.rendering ?? []) {
    const actualImage = candidate.rendering?.find(
      (rendering) => rendering.page === expectedImage.page,
    );
    for (const field of ["width", "height", "source"] as const)
      check(`rendering.${expectedImage.page}.${field}`, expectedImage[field], actualImage?.[field]);
    check(
      `rendering.${expectedImage.page}.dpi`,
      expectedImage.dpi,
      actualImage?.dpi,
      actualImage !== undefined && Math.abs(actualImage.dpi - expectedImage.dpi) <= 0.5,
    );
  }
  const parsed = candidate.parsed;
  if (!parsed) {
    check("parse", "parsed document", candidate.error ?? "missing document");
    return differences;
  }
  check("documentNumber", expected.documentNumber, parsed.documentNumber);
  check("documentDate", expected.documentDate, parsed.documentDate);
  const retainedRows = [...parsed.lineItems, ...(parsed.incompleteLineItems ?? [])];
  check("lineCount", expected.lineCount, retainedRows.length);
  if (
    candidate.qualityWarnings?.some(
      (warning) => warning === "identityDisagreement" || warning === "unresolvedRowLabel",
    )
  )
    check(
      "pipeline.reviewRequired",
      true,
      Boolean(
        parsed.reviewRequired || parsed.incompleteLineItems?.length || candidate.reviewForced,
      ),
    );
  for (const field of ["baseAmount", "vatAmount", "totalAmount"] as const) {
    const wanted = expected[field];
    if (wanted !== undefined)
      check(field, wanted, parsed[field], sameNumber(wanted, parsed[field]));
  }
  if (expected.footerVatRate !== undefined) {
    const rates = new Set(
      [...parsed.rawText.matchAll(/(?<!\p{L})НДС\s*:?\s*\(?\s*(\d+(?:[,.]\d+)?)\s*%/giu)].map(
        (match) => match[1].replace(",", "."),
      ),
    );
    const actual = rates.size === 1 ? [...rates][0] : null;
    check(
      "footerVatRate",
      expected.footerVatRate,
      actual,
      sameNumber(expected.footerVatRate, actual),
    );
  }
  for (const [field, actual] of [
    ["supplierTaxId", parsed.supplier.taxId],
    ["supplierKpp", parsed.supplier.kpp],
    ["recipientTaxId", parsed.recipient.taxId],
    ["recipientKpp", parsed.recipient.kpp],
  ] as const) {
    if (expected[field] !== undefined) check(field, expected[field], actual);
  }
  for (const [field, actual] of [
    ["supplierName", parsed.supplier.name],
    ["recipientName", parsed.recipient.name],
  ] as const) {
    const wanted = expected[field];
    if (wanted !== undefined) check(field, wanted, actual, textKey(wanted) === textKey(actual));
  }
  for (const row of expected.lineItems) {
    let actual = retainedRows.find((item) => item.lineNo === row.lineNo);
    // A single physical row is unambiguous even when OCR corrupts its ordinal.
    // Keep that ordinal mismatch visible while still evaluating the actual cells.
    if (!actual && expected.lineCount === 1 && retainedRows.length === 1) {
      actual = retainedRows[0];
      check(`lineItems.${row.lineNo}.lineNo`, row.lineNo, actual.lineNo);
    }
    if (!actual) {
      check(`lineItems.${row.lineNo}`, "source row", null);
      continue;
    }
    for (const field of [
      "quantity",
      "unitPrice",
      "lineBaseAmount",
      "lineVatAmount",
      "lineTotalAmount",
    ] as const) {
      const wanted = row[field];
      if (wanted !== undefined)
        check(
          `lineItems.${row.lineNo}.${field}`,
          wanted,
          actual[field],
          sameNumber(wanted, actual[field]),
        );
    }
    if (row.sourceRowCode !== undefined) {
      const actualCode = "sourceRowCode" in actual ? actual.sourceRowCode : null;
      check(`lineItems.${row.lineNo}.sourceRowCode`, row.sourceRowCode, actualCode);
    }
    if (row.unitName !== undefined) {
      const wanted = row.unitName;
      const unit = actual.unitName;
      const equal =
        wanted !== null && unit !== null ? textKey(wanted) === textKey(unit) : wanted === unit;
      check(`lineItems.${row.lineNo}.unitName`, wanted, unit, equal);
    }
    if (row.description !== undefined)
      check(
        `lineItems.${row.lineNo}.description`,
        row.description,
        actual.description,
        textKey(row.description) === textKey(actual.description),
      );
  }
  return differences;
};

type CohortDocument = {
  addedInCohort: Expected["addedInCohort"];
  parsed: boolean;
  testedCriticalFieldsMatch: boolean;
  testedCriticalFieldFalseAccept: boolean;
  metadataAvailable: boolean;
};
export const summarizeCohorts = (documents: readonly CohortDocument[]) =>
  Object.fromEntries(
    (["original17", "expanded18", "expanded19"] as const).map((cohort, index, cohorts) => {
      const included = documents.filter(
        (document) => cohorts.indexOf(document.addedInCohort) <= index,
      );
      return [
        cohort,
        {
          expectedDocuments: included.length,
          parsedDocuments: included.filter((document) => document.parsed).length,
          testedCriticalFieldsMatch: included.filter(
            (document) => document.testedCriticalFieldsMatch,
          ).length,
          testedCriticalFieldFalseAccept: included.filter(
            (document) => document.testedCriticalFieldFalseAccept,
          ).length,
          documentsWithMetadata: included.filter((document) => document.metadataAvailable).length,
        },
      ] as const;
    }),
  );

async function main() {
  const cacheDirectory = process.argv[2];
  const reportPath = process.argv.slice(3).find((argument) => !argument.startsWith("--"));
  const selectedFile = process.argv.find((argument) => argument.startsWith("--file="))?.slice(7);
  if (!cacheDirectory)
    throw new Error(
      "Usage: node --import tsx scripts/ocr-verify-corpus.ts <benchmark-text-directory> [report.json] [--file=<exact-file-name>]",
    );
  const fixturePath = new URL("../src/lib/pdf/fixtures/scan-expectations.json", import.meta.url);
  const fixture = expectationsSchema.parse(JSON.parse(await readFile(fixturePath, "utf8")));
  if (selectedFile)
    fixture.documents = fixture.documents.filter((document) => document.fileName === selectedFile);
  if (!fixture.documents.length)
    throw new Error("No source expectations match the requested subset");
  const sourceFiles = new Map<string, Candidate[] | Error>();
  for (const fileName of new Set(fixture.documents.map((document) => document.fileName))) {
    try {
      const pages = (await readFile(path.join(cacheDirectory, `${fileName}.txt`), "utf8")).split(
        "\n\f\n",
      );
      let details: PdfPageDetails[] | undefined;
      try {
        details = pageDetailsSchema.parse(
          JSON.parse(await readFile(path.join(cacheDirectory, `${fileName}.pages.json`), "utf8")),
        );
        if (
          details.length !== pages.length ||
          details.some((page, index) => page.text !== pages[index])
        )
          throw new Error("Cached page metadata does not match its text artifact");
      } catch (error) {
        // Legacy benchmark caches contain only text. Invalid metadata must never be ignored.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      sourceFiles.set(
        fileName,
        groupInvoicePages(pages, details).map((group): Candidate => {
          const quality = {
            reviewForced: Boolean(group.reviewRequired),
            metadataAvailable: details !== undefined,
            rendering: group.pageNumbers.flatMap((page) => {
              const rendering = details?.[page - 1]?.rendering;
              return rendering ? [{ page, ...rendering }] : [];
            }),
            qualityWarnings: [
              ...new Set(
                group.pageNumbers.flatMap((page) => details?.[page - 1]?.qualityWarnings ?? []),
              ),
            ],
          };
          try {
            return {
              pages: group.pageNumbers,
              parsed: detectAndParseDocument(group.text).parsed,
              ...quality,
            };
          } catch (error) {
            return {
              pages: group.pageNumbers,
              error: error instanceof Error ? error.message : String(error),
              ...quality,
            };
          }
        }),
      );
    } catch (error) {
      sourceFiles.set(fileName, error instanceof Error ? error : new Error(String(error)));
    }
  }
  const documents = fixture.documents.map((expected) => {
    const source = sourceFiles.get(expected.fileName);
    const candidates = Array.isArray(source) ? source : [];
    // Prefer an exact group. A number match still exposes wrong attachment grouping explicitly.
    const candidate = candidates.find(
      (item) => item.pages.join(",") === expected.pages.join(","),
    ) ??
      candidates.find((item) => item.parsed?.documentNumber === expected.documentNumber) ??
      candidates.find((item) => item.pages.some((page) => expected.pages.includes(page))) ?? {
        pages: [],
        error: source instanceof Error ? source.message : "Missing document",
      };
    const mismatches = compare(expected, candidate);
    const reviewRequired = candidate.parsed
      ? candidate.parsed.reviewRequired ||
        Boolean(candidate.parsed.incompleteLineItems?.length) ||
        Boolean(candidate.reviewForced)
      : null;
    return {
      fileName: expected.fileName,
      pages: expected.pages,
      documentNumber: expected.documentNumber,
      addedInCohort: expected.addedInCohort,
      coverage: expected.coverage,
      parsed: Boolean(candidate.parsed),
      completeRows: candidate.parsed?.lineItems.length ?? 0,
      incompleteRows: candidate.parsed?.incompleteLineItems?.length ?? 0,
      parserReviewRequired: candidate.parsed?.reviewRequired ?? null,
      reviewRequired,
      reviewForcedByPipeline: Boolean(candidate.reviewForced),
      metadataAvailable: Boolean(candidate.metadataAvailable),
      qualityWarnings: candidate.qualityWarnings ?? [],
      rendering: candidate.rendering ?? [],
      testedCriticalFieldsMatch: mismatches.length === 0,
      testedCriticalFieldFalseAccept: Boolean(
        candidate.parsed && !reviewRequired && mismatches.length,
      ),
      mismatches,
    };
  });
  const report = {
    selectedFile: selectedFile ?? null,
    scope:
      "Only independently transcribed fields are scored; unannotated fields and documents remain unknown. Legacy text-only caches cannot reproduce extraction disagreement warnings; their acceptance counts describe the text-only path.",
    summary: {
      acceptanceMode: documents.every((item) => item.metadataAvailable)
        ? "metadata-aware-pipeline"
        : "contains-legacy-text-only-results",
      expectedDocuments: documents.length,
      parsedDocuments: documents.filter((item) => item.parsed).length,
      testedCriticalFieldsMatch: documents.filter((item) => item.testedCriticalFieldsMatch).length,
      testedCriticalFieldFalseAccept: documents.filter(
        (item) => item.testedCriticalFieldFalseAccept,
      ).length,
      partialAnnotations: documents.filter((item) => item.coverage === "partial").length,
      documentsWithMetadata: documents.filter((item) => item.metadataAvailable).length,
      documentsWithQualityWarnings: documents.filter((item) => item.qualityWarnings.length > 0)
        .length,
      documentsForcedToReview: documents.filter((item) => item.reviewForcedByPipeline).length,
      documentsWithIncompleteRows: documents.filter((item) => item.incompleteRows > 0).length,
    },
    cohorts: summarizeCohorts(documents),
    documents,
  };
  if (reportPath) await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  if (documents.some((item) => !item.testedCriticalFieldsMatch)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main();
