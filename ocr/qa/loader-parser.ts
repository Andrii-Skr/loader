import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { InvalidDocumentDateError } from "@/lib/documents/date";
import { detectAndParseDocument } from "@/lib/pdf/registry";
import { arrangeScanWords } from "@/lib/pdf/scan-text";
import { groupInvoicePages } from "@/lib/pdf/split-invoices";
import { type Candidate, compare, expectationsSchema } from "../../scripts/ocr-verify-corpus";

import { validateHoldoutCoverage } from "./holdout-coverage";
import { proveNativeReview } from "./native-review";
import { type RegroupedPacket, preserves, regroupPacket, tryParse } from "./packet-layout";
import { layoutPage } from "./page-layout";
import { repairSinglePaymentRow } from "./payment-table";
import { boundPreliminaryFooterRows } from "./preliminary-footer";
import { preliminaryGrossReread, provePreliminaryReview } from "./preliminary-review";
import { describeReview, summarizeGroupReviews } from "./review-diagnostics";
const root = fileURLToPath(new URL("../../", import.meta.url));
const privateRoot = await realpath(path.join(root, "tmp/ocr-qa"));
const engines = ["rust", "tesseract"] as const;
type Engine = (typeof engines)[number];
type SourceFile = { id: string; path: string; pages: number };
type Manifest = { cohort: "historical" | "holdout"; files: SourceFile[] };
type EnginePage = {
  page?: {
    lines: { text: string; quad: [number, number][]; confidence?: number }[];
    text?: string;
    warnings?: unknown;
  };
};
type Record = { id: string; pageNumber: number; engines: RecordByEngine };
type RecordByEngine = { [EngineName in Engine]: EnginePage };

const readJson = async (file: string) => JSON.parse(await readFile(file, "utf8"));
const resolvePrivatePath = async (file: string) => {
  const absolute = await realpath(file);
  const relative = path.relative(privateRoot, absolute);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw new Error("QA input and reports must stay under tmp/ocr-qa");
  return absolute;
};
const args = parseArgs({
  allowPositionals: true,
  options: {
    manifest: { type: "string" },
    expectations: { type: "string" },
    "baseline-layout": { type: "boolean" },
    "review-policy": { type: "string", default: "legacy" },
  },
});
if (args.positionals.length !== 1)
  throw new Error(
    "Usage: node --import tsx ocr/qa/loader-parser.ts <results.private.json> [--manifest path] [--expectations path] [--baseline-layout] [--review-policy legacy|evidence]",
  );
const reviewPolicy = args.values["review-policy"];
if (reviewPolicy !== "legacy" && reviewPolicy !== "evidence") {
  throw new Error("Review policy must be legacy or evidence");
}
const resultsPath = await resolvePrivatePath(args.positionals[0]);

const manifestPath = await resolvePrivatePath(
  args.values.manifest ?? path.join(privateRoot, "manifest.json"),
);
const manifest: Manifest = await readJson(manifestPath);
const results: { pages: Record[] } = await readJson(resultsPath);
if (manifest.cohort === "holdout" && !args.values.expectations)
  throw new Error("Holdout parser scoring requires independent --expectations");
const fixture = expectationsSchema.parse(
  await readJson(
    args.values.expectations
      ? await resolvePrivatePath(args.values.expectations)
      : path.join(root, "src/lib/pdf/fixtures/scan-expectations.json"),
  ),
);
if (manifest.cohort === "holdout") {
  validateHoldoutCoverage(manifest.files, results.pages, fixture.documents);
}
const filesWithResults = new Set(results.pages.map((entry) => entry.id));
const sourceFiles = manifest.files.filter((item) => filesWithResults.has(item.id));
const fileNames = new Map(
  sourceFiles.map((item) => [path.basename(item.path).normalize("NFC"), item.id]),
);
if (fileNames.size !== sourceFiles.length)
  throw new Error("Loader parser labels require unique PDF basenames");

const ratio = (numerator: number, denominator: number) =>
  denominator ? numerator / denominator : null;
const parserEligible = (candidate: Candidate) =>
  Boolean(
    candidate.parsed &&
      !candidate.parsed.reviewRequired &&
      !candidate.parsed.incompleteLineItems?.length &&
      !candidate.reviewForced,
  );

