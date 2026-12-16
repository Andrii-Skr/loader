import { describe, expect, it } from "vitest";

import { getDueReceiptCheckDate } from "./receipt-check-schedule";
import {
  assessReceiptIssue,
  findReceiptIssueCandidates,
  resolveReceiptIssueNumber,
  suggestExpectedIssue,
} from "./receipt-issue";

const receipt = (externalIssueId: number, externalIssueNumber: string) => ({
  externalEditionId: 1,
  externalEditionName: "Edition",
  externalIssueId,
  externalIssueNumber,
});

const invoiceLine = (number: string, date: string, documentContour: "UA" | "RU" = "UA") => ({
  description: `Edition № ${number}`,
  document: { documentDate: new Date(date), documentContour },
});

describe("suggesting a provisional issue", () => {
  it("copies the latest receipt's formatting and replaces the number and year", () => {
    expect(suggestExpectedIssue("01-27", [receipt(2, "№ 12-26 (special)")])).toEqual({
      kind: "expected",
      preview: { templateIssueId: 2, expectedIssueNumber: "№ 01-27 (special)" },
    });
  });

  it.each(["08/26", "11-26", "12-26"])(
    "uses the next year for an unqualified first issue after %s",
    (last) => {
      const line = invoiceLine("1 (special)", "2026-11-29");
      expect(resolveReceiptIssueNumber("01-26 (special)", [line], last)).toBe("01-27 (special)");
    },
  );

  it("keeps the explicit year, regular issue number and an invoice outside the year-end window", () => {
    const yearEnd = "2026-12-20";
    expect(resolveReceiptIssueNumber("01-26", [invoiceLine("1-26", yearEnd)], "12-26")).toBe(
      "01-26",
    );
    expect(resolveReceiptIssueNumber("13-26", [invoiceLine("13", yearEnd)], "12-26")).toBe("13-26");
    expect(resolveReceiptIssueNumber("01-26", [invoiceLine("1", "2026-06-20")], "12-26")).toBe(
      "01-26",
    );
  });

  it("keeps the invoice year when recent receipts do not establish a rollover", () => {
    const line = invoiceLine("1", "2026-12-20", "RU");
    expect(resolveReceiptIssueNumber("01-26", [line], "07/26")).toBe("01-26");
    expect(resolveReceiptIssueNumber("01-26", [line], "12-25")).toBe("01-26");
  });

  it.each([
    ["02-26", "2", "2026-12-01", "02-27"],
    ["02-26", "2-26", "2026-12-01", "02-26"],
    ["02-26", "2", "2026-11-30", "02-26"],
    ["03-26", "3", "2026-12-01", "03-26"],
  ])("resolves %s for the printed issue %s on %s to %s", (canonical, printed, date, result) => {
    expect(resolveReceiptIssueNumber(canonical, [invoiceLine(printed, date, "RU")], "08/26")).toBe(
      result,
    );
  });

  it("returns existing slash-format receipts for the year and ignores previous years", () => {
    expect(
      suggestExpectedIssue("06-26", [receipt(2, "06//26 (special)"), receipt(1, "06-25")]),
    ).toEqual({
      kind: "received",
      candidates: [{ externalIssueId: 2, externalIssueNumber: "06//26 (special)" }],
    });
  });

  it("requires a usable latest receipt", () => {
    expect(suggestExpectedIssue("11-26", [])).toEqual({ kind: "unavailable" });
    expect(
      suggestExpectedIssue("11-26", [receipt(2, "Anniversary edition"), receipt(1, "09-26")]),
    ).toEqual({ kind: "unavailable" });
  });

  it("keeps the issue label specified on the invoice", () => {
    const history = [receipt(1, "10-26 (звичайний)")];
    expect(suggestExpectedIssue("11-26 (саморобка)", history)).toEqual({
      kind: "expected",
      preview: { templateIssueId: 1, expectedIssueNumber: "11-26 (саморобка)" },
    });
    expect(assessReceiptIssue("11-26 (саморобка)", [receipt(2, "11-26 (звичайний)")])).toBeNull();
  });

  it("accepts slash-delimited issue labels as templates and actual receipts", () => {
    expect(suggestExpectedIssue("11-26", [receipt(1, "10-26/саморобка/")])).toEqual({
      kind: "expected",
      preview: { templateIssueId: 1, expectedIssueNumber: "11-26/саморобка/" },
    });
    const actual = receipt(2, "11-26/саморобка/");
    const candidates = findReceiptIssueCandidates("11-26", [actual, receipt(3, "11-26/27")]);
    expect(candidates).toEqual([actual]);
    expect(assessReceiptIssue("11-26 (саморобка)", candidates)).toEqual(actual);
  });
});

describe("confirming a provisional issue", () => {
  it("accepts one matching receipt despite spacing and case in the description", () => {
    const actual = receipt(2, "11-26 (SPECIAL  edition)");
    expect(assessReceiptIssue("11-26 (special edition)", [actual])).toEqual(actual);
  });

  it("leaves different descriptions or multiple external codes for manual confirmation", () => {
    const actual = receipt(2, "11-26 (ordinary)");
    expect(assessReceiptIssue("11-26 (special)", [actual])).toBeNull();
    expect(
      assessReceiptIssue("11-26 (special)", [actual, receipt(3, "11-26 (special)")]),
    ).toBeNull();
  });

  it("keeps combined issue numbers distinct from single issues", () => {
    const combined = receipt(2, "11/12-26");
    expect(findReceiptIssueCandidates("11/12-26", [combined, receipt(1, "11-26")])).toEqual([
      combined,
    ]);
  });
});

describe("the Kyiv receipt check schedule", () => {
  it("becomes due at 09:00 with both winter and summer time offsets", () => {
    expect(getDueReceiptCheckDate(new Date("2026-11-28T06:59:59Z"))).toBeNull();
    expect(getDueReceiptCheckDate(new Date("2026-11-28T07:00:00Z"))).toBe("2026-11-28");
    expect(getDueReceiptCheckDate(new Date("2026-07-28T05:59:59Z"))).toBeNull();
    expect(getDueReceiptCheckDate(new Date("2026-07-28T06:00:00Z"))).toBe("2026-07-28");
  });

  it("allows a late start on the same Kyiv date and waits again the next day", () => {
    expect(getDueReceiptCheckDate(new Date("2026-11-28T21:59:59Z"))).toBe("2026-11-28");
    expect(getDueReceiptCheckDate(new Date("2026-11-28T22:00:00Z"))).toBeNull();
  });
});
