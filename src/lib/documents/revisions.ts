import { DocumentStatus, Prisma, TaxCoverageStatus } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { runMappingTransaction } from "@/lib/publication-mappings/transaction";
import { refreshInvoiceTaxFlag } from "./tax-coverage";

const INVOICE_DOCUMENT_TYPE_ID = 2;
const TAX_INVOICE_DOCUMENT_TYPE_ID = 1;

export const selectInvoiceDocumentVersion = async ({ documentId }: { documentId: number }) => {
  const taxInvoiceDocumentIds = await prisma.$transaction(async (tx) => {
    const selectedDocument = await tx.document.findUnique({
      where: { id: documentId },
      select: {
        id: true,
        documentTypeId: true,
        extractionStatus: true,
        reviewRequired: true,
        documentContour: true,
        documentNumber: true,
        documentDate: true,
        supplierId: true,
        recipientId: true,
      },
    });

    if (
      !selectedDocument ||
      (selectedDocument.documentTypeId !== INVOICE_DOCUMENT_TYPE_ID &&
        selectedDocument.documentTypeId !== TAX_INVOICE_DOCUMENT_TYPE_ID) ||
      (selectedDocument.extractionStatus !== DocumentStatus.PROCESSED &&
        selectedDocument.extractionStatus !== DocumentStatus.NEEDS_REVIEW) ||
      !selectedDocument.documentContour ||
      !selectedDocument.documentNumber ||
      !selectedDocument.documentDate ||
      !selectedDocument.supplierId
    ) {
      throw new Error("Invoice version was not found.");
    }

    const versions = await tx.document.findMany({
      where: {
        documentTypeId: selectedDocument.documentTypeId,
        documentContour: selectedDocument.documentContour,
        documentNumber: selectedDocument.documentNumber,
        documentDate: selectedDocument.documentDate,
        supplierId: selectedDocument.supplierId,
      },
      select: { id: true, isCurrent: true },
    });

    if (versions.length === 0) {
      throw new Error("Invoice version group was not found.");
    }

    const currentDocument = versions.find((document) => document.isCurrent);
    if (currentDocument?.id === selectedDocument.id) {
      return [];
    }

    const versionIds = versions.map((document) => document.id);
    if (selectedDocument.documentTypeId === TAX_INVOICE_DOCUMENT_TYPE_ID) {
      const where = { taxInvoiceDocumentId: { in: versionIds } };
      const coverages = await tx.documentTaxCoverage.findMany({
        where,
        select: { invoiceDocumentId: true },
      });
      await tx.documentTaxCoverage.deleteMany({ where });
      await tx.document.updateMany({
        where: { id: { in: versionIds } },
        data: { isCurrent: false, taxCoverageStatus: TaxCoverageStatus.NO_CANDIDATES },
      });
      await tx.document.update({
        where: { id: selectedDocument.id },
        data: { isCurrent: true },
      });
      for (const invoiceId of new Set(coverages.map((coverage) => coverage.invoiceDocumentId))) {
        await refreshInvoiceTaxFlag(tx, invoiceId);
      }
      return selectedDocument.reviewRequired ? [] : [selectedDocument.id];
    }

    const coverages = await tx.documentTaxCoverage.findMany({
      where: { invoiceDocumentId: { in: versionIds } },
      select: { taxInvoiceDocumentId: true },
    });
    const taxInvoiceIdsToRecheck = new Set(
      coverages.map((coverage) => coverage.taxInvoiceDocumentId),
    );

    if (selectedDocument.recipientId !== null) {
      const taxInvoices = await tx.document.findMany({
        where: {
          documentTypeId: 1,
          isCurrent: true,
          supplierId: selectedDocument.supplierId,
          recipientId: selectedDocument.recipientId,
          OR: [{ taxCoverages: { none: {} } }, { id: { in: Array.from(taxInvoiceIdsToRecheck) } }],
        },
        select: { id: true },
      });

      for (const taxInvoice of taxInvoices) {
        taxInvoiceIdsToRecheck.add(taxInvoice.id);
      }
    }

    await tx.documentTaxCoverage.deleteMany({
      where: { invoiceDocumentId: { in: versionIds } },
    });
    if (taxInvoiceIdsToRecheck.size > 0) {
      await tx.document.updateMany({
        where: {
          id: { in: Array.from(taxInvoiceIdsToRecheck) },
          documentTypeId: 1,
          isCurrent: true,
        },
        data: { taxCoverageStatus: TaxCoverageStatus.NEEDS_SELECTION },
      });
    }
    await tx.document.updateMany({
      where: { id: { in: versionIds } },
      data: { isCurrent: false, hasTaxInvoice: false },
    });
    await tx.document.update({
      where: { id: selectedDocument.id },
      data: { isCurrent: true },
    });

    return Array.from(taxInvoiceIdsToRecheck);
  });

  return { taxInvoiceDocumentIds };
};

