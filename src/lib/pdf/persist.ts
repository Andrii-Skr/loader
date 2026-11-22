import { DocumentStatus, Prisma } from "@/generated/prisma/client";
import { parseDocumentDate } from "@/lib/documents/date";
import { createOcrDraft } from "@/lib/documents/ocr-draft";

import { type ResolvedParties, resolveCounterparties } from "@/lib/counterparties/service";
import { needsInvoiceReview } from "@/lib/pdf/integrity";
import { type DocumentContour, getInvoiceParserByContour } from "@/lib/pdf/parser";
import { parsePublicationIssueDescriptionRuV1 } from "@/lib/pdf/parser-ru";
import { parsePublicationIssueDescriptionUaV1 } from "@/lib/pdf/parser-ua";
import { ensurePublicationIssue } from "@/lib/pdf/publication-issue";
import type { ParsedPublicationIssue, ParsedVatInvoice } from "@/lib/pdf/types";
import { prisma } from "@/lib/prisma";

type DocumentParser = {
  parserVersion: string;
  lookupLocale: string;
  parse: (rawText: string) => ParsedVatInvoice;
  parsePublicationIssueDescription: (
    description: string,
    documentDate: string,
  ) => ParsedPublicationIssue | null;
};

type IngestVatInvoiceInput = {
  documentId: number;
  rawText: string;
  contour: DocumentContour;
  parserOverride?: DocumentParser;
  parsedInvoice?: ParsedVatInvoice;
  resolvedParties?: ResolvedParties;
  forceReview?: boolean;
};

export const ingestVatInvoice = async ({
  documentId,
  rawText,
  contour,
  parserOverride,
  parsedInvoice,
  resolvedParties,
  forceReview = false,
}: IngestVatInvoiceInput) => {
  const parser = parserOverride ?? getInvoiceParserByContour(contour);
  const parsed = parsedInvoice ?? parser.parse(rawText);
  const documentDate = parseDocumentDate(parsed.documentDate);
  const parties = resolvedParties ?? (await resolveCounterparties(parsed, contour));

  return prisma.$transaction(async (tx) => {
    const supplier = await tx.supplier.findUniqueOrThrow({ where: { id: parties.supplier.id } });
    const recipient = await tx.recipient.findUniqueOrThrow({ where: { id: parties.recipient.id } });

    await tx.specialDocument.deleteMany({
      where: { documentId },
    });

    if (parsed.incompleteLineItems?.length) {
      const draft = createOcrDraft([...parsed.lineItems, ...parsed.incompleteLineItems]);
      return tx.document.update({
        where: { id: documentId },
        data: {
          documentContour: contour,
          parserVersion: parser.parserVersion,
          documentType: parsed.documentType,
          documentNumber: parsed.documentNumber,
          documentDate,
          supplierId: supplier.id,
          recipientId: recipient.id,
          currency: getCurrencyByContour(contour),
          totalAmount: new Prisma.Decimal(parsed.totalAmount),
          vatAmount: parsed.vatAmount === null ? null : new Prisma.Decimal(parsed.vatAmount),
          baseAmount: parsed.baseAmount === null ? null : new Prisma.Decimal(parsed.baseAmount),
          rawText,
          ocrDraft: draft,
          extractionStatus: DocumentStatus.NEEDS_REVIEW,
          reviewRequired: true,
          extractedAt: new Date(),
        },
        include: { supplier: true, recipient: true, lineItems: { orderBy: { lineNo: "asc" } } },
      });
    }

    const lineItemsWithPublicationIssue = await Promise.all(
      parsed.lineItems.map(async (item) => {
        const publicationIssue = parser.parsePublicationIssueDescription(
          item.description,
          parsed.documentDate,
        );

        if (!publicationIssue) {
          return {
            item,
            publicationIssueId: null,
            parseFailed: true,
          };
        }

        const publicationIssueId = await ensurePublicationIssue(
          tx,
          publicationIssue,
          parser.lookupLocale,
        );

        return {
          item,
          publicationIssueId,
          parseFailed: false,
        };
      }),
    );

    const reviewRequired =
      forceReview ||
      parsed.reviewRequired ||
      needsInvoiceReview(
        parsed,
        parser.parserVersion.startsWith("invoice-ua")
          ? { lineVatAvailable: false }
          : { baseAmountIsSubtotal: contour === "UA" },
      ) ||
      lineItemsWithPublicationIssue.some((item) => item.parseFailed);

    const document = await tx.document.update({
      where: { id: documentId },
      data: {
        documentContour: contour,
        parserVersion: parser.parserVersion,
        documentType: parsed.documentType,
        documentNumber: parsed.documentNumber,
        documentDate,
        supplierId: supplier.id,
        recipientId: recipient.id,
        currency: getCurrencyByContour(contour),
        totalAmount: new Prisma.Decimal(parsed.totalAmount),
        vatAmount: parsed.vatAmount ? new Prisma.Decimal(parsed.vatAmount) : null,
        baseAmount: parsed.baseAmount ? new Prisma.Decimal(parsed.baseAmount) : null,
        rawText,
        ocrDraft: Prisma.DbNull,
        extractionStatus: reviewRequired ? DocumentStatus.NEEDS_REVIEW : DocumentStatus.PROCESSED,
        reviewRequired,
        extractedAt: new Date(),
        lineItems: {
          create: lineItemsWithPublicationIssue.map(({ item, publicationIssueId }) => ({
            lineNo: item.lineNo,
            description: item.description,
            publicationIssueId,
            publicationIssueConfirmedAt: null,
            sourceRowCode: item.sourceRowCode,
            serviceCode: item.serviceCode,
            itemTypeCode: item.itemTypeCode,
            unitName: item.unitName,
            unitCode: item.unitCode,
            quantity: new Prisma.Decimal(item.quantity),
            unitPrice: new Prisma.Decimal(item.unitPrice),
            vatRate: item.vatRate,
            benefitCode: item.benefitCode,
            lineBaseAmount: new Prisma.Decimal(item.lineBaseAmount),
            lineVatAmount: new Prisma.Decimal(item.lineVatAmount),
            exciseAmount: item.exciseAmount ? new Prisma.Decimal(item.exciseAmount) : null,
            lineTotalAmount: item.lineTotalAmount ? new Prisma.Decimal(item.lineTotalAmount) : null,
            countryCode: item.countryCode,
            countryName: item.countryName,
            customsDeclarationNumber: item.customsDeclarationNumber,
            rawRowText: item.rawRowText,
          })),
        },
      },
      include: {
        supplier: true,
        recipient: true,
        lineItems: {
          orderBy: { lineNo: "asc" },
        },
      },
    });

    return document;
  });
};

export const ingestInvoiceDocument = async ({
  documentId,
  rawText,
  parsed,
  parserVersion = "invoice-ua-v1",
  contour = "UA",
  resolvedParties,
}: {
  documentId: number;
  rawText: string;
  parsed: ParsedVatInvoice;
  parserVersion?: string;
  contour?: DocumentContour;
  resolvedParties?: ResolvedParties;
}) =>
  ingestVatInvoice({
    documentId,
    rawText,
    contour,
    resolvedParties,
    parserOverride: {
      parserVersion,
      lookupLocale: contour === "RU" ? "ru-RU" : "uk-UA",
      parse: () => parsed,
      parsePublicationIssueDescription:
        contour === "RU"
          ? parsePublicationIssueDescriptionRuV1
          : parsePublicationIssueDescriptionUaV1,
    },
  });

const getCurrencyByContour = (contour: DocumentContour): string =>
  contour === "RU" ? "RUB" : "UAH";
