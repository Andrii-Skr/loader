import { DocumentStatus, Prisma, TaxCoverageStatus } from "@/generated/prisma/client";
import { getInvoiceParserByContour } from "@/lib/pdf/parser";
import { ensurePublicationIssue } from "@/lib/pdf/publication-issue";
import { prisma } from "@/lib/prisma";
import { ocrDraftSchema, readOcrDraft, reviewRowToDraft } from "./ocr-draft";
import {
  type ValidatedDocumentReview,
  hasIncompleteReviewRows,
  reviewDate,
  usesDocumentLevelVat,
} from "./review-schema";
import { invalidateDocumentCoverage } from "./tax-coverage";

export type ReviewErrorKey =
  | "notFound"
  | "historicalVersion"
  | "staleDocument"
  | "invalidRows"
  | "invalidParty"
  | "duplicateIdentity";
export class DocumentReviewError extends Error {
  constructor(public readonly code: ReviewErrorKey) {
    super(code);
  }
}

/** Preserve source text and row IDs; only invalidate mappings whose source values changed. */
export const saveDocumentReview = async (input: ValidatedDocumentReview) =>
  prisma.$transaction(
    async (tx) => {
      const document = await tx.document.findUnique({
        where: { id: input.documentId },
        include: { lineItems: true },
      });
      if (!document) throw new DocumentReviewError("notFound");
      if (!document.isCurrent) throw new DocumentReviewError("historicalVersion");
      if (document.updatedAt.toISOString() !== input.expectedUpdatedAt)
        throw new DocumentReviewError("staleDocument");
      const originalRows = new Map(document.lineItems.map((row) => [row.id, row]));
      const storedDraft = readOcrDraft(document.ocrDraft);
      const sourceByKey = new Map(storedDraft?.rows.map((row) => [row.rowKey, row]) ?? []);
      if (storedDraft && input.lineItems.some((row) => row.id === null && !row.draftKey))
        throw new DocumentReviewError("invalidRows");
      if (input.lineItems.some((row) => row.id !== null && !originalRows.has(row.id)))
        throw new DocumentReviewError("invalidRows");
      if (
        input.lineItems.some(
          (row) =>
            row.draftKey &&
            sourceByKey.has(row.draftKey) &&
            sourceByKey.get(row.draftKey)?.id !== row.id,
        )
      )
        throw new DocumentReviewError("invalidRows");
      const incomplete = hasIncompleteReviewRows(input);
      if (incomplete && input.intent === "confirm") throw new DocumentReviewError("invalidRows");
      const [supplier, recipient] = await Promise.all([
        tx.supplier.findUnique({ where: { id: input.supplierId }, select: { id: true } }),
        tx.recipient.findUnique({ where: { id: input.recipientId }, select: { id: true } }),
      ]);
      if (!supplier || !recipient) throw new DocumentReviewError("invalidParty");
      const date = reviewDate(input.documentDate);
      const duplicate = await tx.document.findFirst({
        where: {
          id: { not: document.id },
          isCurrent: true,
          documentTypeId: input.documentTypeId,
          documentContour: input.contour,
          documentNumber: input.documentNumber,
          documentDate: date,
          supplierId: input.supplierId,
        },
        select: { id: true },
      });
      if (duplicate) throw new DocumentReviewError("duplicateIdentity");
      if (incomplete || (storedDraft && input.intent === "draft")) {
        const draft = ocrDraftSchema.parse({
          version: 1,
          rows: input.lineItems.map((row) => {
            const original = row.id === null ? null : originalRows.get(row.id);
            const source = row.draftKey ? sourceByKey.get(row.draftKey) : undefined;
            return reviewRowToDraft(
              row,
              source ??
                (original
                  ? {
                      rowKey: row.draftKey ?? `id:${original.id}`,
                      sourceLineNo: original.lineNo,
                      rawRowText: original.rawRowText ?? "",
                    }
                  : undefined),
            );
          }),
        });
        await tx.specialDocumentExternalMatch.deleteMany({
          where: { specialDocument: { documentId: document.id } },
        });
        await tx.expectedPublicationIssue.deleteMany({
          where: { specialDocument: { documentId: document.id } },
        });
        await tx.specialDocument.updateMany({
          where: { documentId: document.id },
          data: {
            publicationIssueConfirmedAt: null,
            matchedExternalEditionId: null,
            matchedExternalIssueId: null,
            matchedExternalIssueNumber: null,
            hasMultipleExternalMatches: false,
            externalMatchCount: 0,
          },
        });
        await tx.document.update({
          where: { id: document.id },
          data: {
            documentType: input.documentType || null,
            documentTypeId: input.documentTypeId,
            documentContour: input.contour,
            documentNumber: input.documentNumber,
            documentDate: date,
            supplierId: input.supplierId,
            recipientId: input.recipientId,
            currency: input.contour === "RU" ? "RUB" : "UAH",
            baseAmount: new Prisma.Decimal(input.baseAmount),
            vatAmount: new Prisma.Decimal(input.vatAmount),
            totalAmount: new Prisma.Decimal(input.totalAmount),
            ocrDraft: draft,
            reviewRequired: true,
            extractionStatus: DocumentStatus.NEEDS_REVIEW,
            hasTaxInvoice: false,
            taxCoverageStatus:
              input.documentTypeId === 1
                ? TaxCoverageStatus.NO_CANDIDATES
                : TaxCoverageStatus.NOT_APPLICABLE,
          },
        });
        const taxIds = await invalidateDocumentCoverage(tx, document.id);
        const updated = await tx.document.findUniqueOrThrow({
          where: { id: document.id },
          select: { updatedAt: true },
        });
        return {
          updatedAt: updated.updatedAt.toISOString(),
          taxIds,
          lineIds: draft.rows.map((row) => row.id),
          draftKeys: draft.rows.map((row) => row.rowKey),
        };
      }
      const identityChanged =
        document.documentContour !== input.contour ||
        document.documentTypeId !== input.documentTypeId ||
        document.supplierId !== input.supplierId ||
        document.recipientId !== input.recipientId ||
        document.documentDate?.getTime() !== date.getTime();
      const coverageChanged =
        identityChanged ||
        document.documentNumber !== input.documentNumber ||
        document.lineItems.length !== input.lineItems.length ||
        input.lineItems.some((row) => {
          const original = row.id === null ? null : originalRows.get(row.id);
          return (
            !original ||
            original.description !== row.description ||
            !original.quantity.eq(row.quantity)
          );
        });
      const invalidateCoverage =
        coverageChanged ||
        input.intent === "draft" ||
        (document.reviewRequired && input.documentTypeId === 1);
      const parser = getInvoiceParserByContour(input.contour);
      const documentLevelVat = usesDocumentLevelVat(input);
      const parsedDate = `${input.documentDate.slice(8, 10)}.${input.documentDate.slice(5, 7)}.${input.documentDate.slice(0, 4)}`;
      const retainedIds = input.lineItems.flatMap((row) => (row.id === null ? [] : [row.id]));
      await tx.specialDocument.deleteMany({
        where: { documentId: document.id, id: { notIn: retainedIds } },
      });
      // Temporary negative positions allow inserts, deletions and reordering without unique-key collisions.
      for (const [index, row] of document.lineItems.entries()) {
        if (retainedIds.includes(row.id))
          await tx.specialDocument.update({
            where: { id: row.id },
            data: { lineNo: -(index + 1) },
          });
      }
      for (const [index, row] of input.lineItems.entries()) {
        const original = row.id === null ? null : originalRows.get(row.id);
        const numberChanged = (left: Prisma.Decimal | null | undefined, right: string) =>
          left === null || left === undefined || !left.eq(right);
        const changed =
          !original ||
          identityChanged ||
          original.description !== row.description ||
          (original.unitName ?? "") !== row.unitName ||
          (original.vatRate ?? "") !== row.vatRate ||
          numberChanged(original.quantity, row.quantity) ||
          numberChanged(original.unitPrice, row.unitPrice) ||
          numberChanged(original.lineBaseAmount, row.lineBaseAmount) ||
          numberChanged(original.lineVatAmount, row.lineVatAmount) ||
          (!(documentLevelVat && original.lineTotalAmount === null) &&
            numberChanged(original.lineTotalAmount, row.lineTotalAmount));
        const publicationChanged =
          !original || identityChanged || original.description !== row.description;
        const issue = publicationChanged
          ? parser.parsePublicationIssueDescription(row.description, parsedDate)
          : null;
        const publicationIssueId = publicationChanged
          ? issue
            ? await ensurePublicationIssue(tx, issue, parser.lookupLocale)
            : null
          : original?.publicationIssueId;
        if (changed && original)
          await tx.specialDocumentExternalMatch.deleteMany({
            where: { specialDocumentId: original.id },
          });
        if (publicationChanged && original)
          await tx.expectedPublicationIssue.deleteMany({
            where: { specialDocumentId: original.id },
          });
        const data = {
          lineNo: index + 1,
          description: row.description,
          unitName: row.unitName || null,
          quantity: new Prisma.Decimal(row.quantity),
          unitPrice: new Prisma.Decimal(row.unitPrice),
          vatRate: row.vatRate.replace(",", ".") || null,
          lineBaseAmount: new Prisma.Decimal(row.lineBaseAmount),
          lineVatAmount: new Prisma.Decimal(row.lineVatAmount),
          lineTotalAmount: documentLevelVat ? null : new Prisma.Decimal(row.lineTotalAmount),
          publicationIssueId,
          ...(!original && row.draftKey && sourceByKey.has(row.draftKey)
            ? { rawRowText: sourceByKey.get(row.draftKey)?.rawRowText }
            : {}),
          ...(changed
            ? {
                publicationIssueConfirmedAt: null,
                matchedExternalEditionId: null,
                matchedExternalIssueId: null,
                matchedExternalIssueNumber: null,
                hasMultipleExternalMatches: false,
                externalMatchCount: 0,
              }
            : {}),
        };
        if (original) await tx.specialDocument.update({ where: { id: original.id }, data });
        else await tx.specialDocument.create({ data: { ...data, documentId: document.id } });
      }
      await tx.document.update({
        where: { id: document.id },
        data: {
          documentType: input.documentType || null,
          documentTypeId: input.documentTypeId,
          documentContour: input.contour,
          documentNumber: input.documentNumber,
          documentDate: date,
          supplierId: input.supplierId,
          recipientId: input.recipientId,
          currency: input.contour === "RU" ? "RUB" : "UAH",
          baseAmount: new Prisma.Decimal(input.baseAmount),
          vatAmount: new Prisma.Decimal(input.vatAmount),
          totalAmount: new Prisma.Decimal(input.totalAmount),
          reviewRequired: input.intent !== "confirm",
          ocrDraft: Prisma.DbNull,
          extractionStatus:
            input.intent === "confirm" ? DocumentStatus.PROCESSED : DocumentStatus.NEEDS_REVIEW,
          ...(invalidateCoverage
            ? {
                hasTaxInvoice: false,
                taxCoverageStatus:
                  input.documentTypeId === 1
                    ? TaxCoverageStatus.NO_CANDIDATES
                    : TaxCoverageStatus.NOT_APPLICABLE,
              }
            : {}),
        },
        select: { updatedAt: true },
      });
      const taxIds = invalidateCoverage ? await invalidateDocumentCoverage(tx, document.id) : [];
      const updated = await tx.document.findUniqueOrThrow({
        where: { id: document.id },
        select: { updatedAt: true },
      });
      const rows = await tx.specialDocument.findMany({
        where: { documentId: document.id },
        orderBy: { lineNo: "asc" },
        select: { id: true },
      });
      return {
        updatedAt: updated.updatedAt.toISOString(),
        taxIds,
        lineIds: rows.map((row) => row.id),
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 20000 },
  );
