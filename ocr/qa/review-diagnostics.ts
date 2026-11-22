import { needsInvoiceReview } from "@/lib/pdf/integrity";
import type { DetectedDocument } from "@/lib/pdf/registry";
import { isValidRuTaxId } from "@/lib/pdf/tax-id";
import type { ParsedVatInvoice } from "@/lib/pdf/types";

const reasonCodes = [
  "parse",
  "header",
  "rows",
  "totals",
  "warnings",
  "attachments",
  "unclassified",
] as const;
type ReasonCode = (typeof reasonCodes)[number];

const warningCodes = ["orientation_uncertain", "low_confidence_text", "other"] as const;
type WarningCode = (typeof warningCodes)[number];

type ReviewContext = {
  eligible: boolean;
  attachmentReview: boolean;
  warningMetadata: readonly unknown[];
} & (
  | { parsed?: undefined; invalidDate: boolean }
  | {
      parsed: ParsedVatInvoice;
      contour: DetectedDocument["contour"];
      parserVersion: DetectedDocument["parserVersion"];
      recoveredRow: boolean;
    }
);

type GroupReview = {
  id: string;
  pages: number[];
  nativeTableEvidence?: boolean;
  preliminaryHeaderEvidence?: boolean;
} & ReturnType<typeof describeReview>;

export const describeReview = (context: ReviewContext) => {
  let pagesWithWarningsMetadata = 0;
  const foundWarnings = new Set<WarningCode>();
  for (const metadata of context.warningMetadata) {
    if (!Array.isArray(metadata)) continue;
    pagesWithWarningsMetadata++;
    for (const warning of metadata) {
      foundWarnings.add(
        warning === "orientation_uncertain" || warning === "low_confidence_text"
          ? warning
          : "other",
      );
    }
  }

  const reasons = new Set<ReasonCode>();
  if (!context.eligible) {
    const { parsed } = context;
    if (!parsed) {
      reasons.add("parse");
      if (context.invalidDate) reasons.add("header");
    } else {
      if (parsed.reviewRequired) {
        const parties = [parsed.supplier, parsed.recipient];
        if (
          !parsed.documentNumber.trim() ||
          !parsed.documentDate.trim() ||
          parties.some(
            (party) =>
              !party.name.trim() ||
              (context.contour === "RU" && party.taxId !== null && !isValidRuTaxId(party.taxId)),
          )
        )
          reasons.add("header");
      }
      const hasIncompleteRows =
        Boolean(parsed.incompleteLineItems?.length) ||
        !parsed.lineItems.length ||
        parsed.lineItems.some((row, index) => row.lineNo !== index + 1);
      if (hasIncompleteRows || context.recoveredRow) reasons.add("rows");
      if (
        !hasIncompleteRows &&
        parsed.reviewRequired &&
        needsInvoiceReview(
          parsed,
          context.parserVersion.startsWith("invoice-ua")
            ? { lineVatAvailable: false }
            : { baseAmountIsSubtotal: context.contour === "UA" },
        )
      )
        reasons.add("totals");
      if (parsed.reviewRequired && !reasons.size) reasons.add("unclassified");
    }
    if (context.attachmentReview) reasons.add("attachments");
    if (foundWarnings.size) reasons.add("warnings");
  }

  return {
    eligible: context.eligible,
    reasons: reasonCodes.filter((reason) => reasons.has(reason)),
    ocrWarnings: {
      knownPages: pagesWithWarningsMetadata,
      unknownPages: context.warningMetadata.length - pagesWithWarningsMetadata,
      codes: warningCodes.filter((code) => foundWarnings.has(code)),
    },
  };
};

export const summarizeGroupReviews = (groups: GroupReview[], unavailableSources: string[]) => ({
  groups,
  unavailableSources,
  counts: {
    eligibleGroups: groups.filter((group) => group.eligible).length,
    reviewGroups: groups.filter((group) => !group.eligible).length,
    nativeTableEvidenceGroups: groups.filter((group) => group.nativeTableEvidence).length,
    preliminaryHeaderEvidenceGroups: groups.filter((group) => group.preliminaryHeaderEvidence)
      .length,
    unavailableSources: unavailableSources.length,
    byReason: Object.fromEntries(
      reasonCodes.map((reason) => [
        reason,
        groups.filter((group) => group.reasons.includes(reason)).length,
      ]),
    ),
    groupsWithOcrWarnings: groups.filter((group) => group.ocrWarnings.codes.length > 0).length,
    groupsWithUnknownOcrWarnings: groups.filter((group) => group.ocrWarnings.unknownPages > 0)
      .length,
  },
});
