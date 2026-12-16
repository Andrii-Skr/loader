import { isEarlyIssueNumber, isUndatedEarlyIssueAtYearEnd } from "@/lib/pdf/issue-year";
import { getInvoiceParserByContour } from "@/lib/pdf/parser";
import type { ExternalIssuePairRecord } from "@/lib/publication-mappings/external-repository";
import type { ExpectedIssueSuggestion } from "@/lib/publication-mappings/types";

const canonicalPattern = /^(\d+)(?:\/(\d+))?-(\d{2})(.*)$/u;
const receiptPattern = /^(\s*№?\s*)(\d+)(?:\s*\/\s*(\d+))?(\s*[-‐‑–—]\s*)(\d{2})(.*)$/u;
const slashReceiptPattern = /^(\s*№?\s*)(\d+)(\/+)\s*(\d{2})(.*)$/u;
const extraNumberPattern = /^\s*(?:\d|[/\-‐‑–—]+\s*\d)/u;
const minimumReceiptNumberForRollover = 8;
const normalizeNumber = (value: string) => value.replace(/^0+(?=\d)/u, "");

const parseReceiptIssue = (value: string) => {
  const dashed = receiptPattern.exec(value);
  const slash = dashed ? null : slashReceiptPattern.exec(value);
  const parts = dashed
    ? {
        prefix: dashed[1],
        number: dashed[2],
        fraction: dashed[3] ?? "",
        separator: dashed[4],
        year: dashed[5],
        suffix: dashed[6],
      }
    : slash
      ? {
          prefix: slash[1],
          number: slash[2],
          fraction: "",
          separator: slash[3],
          year: slash[4],
          suffix: slash[5],
        }
      : null;
  return parts && !extraNumberPattern.test(parts.suffix) ? parts : null;
};

const parseCanonicalIssue = (value: string) => {
  const match = canonicalPattern.exec(value);
  return match && !extraNumberPattern.test(match[4])
    ? { number: match[1], fraction: match[2] ?? "", year: match[3], suffix: match[4].trim() }
    : null;
};

const nextIssueYear = (year: string) => String((Number(year) + 1) % 100).padStart(2, "0");

export const isEarlyIssueOfYear = (canonicalNumber: string) =>
  isEarlyIssueNumber(parseCanonicalIssue(canonicalNumber)?.number ?? "");

export const getIssueYearRolloverTemplate = (
  canonicalNumber: string,
  history: ExternalIssuePairRecord[],
) => {
  const expected = parseCanonicalIssue(canonicalNumber);
  const last = history[0];
  const lastYear = last && parseReceiptIssue(last.externalIssueNumber)?.year;
  if (!expected || !lastYear) return undefined;
  if (lastYear === expected.year) return last;
  if (lastYear !== nextIssueYear(expected.year)) return undefined;

  return history.find(
    (receipt) => parseReceiptIssue(receipt.externalIssueNumber)?.year === expected.year,
  );
};

type ReceiptInvoiceLine = {
  description: string;
  document: { documentDate: Date | null; documentContour: "RU" | "UA" | null };
};

export const resolveReceiptIssueNumber = (
  canonicalNumber: string,
  lines: ReceiptInvoiceLine[],
  templateNumber: string,
) => {
  const expected = parseCanonicalIssue(canonicalNumber);
  const previous = parseReceiptIssue(templateNumber);
  if (
    !expected ||
    !isEarlyIssueNumber(expected.number) ||
    !previous ||
    previous.year !== expected.year ||
    Number(previous.fraction || previous.number) < minimumReceiptNumberForRollover ||
    lines.length === 0
  ) {
    return canonicalNumber;
  }

  // The shared issue number can also occur on an invoice that explicitly states its year.
  const invoiceUsesEarlyIssueWithoutYear = lines.every(({ description, document }) => {
    const date = document.documentDate;
    if (!date || date.getUTCMonth() < 10) return false;
    const [year, month, day] = date.toISOString().slice(0, 10).split("-");
    if (year.slice(-2) !== expected.year) return false;

    const parser = getInvoiceParserByContour(document.documentContour ?? "UA");
    const documentDate = `${day}.${month}.${year}`;
    const parsed = parser.parsePublicationIssueDescription(description, documentDate);
    return parsed != null && isUndatedEarlyIssueAtYearEnd(parsed.rawIssueNumber, documentDate);
  });
  if (!invoiceUsesEarlyIssueWithoutYear) return canonicalNumber;

  const fraction = expected.fraction ? `/${expected.fraction}` : "";
  const suffix = expected.suffix ? ` ${expected.suffix}` : "";
  return `${expected.number}${fraction}-${nextIssueYear(expected.year)}${suffix}`;
};

export const findReceiptIssueCandidates = (
  canonicalNumber: string,
  history: ExternalIssuePairRecord[],
) => {
  const expected = parseCanonicalIssue(canonicalNumber);
  if (!expected) return [];

  return history.filter(({ externalIssueNumber }) => {
    const actual = parseReceiptIssue(externalIssueNumber);
    return (
      actual &&
      normalizeNumber(actual.number) === normalizeNumber(expected.number) &&
      actual.fraction === expected.fraction &&
      actual.year === expected.year
    );
  });
};

export const toReceiptIssueCandidate = ({
  externalIssueId,
  externalIssueNumber,
}: ExternalIssuePairRecord) => ({
  externalIssueId,
  externalIssueNumber,
});

export const createExpectedIssueNumber = (canonicalNumber: string, template: string) => {
  const expected = parseCanonicalIssue(canonicalNumber);
  const previous = parseReceiptIssue(template);
  if (!expected || !previous) return null;

  const number = normalizeNumber(expected.number).padStart(previous.number.length, "0");
  const fraction = expected.fraction ? `/${expected.fraction}` : "";
  const separator = fraction && previous.separator.startsWith("/") ? "-" : previous.separator;
  const suffix = expected.suffix ? ` ${expected.suffix}` : previous.suffix;
  return `${previous.prefix}${number}${fraction}${separator}${expected.year}${suffix}`.trim();
};

const normalizeDescription = (value: string) =>
  value
    .normalize("NFC")
    .trim()
    .replace(/^(?:\((.*)\)|\/(.*)\/)$/u, "$1$2")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("uk-UA");

export const assessReceiptIssue = (
  expectedIssueNumber: string,
  candidates: ExternalIssuePairRecord[],
) => {
  const first = candidates[0];
  const expectedSuffix = parseReceiptIssue(expectedIssueNumber)?.suffix;
  const actualSuffix = first ? parseReceiptIssue(first.externalIssueNumber)?.suffix : undefined;
  return candidates.length === 1 &&
    expectedSuffix !== undefined &&
    actualSuffix !== undefined &&
    normalizeDescription(expectedSuffix) === normalizeDescription(actualSuffix)
    ? first
    : null;
};

export const suggestExpectedIssue = (
  canonicalNumber: string,
  history: ExternalIssuePairRecord[],
  template = history[0],
): ExpectedIssueSuggestion => {
  const candidates = findReceiptIssueCandidates(canonicalNumber, history);
  if (candidates.length > 0)
    return { kind: "received", candidates: candidates.map(toReceiptIssueCandidate) };

  const expectedIssueNumber =
    template && createExpectedIssueNumber(canonicalNumber, template.externalIssueNumber);
  return expectedIssueNumber
    ? {
        kind: "expected",
        preview: { templateIssueId: template.externalIssueId, expectedIssueNumber },
      }
    : { kind: "unavailable" };
};
