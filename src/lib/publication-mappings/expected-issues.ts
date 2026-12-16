import { DocumentStatus, Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import {
  type ExternalIssuePairRecord,
  getEditionReceiptIssues,
} from "@/lib/publication-mappings/external-repository";
import {
  assessReceiptIssue,
  createExpectedIssueNumber,
  findReceiptIssueCandidates,
  toReceiptIssueCandidate,
} from "@/lib/publication-mappings/receipt-issue";
import { runMappingTransaction } from "@/lib/publication-mappings/transaction";

export const expectedIssueDocumentWhere = {
  isCurrent: true,
  reviewRequired: false,
  extractionStatus: DocumentStatus.PROCESSED,
  ocrDraft: { equals: Prisma.DbNull },
} satisfies Prisma.DocumentWhereInput;

const expectedIssueLineSelect = {
  id: true,
  quantity: true,
  unitPrice: true,
  lineBaseAmount: true,
  lineVatAmount: true,
  lineTotalAmount: true,
  document: { select: { currency: true } },
} satisfies Prisma.SpecialDocumentSelect;

type ExpectedIssueLine = Prisma.SpecialDocumentGetPayload<{
  select: typeof expectedIssueLineSelect;
}>;

type ExpectedIssueData = {
  externalEditionId: number;
  externalEditionName: string;
  canonicalIssueNumber: string;
  expectedIssueNumber: string;
};

export const saveExpectedIssueForLine = async ({
  tx,
  line,
  expectation,
  candidates,
}: {
  tx: Prisma.TransactionClient;
  line: ExpectedIssueLine;
  expectation: ExpectedIssueData;
  candidates: ExternalIssuePairRecord[];
}) => {
  const expectedIssueNumber =
    createExpectedIssueNumber(expectation.canonicalIssueNumber, expectation.expectedIssueNumber) ??
    expectation.expectedIssueNumber;
  const actual = assessReceiptIssue(expectedIssueNumber, candidates);
  if (!actual) {
    const data = {
      ...expectation,
      expectedIssueNumber,
      receiptCandidates: candidates.map(toReceiptIssueCandidate),
    };
    await tx.expectedPublicationIssue.upsert({
      where: { specialDocumentId: line.id },
      create: { specialDocumentId: line.id, ...data },
      update: data,
    });
    return candidates.length > 0 ? "review" : "waiting";
  }

  await tx.specialDocumentExternalMatch.create({
    data: {
      specialDocumentId: line.id,
      ...actual,
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      lineBaseAmount: line.lineBaseAmount,
      lineVatAmount: line.lineVatAmount,
      lineTotalAmount: line.lineTotalAmount,
      currency: line.document.currency,
      isPrimary: true,
    },
  });
  await tx.specialDocument.update({
    where: { id: line.id },
    data: {
      publicationIssueConfirmedAt: new Date(),
      matchedExternalEditionId: actual.externalEditionId,
      matchedExternalIssueId: actual.externalIssueId,
      matchedExternalIssueNumber: actual.externalIssueNumber,
      externalMatchCount: 1,
      hasMultipleExternalMatches: false,
    },
  });
  await tx.expectedPublicationIssue.deleteMany({ where: { specialDocumentId: line.id } });
  return "confirmed";
};

export const checkExpectedIssueReceipts = async () => {
  const counts = { confirmed: 0, review: 0, waiting: 0 };
  let afterId = 0;

  for (;;) {
    const batch = await prisma.expectedPublicationIssue.findMany({
      where: {
        specialDocumentId: { gt: afterId },
        specialDocument: { document: expectedIssueDocumentWhere },
      },
      orderBy: { specialDocumentId: "asc" },
      take: 100,
    });
    const last = batch.at(-1);
    if (!last) return counts;
    afterId = last.specialDocumentId;

    const receipts = await getEditionReceiptIssues([
      ...new Set(batch.map((item) => item.externalEditionId)),
    ]);
    const byEdition = new Map<number, ExternalIssuePairRecord[]>();
    for (const receipt of receipts) {
      const issues = byEdition.get(receipt.externalEditionId) ?? [];
      issues.push(receipt);
      byEdition.set(receipt.externalEditionId, issues);
    }

    for (const {
      specialDocumentId,
      externalEditionId,
      externalEditionName,
      canonicalIssueNumber,
      expectedIssueNumber,
      receiptCandidates,
    } of batch) {
      const candidates = findReceiptIssueCandidates(
        canonicalIssueNumber,
        byEdition.get(externalEditionId) ?? [],
      );
      // Most rows are still waiting. Only write if a receipt was found or a prior candidate disappeared.
      if (
        candidates.length === 0 &&
        (!Array.isArray(receiptCandidates) || receiptCandidates.length === 0)
      ) {
        counts.waiting += 1;
        continue;
      }

      const result = await runMappingTransaction(async (tx) => {
        const line = await tx.specialDocument.findFirst({
          where: {
            id: specialDocumentId,
            document: expectedIssueDocumentWhere,
            externalMatches: { none: {} },
            expectedIssue: { is: { externalEditionId, canonicalIssueNumber, expectedIssueNumber } },
          },
          select: expectedIssueLineSelect,
        });
        if (!line) return null;

        return saveExpectedIssueForLine({
          tx,
          line,
          expectation: {
            externalEditionId,
            externalEditionName,
            canonicalIssueNumber,
            expectedIssueNumber,
          },
          candidates,
        });
      });
      if (result) counts[result] += 1;
    }
  }
};
