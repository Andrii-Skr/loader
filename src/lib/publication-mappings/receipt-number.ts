import { z } from "zod";

const receiptPattern = /^(\s*№?\s*)(\d+)(?:\s*\/\s*(\d+))?(\s*[-‐‑–—]\s*)(\d{2})(.*)$/u;
const slashReceiptPattern = /^(\s*№?\s*)(\d+)(\/+)\s*(\d{2})(.*)$/u;
export const extraNumberPattern = /^\s*(?:\d|[/\-‐‑–—]+\s*\d)/u;

export const parseReceiptIssue = (value: string) => {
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

export const parseManualExpectedIssueNumber = (value: string) => {
  const expectedIssueNumber = value.trim();
  const issue = parseReceiptIssue(expectedIssueNumber);
  if (!issue) return null;

  const fraction = issue.fraction ? `/${issue.fraction}` : "";
  const suffix = issue.suffix.trim();
  return {
    expectedIssueNumber,
    canonicalIssueNumber: `${issue.number}${fraction}-${issue.year}${suffix ? ` ${suffix}` : ""}`,
  };
};

export const manualExpectedIssueNumberSchema = (message: string) =>
  z.string().trim().max(160, message).refine(parseManualExpectedIssueNumber, message);