export const copyDocumentIssueMappings = async ({
  sourceDocumentId,
  targetDocumentId,
}: {
  sourceDocumentId: number;
  targetDocumentId: number;
}) => {
  const sourceLines = await prisma.specialDocument.findMany({
    where: {
      documentId: sourceDocumentId,
      publicationIssueId: { not: null },
      OR: [{ publicationIssueConfirmedAt: { not: null } }, { expectedIssue: { isNot: null } }],
    },
    select: {
      publicationIssueId: true,
      expectedIssue: {
        select: {
          externalEditionId: true,
          externalEditionName: true,
          canonicalIssueNumber: true,
          expectedIssueNumber: true,
          receiptCandidates: true,
        },
      },
      _count: {
        select: {
          externalMatches: true,
        },
      },
      externalMatches: {
        where: {
          isPrimary: true,
          externalIssueId: { not: null },
          externalIssueNumber: { not: null },
        },
        select: {
          externalEditionId: true,
          externalEditionName: true,
          externalIssueId: true,
          externalIssueNumber: true,
        },
      },
    },
  });

  type IssueMatch = {
    externalEditionId: number;
    externalEditionName: string;
    externalIssueId: number;
    externalIssueNumber: string;
  };
  type Expectation = NonNullable<(typeof sourceLines)[number]["expectedIssue"]>;
  type Selection = { key: string } & (
    | { match: IssueMatch; expectation?: never }
    | { match?: never; expectation: Expectation }
  );
  const selections = new Map<number, Selection>();
  const ambiguousPublicationIssueIds = new Set<number>();

  for (const line of sourceLines) {
    const issueId = line.publicationIssueId;
    if (issueId === null || ambiguousPublicationIssueIds.has(issueId)) continue;

    const match = line.externalMatches[0];
    let next: Selection | undefined;
    if (line.expectedIssue && line._count.externalMatches === 0) {
      const { externalEditionId, canonicalIssueNumber, expectedIssueNumber } = line.expectedIssue;
      next = {
        key: JSON.stringify([
          "expected",
          externalEditionId,
          canonicalIssueNumber,
          expectedIssueNumber,
        ]),
        expectation: { ...line.expectedIssue },
      };
    } else if (
      line._count.externalMatches === 1 &&
      line.externalMatches.length === 1 &&
      match?.externalIssueId != null &&
      match.externalIssueNumber != null
    ) {
      next = {
        key: JSON.stringify(["confirmed", match.externalEditionId, match.externalIssueId]),
        match: {
          ...match,
          externalIssueId: match.externalIssueId,
          externalIssueNumber: match.externalIssueNumber,
        },
      };
    }

    const previous = selections.get(issueId);
    // Split allocations and conflicting choices cannot safely follow a revised invoice.
    if (!next || (previous && previous.key !== next.key)) {
      selections.delete(issueId);
      ambiguousPublicationIssueIds.add(issueId);
      continue;
    }
    if (
      previous?.expectation &&
      next.expectation &&
      JSON.stringify(previous.expectation.receiptCandidates) !==
        JSON.stringify(next.expectation.receiptCandidates)
    ) {
      next.expectation.receiptCandidates = null;
    }
    selections.set(issueId, next);
  }

  if (selections.size === 0) return 0;

  return runMappingTransaction(async (tx) => {
    const targetLines = await tx.specialDocument.findMany({
      where: {
        documentId: targetDocumentId,
        publicationIssueId: { in: [...selections.keys()] },
        externalMatches: { none: {} },
        expectedIssue: { is: null },
      },
      select: {
        id: true,
        publicationIssueId: true,
        quantity: true,
        unitPrice: true,
        lineBaseAmount: true,
        lineVatAmount: true,
        lineTotalAmount: true,
        document: { select: { currency: true } },
      },
    });

    for (const line of targetLines) {
      if (line.publicationIssueId === null) continue;

      const selection = selections.get(line.publicationIssueId);
      if (selection?.expectation) {
        await tx.expectedPublicationIssue.create({
          data: {
            specialDocumentId: line.id,
            ...selection.expectation,
            receiptCandidates: selection.expectation.receiptCandidates ?? Prisma.DbNull,
          },
        });
      }
      if (selection?.match) {
        const { match } = selection;
        await tx.specialDocumentExternalMatch.create({
          data: {
            specialDocumentId: line.id,
            ...match,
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
            matchedExternalEditionId: match.externalEditionId,
            matchedExternalIssueId: match.externalIssueId,
            matchedExternalIssueNumber: match.externalIssueNumber,
            externalMatchCount: 1,
            hasMultipleExternalMatches: false,
          },
        });
      }
    }
    return targetLines.length;
  });
};