const reviews = new Map<Engine, ReturnType<typeof summarizeGroupReviews>>();
const report = Object.fromEntries(
  engines.map((engine) => {
    const candidatesByFile = new Map<string, Candidate[]>();
    const groupReviews: Parameters<typeof summarizeGroupReviews>[0] = [];
    const unavailableSources: string[] = [];
    for (const source of sourceFiles) {
      const records = results.pages
        .filter((item) => item.id === source.id)
        .sort((left, right) => left.pageNumber - right.pageNumber);
      if (
        records.length !== source.pages ||
        records.some(
          (record, index) => record.pageNumber !== index + 1 || !record.engines[engine].page,
        )
      ) {
        unavailableSources.push(source.id);
        continue;
      }
      const texts = records.map((record) =>
        arrangeScanWords(
          (record.engines[engine].page?.lines ?? []).map((line) => {
            const xs = line.quad.map(([x]) => x);
            const ys = line.quad.map(([, y]) => y);
            const y = Math.min(...ys);
            return {
              text: line.text,
              x: Math.min(...xs),
              y,
              height: Math.max(1, Math.max(...ys) - y),
            };
          }),
        ),
      );
      const layouts =
        engine === "rust" && !args.values["baseline-layout"]
          ? records.map((record) => layoutPage(record.engines.rust.page?.lines ?? []))
          : null;
      const grouped = groupInvoicePages(texts);
      const regrouped = layouts
        ? regroupPacket(
            texts.map((baseline, index) => ({ baseline, layout: layouts[index] })),
            grouped,
          )
        : null;
      candidatesByFile.set(
        source.id,
        (regrouped ?? grouped).map((group: RegroupedPacket) => {
          const base = { pages: group.pageNumbers, reviewForced: Boolean(group.reviewRequired) };
          const reviewBase = {
            attachmentReview: base.reviewForced,
            // Tesseract's empty warning array is a placeholder in paired results.
            warningMetadata: group.pageNumbers.map((page) =>
              engine === "rust" ? records[page - 1]?.engines.rust.page?.warnings : undefined,
            ),
          };
          let candidate: Candidate;
          let nativeTableEvidence = false;
          let preliminaryHeaderEvidence = false;
          let reviewContext: Parameters<typeof describeReview>[0];
          try {
            const { contour, parserVersion, parsed: original } = detectAndParseDocument(group.text);
            let parsed = original;
            let recoveredRow = false;
            if (layouts && group.paymentPage) {
              const repaired = repairSinglePaymentRow(
                group.text,
                layouts[group.paymentPage - 1],
                parsed,
              );
              if (repaired) {
                const next = tryParse(repaired);
                if (
                  next &&
                  next.lineItems.length === 1 &&
                  !next.incompleteLineItems?.length &&
                  preserves(parsed, next)
                ) {
                  parsed = { ...next, rawText: parsed.rawText, reviewRequired: true };
                  recoveredRow = true;
                }
              }
            }
            if (layouts) parsed = boundPreliminaryFooterRows(parsed);
            const seller = group.corroboratedSellerId;
            if (seller && !parsed.supplier.taxId)
              parsed = { ...parsed, supplier: { ...parsed.supplier, taxId: seller } };
            if (
              reviewPolicy === "evidence" &&
              layouts &&
              !base.reviewForced &&
              base.pages.length === 1
            ) {
              const [page] = base.pages;
              const warningMetadata = records[page - 1].engines.rust.page?.warnings;
              if (
                Array.isArray(warningMetadata) &&
                warningMetadata.every((value) => typeof value === "string")
              ) {
                const proof = proveNativeReview(parsed, layouts[page - 1], warningMetadata);
                if (proof.parsed) {
                  parsed = proof.parsed;
                  nativeTableEvidence = true;
                }
              }
            }
            const hasGrossReread =
              engine === "rust" &&
              reviewBase.warningMetadata.some(
                (metadata) => Array.isArray(metadata) && metadata.includes(preliminaryGrossReread),
              );
            if (hasGrossReread) {
              const [page] = base.pages;
              const [warnings] = reviewBase.warningMetadata;
              const proven =
                reviewPolicy === "evidence" &&
                layouts &&
                !base.reviewForced &&
                base.pages.length === 1 &&
                Array.isArray(warnings) &&
                warnings.every((value) => typeof value === "string")
                  ? provePreliminaryReview(parsed, layouts[page - 1], warnings)
                  : undefined;
              if (proven) {
                parsed = proven;
                preliminaryHeaderEvidence = true;
              } else {
                parsed = { ...parsed, reviewRequired: true };
              }
            }
            candidate = { ...base, parsed };
            reviewContext = {
              ...reviewBase,
              eligible: parserEligible(candidate),
              parsed,
              contour,
              parserVersion,
              recoveredRow,
            };
          } catch (error) {
            candidate = { ...base, error: error instanceof Error ? error.message : "Parse failed" };
            reviewContext = {
              ...reviewBase,
              eligible: false,
              invalidDate: error instanceof InvalidDocumentDateError,
            };
          }
          groupReviews.push({
            id: source.id,
            pages: base.pages,
            ...describeReview(reviewContext),
            nativeTableEvidence,
            preliminaryHeaderEvidence,
          });
          return candidate;
        }),
      );
    }
    const judged = fixture.documents.flatMap((expected) => {
      const id = fileNames.get(expected.fileName.normalize("NFC"));
      if (!id) return [];
      const candidates = candidatesByFile.get(id) ?? [];
      const candidate = candidates.find(
        (item) => item.pages.join(",") === expected.pages.join(","),
      ) ??
        candidates.find((item) => item.parsed?.documentNumber === expected.documentNumber) ??
        candidates.find((item) => item.pages.some((page) => expected.pages.includes(page))) ?? {
          pages: [],
        };
      const mismatches = compare({ ...expected, rendering: undefined }, candidate);
      return [{ id, pages: expected.pages, coverage: expected.coverage, candidate, mismatches }];
    });
    const exact = judged.filter((item) => !item.mismatches.length);
    const candidates = [...candidatesByFile.values()].flat();
    const eligible = judged.filter((item) => parserEligible(item.candidate));
    const judgmentsByEligibleGroup = new Map<Candidate, typeof judged>();
    for (const item of eligible) {
      const group = judgmentsByEligibleGroup.get(item.candidate) ?? [];
      group.push(item);
      judgmentsByEligibleGroup.set(item.candidate, group);
    }
    const testedGroups = [...judgmentsByEligibleGroup.values()];
    const testedEligibleExact = testedGroups.filter(
      (group) => group.length === 1 && !group[0].mismatches.length,
    );
    reviews.set(engine, summarizeGroupReviews(groupReviews, unavailableSources));
    const complete = judged.filter((item) => item.coverage === "complete");
    const allExact = complete.filter((item) => !item.mismatches.length);
    return [
      engine,
      {
        summary: {
          filesWithCompleteOcr: candidatesByFile.size,
          parsedGroups: candidates.filter((item) => item.parsed).length,
          judgedDocuments: judged.length,
          partialJudgments: judged.length - complete.length,
          allAnnotatedFieldsExact: exact.length,
          annotatedDocumentExactRate: ratio(exact.length, judged.length),
          parserEligibleJudgedDocuments: eligible.length,
          parserEligibleGroups: candidates.filter(parserEligible).length,
          parserEligibleJudgedGroups: testedGroups.length,
          parserEligibleTestedFieldFalseAccepts: testedGroups.length - testedEligibleExact.length,
          parserEligibleTestedFieldPrecision: ratio(
            testedEligibleExact.length,
            testedGroups.length,
          ),
          parserEligibleCoverageOnJudgedDocuments: ratio(eligible.length, judged.length),
          fullyAnnotatedDocumentExactRate: ratio(allExact.length, complete.length),
          productionAutoAcceptPrecision: null,
          productionAutoAcceptCoverage: null,
        },
        judged: judged.map(({ candidate, ...item }) => ({
          ...item,
          parserEligible: parserEligible(candidate),
        })),
      },
    ];
  }),
);
const layoutScope = args.values["baseline-layout"]
  ? "Common geometry ordering and existing grouping/parser."
  : "Existing grouping/parser with local Rust page and table layout recovery.";
const scope = `${layoutScope} Precision counts unique labeled groups on annotated fields. Production extraction checks and persistence are outside this measurement.`;
await writeFile(
  path.join(path.dirname(resultsPath), "loader-parser.private.json"),
  JSON.stringify({ cohort: manifest.cohort, scope, engines: report }, null, 2),
);
const aggregate = JSON.stringify(
  {
    cohort: manifest.cohort,
    scope,
    engines: Object.fromEntries(
      Object.entries(report).map(([engine, result]) => [engine, result.summary]),
    ),
  },
  null,
  2,
);
await writeFile(
  path.join(path.dirname(resultsPath), "loader-parser.summary.json"),
  `${aggregate}\n`,
);
await writeFile(
  path.join(path.dirname(resultsPath), "loader-review.private.json"),
  `${JSON.stringify(
    {
      schemaVersion: 1,
      cohort: manifest.cohort,
      scope: layoutScope,
      reviewPolicy,
      engines: Object.fromEntries(reviews),
    },
    null,
    2,
  )}\n`,
);
console.log(aggregate);
