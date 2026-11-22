import { DocumentStatus, Prisma } from "@/generated/prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  documentFindMany: vi.fn(),
  externalQuery: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { document: { findMany: mocks.documentFindMany } },
}));
vi.mock("pg", () => ({
  Pool: class {
    query = mocks.externalQuery;
  },
}));
vi.mock("@/lib/publication-mappings/config", () => ({
  getExternalEditionConnectionString: () => "postgresql://test:test@localhost/test",
  getExternalEditionSchema: () => "public",
}));

import { getMonthlyReconciliationReport } from "./queries";

describe("getMonthlyReconciliationReport", () => {
  beforeEach(() => {
    mocks.documentFindMany.mockReset();
    mocks.externalQuery.mockReset();
    mocks.externalQuery.mockResolvedValue({ rows: [] });
  });

  it("counts only the selected version when both versions have confirmed mappings", async () => {
    const documents = [
      { isCurrent: false, quantity: "100" },
      { isCurrent: true, quantity: "120" },
    ].map(({ isCurrent, quantity }) => ({
      isCurrent,
      reviewRequired: false,
      extractionStatus: DocumentStatus.PROCESSED,
      supplier: { name: "Test supplier" },
      lineItems: [
        {
          publicationIssueConfirmedAt: new Date("2026-04-01"),
          externalMatchCount: 1,
          publicationIssue: null,
          externalMatches: [
            {
              externalEditionId: 11,
              externalEditionName: "Test edition",
              externalIssueId: 42,
              externalIssueNumber: "4",
              quantity: new Prisma.Decimal(quantity),
              unitPrice: new Prisma.Decimal(1),
              lineVatAmount: new Prisma.Decimal(0),
              lineTotalAmount: new Prisma.Decimal(quantity),
            },
          ],
        },
      ],
    }));
    mocks.documentFindMany.mockImplementation(async ({ where }) =>
      documents.filter(
        (document) => where.isCurrent === undefined || document.isCurrent === where.isCurrent,
      ),
    );

    const report = await getMonthlyReconciliationReport("2026-04");

    expect(report?.mismatches).toHaveLength(1);
    expect(report?.mismatches[0]?.pdf).toMatchObject({
      quantity: "120.000",
      totalAmount: "120.00",
    });
  });

  it("excludes unreviewed drafts and failed or pending documents even when mappings remain", async () => {
    const lineItems = [
      {
        publicationIssueConfirmedAt: new Date("2026-04-01"),
        externalMatchCount: 1,
        publicationIssue: null,
        externalMatches: [
          {
            externalEditionId: 11,
            externalEditionName: "Test edition",
            externalIssueId: 42,
            externalIssueNumber: "4",
            quantity: new Prisma.Decimal("10"),
            unitPrice: new Prisma.Decimal("1"),
            lineVatAmount: new Prisma.Decimal("0"),
            lineTotalAmount: new Prisma.Decimal("10"),
          },
        ],
      },
    ];
    const documents = [
      { isCurrent: true, reviewRequired: false, extractionStatus: DocumentStatus.PROCESSED },
      { isCurrent: false, reviewRequired: false, extractionStatus: DocumentStatus.PROCESSED },
      { isCurrent: true, reviewRequired: true, extractionStatus: DocumentStatus.NEEDS_REVIEW },
      { isCurrent: true, reviewRequired: true, extractionStatus: DocumentStatus.PROCESSED },
      { isCurrent: true, reviewRequired: false, extractionStatus: DocumentStatus.PENDING },
      { isCurrent: true, reviewRequired: false, extractionStatus: DocumentStatus.FAILED },
      {
        isCurrent: true,
        reviewRequired: false,
        extractionStatus: DocumentStatus.PROCESSED,
        ocrDraft: { version: 1, rows: [] },
      },
    ].map((document) => ({
      ocrDraft: null,
      ...document,
      supplier: { name: "Test supplier" },
      lineItems,
    }));
    mocks.documentFindMany.mockImplementation(async ({ where }) =>
      documents.filter(
        (document) =>
          (["isCurrent", "reviewRequired", "extractionStatus"] as const).every(
            (field) => where[field] === undefined || document[field] === where[field],
          ) &&
          (where.ocrDraft?.equals !== Prisma.DbNull || document.ocrDraft === null),
      ),
    );

    const report = await getMonthlyReconciliationReport("2026-04");
    expect(report?.mismatches).toHaveLength(1);
    expect(report?.mismatches[0]?.pdf?.quantity).toBe("10.000");
  });
});
