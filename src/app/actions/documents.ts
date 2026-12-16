"use server";

import { createHash } from "node:crypto";
import { readFile, unlink } from "node:fs/promises";
import { revalidatePath } from "next/cache";

import { Prisma } from "@/generated/prisma/client";
import { z } from "zod";

import { DocumentStatus } from "@/generated/prisma/client";
import { type AppLocale, routing } from "@/i18n/routing";
import { InvalidDocumentDateError, parseDocumentDate } from "@/lib/documents/date";
import { type OcrDraft, createOcrDraft } from "@/lib/documents/ocr-draft";
import { copyDocumentIssueMappings, selectInvoiceDocumentVersion } from "@/lib/documents/revisions";
import {
  autoMatchTaxInvoice,
  deleteDocumentWithCoverageRefresh,
  rematchUncoveredTaxInvoicesForInvoice,
  retireDocumentForNewVersion,
} from "@/lib/documents/tax-coverage";
import { saveUploadedFile } from "@/lib/files/save-upload";
import { PdfExtractionError, extractVisiblePdfText } from "@/lib/pdf/extract-pdf-text";
import { parseLandpressXls } from "@/lib/pdf/invoice-document-parser";
import {
  UnsupportedRuInvoiceXlsError,
  getRuInvoiceIdentity,
  parseRuInvoiceXls,
} from "@/lib/pdf/invoice-ru";
import {
  type DocumentContour,
  InvoiceDetectionError,
  detectAndParseDocument,
} from "@/lib/pdf/parser";
import { ingestInvoiceDocument, ingestVatInvoice } from "@/lib/pdf/persist";
import { completeScannedPaymentRows, readScannedInvoiceRows } from "@/lib/pdf/scanned-invoice-rows";
import { enrichScannedPublications } from "@/lib/pdf/scanned-publications";
import { type PreparedInvoiceFile, prepareInvoiceFiles } from "@/lib/pdf/split-invoices";
import type { ParsedVatInvoice } from "@/lib/pdf/types";
import { prisma } from "@/lib/prisma";
import { abortAction, appAction, appFormDataAction } from "@/utils/appAction";

import {
  type PartyChoices,
  type PartySelection,
  maxPartyRetryGroups,
  partyChoicesSchema,
} from "@/lib/counterparties/schema";
import {
  PartyResolutionError,
  PartySelectionRequired,
  resolveCounterparties,
} from "@/lib/counterparties/service";

const sourcePagesSchema = z
  .array(z.number().int().positive())
  .min(1)
  .max(1000)
  .refine((pages) => pages.every((page, index) => index === 0 || page > pages[index - 1]));

const uploadDocumentsSchema = z.object({
  files: z.array(z.instanceof(File)),
  extractedText: z.string().optional(),
  partyChoices: partyChoicesSchema.optional(),
  sourcePages: sourcePagesSchema.optional(),
  retrySourcePages: z.array(sourcePagesSchema).min(1).max(maxPartyRetryGroups).optional(),
});

export type UploadInvoiceActionResult = {
  errorKey: "missingSession" | "missingPdf" | "invalidInput" | "staleSession" | null;
  successCount: number;
  failedCount: number;
  duplicateCount: number;
  replacementCount: number;
  results: Array<{
    fileName: string;
    sourceFileName?: string;
    sourcePages?: number[];
    errorKey:
      | "partySelectionRequired"
      | "partyResolutionFailed"
      | "duplicateDocument"
      | "documentContourAmbiguous"
      | "documentContourUnknown"
      | "multipleInvoicesInFile"
      | "parseFailed"
      | "invalidDocumentDate"
      | "pdfReadFailed"
      | "pdfHasNoTextLayer"
      | "pdfOcrFailed"
      | "pdfOcrUnavailable"
      | null;
    partySelection?: PartySelection;
    reviewRequired?: true;
    detail?: string | null;
    replacedDocumentId?: number | null;
    replacedDocumentName?: string | null;
    replacedRevision?: number | null;
    revision?: number | null;
    versionSelection?: {
      previous: InvoiceVersionSummary;
      uploaded: InvoiceVersionSummary;
    } | null;
  }>;
};

export type InvoiceVersionSummary = {
  id: number;
  sourceFileName: string;
  documentNumber: string | null;
  documentDate: string | null;
  supplierName: string | null;
  recipientName: string | null;
  totalAmount: string | null;
  currency: string;
  revision: number;
};

export type DeleteDocumentActionResult = {
  errorKey: "missingSession" | "forbidden" | "invalidInput" | "notFound" | "deleteFailed" | null;
  success: boolean;
};

export type ConfirmTaxCoverageActionResult = {
  errorKey: "missingSession" | "invalidInput" | "assignmentFailed" | null;
};

export type SelectInvoiceVersionActionResult = {
  errorKey: "missingSession" | "invalidInput" | "selectionFailed" | null;
};

const deleteDocumentSchema = z.object({
  documentId: z.number().int().positive(),
  locale: z.string(),
});

const confirmTaxCoverageSchema = z.object({
  taxInvoiceDocumentId: z.number().int().positive(),
  invoiceDocumentId: z.number().int().positive(),
  locale: z.string(),
});

const selectInvoiceVersionSchema = z.object({
  documentId: z.number().int().positive(),
  locale: z.string(),
});

export const uploadDocuments = appFormDataAction<
  {
    files: File[];
    extractedText: string;
    sourcePages?: number[];
    retrySourcePages?: number[][];
    partyChoices?: PartyChoices;
  },
  z.infer<typeof uploadDocumentsSchema>,
  UploadInvoiceActionResult
>(
  async (parsedInput, { user }) => {
    if (!user?.id) {
      return emptyUploadResult("missingSession");
    }

    const existingUser = await prisma.user.findUnique({
      where: { id: user.id },
      select: { id: true },
    });

    if (!existingUser) {
      return emptyUploadResult("staleSession");
    }

    const results: UploadInvoiceActionResult["results"] = [];

    for (const file of parsedInput.files) {
      results.push(
        ...(await uploadDocumentFile({
          file,
          extractedText: parsedInput.extractedText?.trim() || null,
          uploadedById: existingUser.id,
          partyChoices: parsedInput.partyChoices,
          sourcePages: parsedInput.sourcePages,
          retrySourcePages: parsedInput.retrySourcePages,
        })),
      );
    }

    revalidatePath("/ru/dashboard");
    revalidatePath("/uk/dashboard");
    revalidatePath("/en/dashboard");

    return {
      errorKey: null,
      successCount: results.filter((item) => item.errorKey === null).length,
      failedCount: results.filter(
        (item) =>
          item.errorKey &&
          item.errorKey !== "duplicateDocument" &&
          item.errorKey !== "partySelectionRequired",
      ).length,
      duplicateCount: results.filter((item) => item.errorKey === "duplicateDocument").length,
      replacementCount: results.filter((item) => Number.isInteger(item.replacedDocumentId)).length,
      results,
    };
  },
  {
    requireAuth: true,
    prepareInput: (formData) => {
      const files = formData
        .getAll("document")
        .filter((value): value is File => value instanceof File && value.size > 0);
      const legacyPdfFiles = formData
        .getAll("pdf")
        .filter((value): value is File => value instanceof File && value.size > 0);
      const selectedFiles = files.length > 0 ? files : legacyPdfFiles;

      if (selectedFiles.length === 0) {
        return abortAction(emptyUploadResult("missingPdf"));
      }

      let partyChoices: unknown;
      let sourcePages: unknown;
      let retrySourcePages: unknown;
      try {
        const rawPages = formData.get("sourcePages");
        sourcePages = rawPages ? JSON.parse(String(rawPages)) : undefined;
        const rawRetryPages = formData.get("retrySourcePages");
        retrySourcePages = rawRetryPages ? JSON.parse(String(rawRetryPages)) : undefined;
        const raw = formData.get("partyChoices");
        partyChoices = raw ? JSON.parse(String(raw)) : undefined;
      } catch {
        return abortAction(emptyUploadResult("invalidInput"));
      }
      if ((partyChoices || sourcePages || retrySourcePages) && selectedFiles.length !== 1)
        return abortAction(emptyUploadResult("invalidInput"));
      const choiceResult = partyChoicesSchema.optional().safeParse(partyChoices);
      if (!choiceResult.success) return abortAction(emptyUploadResult("invalidInput"));
      const pagesResult = uploadDocumentsSchema.shape.sourcePages.safeParse(sourcePages);
      if (!pagesResult.success) return abortAction(emptyUploadResult("invalidInput"));
      const retryResult = uploadDocumentsSchema.shape.retrySourcePages.safeParse(retrySourcePages);
      if (!retryResult.success) return abortAction(emptyUploadResult("invalidInput"));
      if (retryResult.data) {
        if (!pagesResult.data || !(choiceResult.data?.supplier || choiceResult.data?.recipient))
          return abortAction(emptyUploadResult("invalidInput"));
        const pages = [...pagesResult.data, ...retryResult.data.flat()];
        if (new Set(pages).size !== pages.length)
          return abortAction(emptyUploadResult("invalidInput"));
      }
      return {
        ok: true,
        value: {
          partyChoices: choiceResult.data,
          sourcePages: pagesResult.data,
          retrySourcePages: retryResult.data,
          files: selectedFiles,
          extractedText: String(formData.get("extractedText") ?? ""),
        },
      };
    },
    schema: uploadDocumentsSchema,
    onUnauthorized: () => emptyUploadResult("missingSession"),
    onInvalidInput: () => emptyUploadResult("invalidInput"),
  },
);

export const uploadInvoice = uploadDocuments;

export const confirmTaxInvoiceCoverage = async ({
  taxInvoiceDocumentId,
  invoiceDocumentId,
  locale,
}: z.input<typeof confirmTaxCoverageSchema>): Promise<ConfirmTaxCoverageActionResult> =>
  appAction<
    z.input<typeof confirmTaxCoverageSchema>,
    z.infer<typeof confirmTaxCoverageSchema>,
    ConfirmTaxCoverageActionResult
  >(
    async (parsedInput) => {
      if (!routing.locales.includes(parsedInput.locale as AppLocale)) {
        return { errorKey: "invalidInput" };
      }

      try {
        const { assignTaxInvoiceCoverage } = await import("@/lib/documents/tax-coverage");
        await assignTaxInvoiceCoverage({
          taxInvoiceDocumentId: parsedInput.taxInvoiceDocumentId,
          invoiceDocumentId: parsedInput.invoiceDocumentId,
          isAutomatic: false,
        });
        revalidatePath(`/${parsedInput.locale}/dashboard`);
        revalidatePath(`/${parsedInput.locale}/dashboard/tax-coverage`);
        return { errorKey: null };
      } catch {
        return { errorKey: "assignmentFailed" };
      }
    },
    {
      requireAuth: true,
      schema: confirmTaxCoverageSchema,
      onUnauthorized: () => ({ errorKey: "missingSession" }),
      onInvalidInput: () => ({ errorKey: "invalidInput" }),
    },
  )({ taxInvoiceDocumentId, invoiceDocumentId, locale });

export const selectInvoiceVersion = async ({
  documentId,
  locale,
}: z.input<typeof selectInvoiceVersionSchema>): Promise<SelectInvoiceVersionActionResult> =>
  appAction<
    z.input<typeof selectInvoiceVersionSchema>,
    z.infer<typeof selectInvoiceVersionSchema>,
    SelectInvoiceVersionActionResult
  >(
    async (parsedInput) => {
      if (!routing.locales.includes(parsedInput.locale as AppLocale)) {
        return { errorKey: "invalidInput" };
      }

      try {
        const { taxInvoiceDocumentIds } = await selectInvoiceDocumentVersion({
          documentId: parsedInput.documentId,
        });
        for (const taxInvoiceDocumentId of taxInvoiceDocumentIds) {
          try {
            await autoMatchTaxInvoice(taxInvoiceDocumentId);
          } catch (error) {
            console.error("Could not rematch tax invoice after version selection", error);
          }
        }
        revalidatePath(`/${parsedInput.locale}/dashboard`);
        revalidatePath(`/${parsedInput.locale}/dashboard/documents/${parsedInput.documentId}`);
        return { errorKey: null };
      } catch {
        return { errorKey: "selectionFailed" };
      }
    },
    {
      requireAuth: true,
      schema: selectInvoiceVersionSchema,
      onUnauthorized: () => ({ errorKey: "missingSession" }),
      onInvalidInput: () => ({ errorKey: "invalidInput" }),
    },
  )({ documentId, locale });

export const deleteDocument = async ({
  documentId,
  locale,
}: {
  documentId: number;
  locale: string;
}): Promise<DeleteDocumentActionResult> =>
  appAction<
    z.input<typeof deleteDocumentSchema>,
    z.infer<typeof deleteDocumentSchema>,
    DeleteDocumentActionResult
  >(
    async (parsedInput) => {
      if (!routing.locales.includes(parsedInput.locale as AppLocale)) {
        return { errorKey: "invalidInput", success: false };
      }

      try {
        const document = await prisma.document.findUnique({
          where: { id: parsedInput.documentId },
          select: {
            id: true,
            documentTypeId: true,
          },
        });

        if (!document) {
          return { errorKey: "notFound", success: false };
        }

        const sourceFilePaths = await deleteDocumentWithCoverageRefresh({
          documentId: document.id,
          documentTypeId: document.documentTypeId,
        });

        for (const sourceFilePath of sourceFilePaths) {
          await deleteUploadedFile(sourceFilePath);
        }

        revalidatePath(`/${parsedInput.locale}/dashboard`);
        revalidatePath(`/${parsedInput.locale}/dashboard/documents/${document.id}`);

        return { errorKey: null, success: true };
      } catch {
        return { errorKey: "deleteFailed", success: false };
      }
    },
    {
      requireAuth: true,
      schema: deleteDocumentSchema,
      onUnauthorized: () => ({ errorKey: "missingSession", success: false }),
      onInvalidInput: () => ({ errorKey: "invalidInput", success: false }),
    },
  )({ documentId, locale });

const emptyUploadResult = (
  errorKey: UploadInvoiceActionResult["errorKey"],
): UploadInvoiceActionResult => ({
  errorKey,
  successCount: 0,
  failedCount: 0,
  duplicateCount: 0,
  replacementCount: 0,
  results: [],
});

const uploadDocumentFile = async (input: {
  file: File;
  extractedText: string | null;
  uploadedById: number;
  partyChoices?: PartyChoices;
  sourcePages?: number[];
  retrySourcePages?: number[][];
}): Promise<UploadInvoiceActionResult["results"]> => {
  let prepared: Awaited<ReturnType<typeof prepareInvoiceFiles>>;
  const retryGroups =
    input.sourcePages && input.retrySourcePages
      ? [input.sourcePages, ...input.retrySourcePages]
      : null;
  const invalidPages = () => [{ fileName: input.file.name, errorKey: "pdfReadFailed" as const }];
  try {
    prepared = await prepareInvoiceFiles(input.file, retryGroups ? undefined : input.sourcePages);
  } catch (extractionError) {
    if (extractionError instanceof PdfExtractionError) {
      return [
        {
          fileName: input.file.name,
          errorKey: extractionError.code,
          detail: extractionError.detail ?? null,
        },
      ];
    }
    return [await uploadSingleDocument({ ...input, extractionError })];
  }
  if (!prepared) return retryGroups ? invalidPages() : [await uploadSingleDocument(input)];
  if (retryGroups) {
    const byPages = new Map(prepared.map((part) => [part.sourcePages?.join(","), part]));
    const selected: typeof prepared = [];
    for (const pages of retryGroups) {
      const part = byPages.get(pages.join(","));
      if (!part) return invalidPages();
      selected.push(part);
    }
    prepared = selected;
  } else if (prepared.length > 1 && input.partyChoices) {
    return invalidPages();
  }
  const results: UploadInvoiceActionResult["results"] = [];
  for (const [index, part] of prepared.entries()) {
    const result = await uploadSingleDocument({
      ...input,
      file: part.file,
      extractedText: part.extractedText,
      forceReview: part.reviewRequired,
      ocrEngine: part.ocrEngine,
      // Other invoices use ordinary matching after the confirmed choice has been saved.
      partyChoices: !retryGroups || index === 0 ? input.partyChoices : undefined,
    });
    results.push({ ...result, sourceFileName: input.file.name, sourcePages: part.sourcePages });
    if (retryGroups && index === 0 && result.errorKey && result.errorKey !== "duplicateDocument")
      break;
  }
  return results;
};

const uploadSingleDocument = async ({
  file,
  extractedText,
  uploadedById,
  partyChoices,
  extractionError,
  forceReview = false,
  ocrEngine,
}: {
  file: File;
  extractedText: string | null;
  uploadedById: number;
  partyChoices?: PartyChoices;
  extractionError?: unknown;
  forceReview?: boolean;
  ocrEngine?: PreparedInvoiceFile["ocrEngine"];
}) => {
  const rustOcr = ocrEngine === "rust";
  const textPdf = ocrEngine === "text";
  const sourceFilePath = await saveUploadedFile(file);
  let createdId: number | null = null;
  let contentHash: string | null = null;
  let resolvedText: string | null = extractedText;

  try {
    if (extractionError) throw extractionError;
    const fileBytes = await readFile(sourceFilePath);
    const isPdfContent = fileBytes.subarray(0, 4).toString("ascii") === "%PDF";
    const isXls =
      ocrEngine === undefined &&
      file.name.toLocaleLowerCase("en-US").endsWith(".xls") &&
      !isPdfContent;
    const hash = createHash("sha256").update(fileBytes).digest("hex");
    contentHash = hash;
    const existingContent = await prisma.document.findFirst({
      where: {
        contentHash: hash,
        extractionStatus: { not: DocumentStatus.FAILED },
      },
      select: { id: true, isCurrent: true },
      ...(rustOcr || textPdf ? { orderBy: { isCurrent: "desc" as const } } : {}),
    });
    if ((rustOcr || textPdf) && existingContent?.isCurrent) {
      throw new DuplicateDocumentError("Duplicate document");
    }

    let detectedDocument: {
      contour: DocumentContour;
      parserVersion: string;
      documentTypeId: 1 | 2;
      parsed: ParsedVatInvoice;
    };

    let documentDate: Date;
    if (rustOcr) {
      const ocrText = extractedText ?? "";
      resolvedText = ocrText;
      try {
        detectedDocument = detectAndParseDocument(ocrText);
        documentDate = parseDocumentDate(detectedDocument.parsed.documentDate);
      } catch {
        const observedRows = readScannedInvoiceRows(ocrText);
        const identity = observedRows.length ? getRuInvoiceIdentity(ocrText) : null;
        const [number, date] = identity?.split(":") ?? [];
        const rows = date
          ? (
              await enrichScannedPublications(
                { documentDate: date, lineItems: [], incompleteLineItems: observedRows },
                "RU",
              )
            ).incompleteLineItems
          : observedRows;
        await saveUnparsedRustDocument({
          sourceFileName: file.name,
          sourceFilePath,
          uploadedById,
          contentHash,
          rawText: ocrText,
          ...(rows.length ? { ocrDraft: createOcrDraft(rows) } : {}),
          ...(number && date
            ? {
                headers: {
                  documentTypeId: 2,
                  documentContour: "RU",
                  documentNumber: number,
                  documentDate: parseDocumentDate(date),
                  currency: "RUB",
                },
              }
            : {}),
        });
        return { fileName: file.name, errorKey: null, detail: null, reviewRequired: true as const };
      }
    } else if (isXls) {
      // Only fall back on layout detection errors; invalid dates must propagate.
      try {
        detectedDocument = {
          contour: "RU",
          parserVersion: "invoice-ru-xls-v1",
          documentTypeId: 2,
          parsed: parseRuInvoiceXls(fileBytes),
        };
      } catch (error) {
        if (!(error instanceof UnsupportedRuInvoiceXlsError)) throw error;
        detectedDocument = {
          contour: "UA",
          parserVersion: "invoice-ua-xls-landpress-v1",
          documentTypeId: 2,
          parsed: parseLandpressXls(fileBytes),
        };
      }
      documentDate = parseDocumentDate(detectedDocument.parsed.documentDate);
    } else {
      resolvedText = extractedText || (await extractVisiblePdfText(sourceFilePath));
      detectedDocument = textPdf
        ? detectAndParseDocument(resolvedText, { visiblePdfText: true })
        : detectAndParseDocument(resolvedText);
      documentDate = parseDocumentDate(detectedDocument.parsed.documentDate);
    }

    const { contour, documentTypeId, parserVersion } = detectedDocument;
    // Extraction warnings are server-derived metadata, never a client-controlled override.
    const detected = detectedDocument.parsed;
    const scanned =
      rustOcr && contour === "RU" && documentTypeId === 2
        ? completeScannedPaymentRows(detected)
        : detected;
    const parsed = rustOcr
      ? await enrichScannedPublications({ ...scanned, reviewRequired: true }, contour)
      : forceReview
        ? { ...scanned, reviewRequired: true }
        : scanned;
    const resolvedParties = await (rustOcr
      ? resolveCounterparties(parsed, contour, partyChoices, { scanned: true })
      : resolveCounterparties(parsed, contour, partyChoices)
    ).catch(async (error: unknown) => {
      const rows = [...parsed.lineItems, ...(parsed.incompleteLineItems ?? [])];
      if (!rustOcr || !(error instanceof PartySelectionRequired) || !rows.length || partyChoices)
        throw error;
      const { supplier, recipient } = error.matched;
      await saveUnparsedRustDocument({
        sourceFileName: file.name,
        sourceFilePath,
        uploadedById,
        contentHash: hash,
        rawText: resolvedText ?? parsed.rawText,
        ocrDraft: createOcrDraft(rows, {
          ...(supplier ? { supplierId: supplier.id } : {}),
          ...(recipient ? { recipientId: recipient.id } : {}),
        }),
        headers: {
          documentTypeId,
          parserVersion,
          documentContour: contour,
          documentType: parsed.documentType,
          documentDate,
          documentNumber: parsed.documentNumber,
          currency: contour === "RU" ? "RUB" : "UAH",
          totalAmount: new Prisma.Decimal(parsed.totalAmount),
          vatAmount: parsed.vatAmount === null ? null : new Prisma.Decimal(parsed.vatAmount),
          baseAmount: parsed.baseAmount === null ? null : new Prisma.Decimal(parsed.baseAmount),
          ...(documentTypeId === 1 ? { taxCoverageStatus: "NO_CANDIDATES" } : {}),
        },
      });
      return null;
    });
    if (!resolvedParties)
      return { fileName: file.name, errorKey: null, detail: null, reviewRequired: true as const };
    const supplierTaxId = resolvedParties.supplier.taxId;
    const version = await getDocumentVersion({
      contour,
      documentDate,
      documentNumber: parsed.documentNumber,
      documentTypeId,
      supplierTaxId,
    });

    // An old file may be uploaded again only when there is no active version left
    // (for example, after a user deletes the current version). Otherwise it is a
    // duplicate of the history, not a new revision.
    if (existingContent && (existingContent.isCurrent || version.currentDocumentId !== null)) {
      throw new DuplicateDocumentError("Duplicate document");
    }

    if (
      documentTypeId === 2 &&
      version.currentDocumentId !== null &&
      (await hasEquivalentInvoiceContent({
        contour,
        parsed,
        supplierTaxId,
        recipientTaxId: resolvedParties.recipient.taxId,
      }))
    ) {
      throw new DuplicateDocumentError("Equivalent invoice content already exists");
    }

    const needsVersionSelection =
      (documentTypeId === 2 || rustOcr) && version.currentDocumentId !== null;
    const created = await prisma.document.create({
      data: {
        sourceFileName: file.name,
        sourceFilePath,
        uploadedById,
        documentTypeId,
        contentHash,
        revision: version.revision,
        supersedesId: version.supersedesId ?? undefined,
        isCurrent: version.currentDocumentId === null,
        extractionStatus: DocumentStatus.PENDING,
        ...(rustOcr && documentTypeId === 1 ? { taxCoverageStatus: "NO_CANDIDATES" } : {}),
      },
    });
    const createdDocumentId = created.id;
    createdId = createdDocumentId;

    if (documentTypeId === 1) {
      await ingestVatInvoice({
        documentId: createdDocumentId,
        contour,
        resolvedParties,
        rawText: resolvedText ?? "",
        ...(rustOcr ? { parsedInvoice: parsed } : {}),
        ...(rustOcr || forceReview ? { forceReview: true } : {}),
      });
      if (version.currentDocumentId !== null && !needsVersionSelection) {
        await retireDocumentForNewVersion({
          documentId: version.currentDocumentId,
          documentTypeId,
          newDocumentId: createdDocumentId,
        });
      }
      if (!rustOcr) {
        await autoMatchTaxInvoice(createdDocumentId).catch(async () => {
          await prisma.document.update({
            where: { id: createdDocumentId },
            data: { taxCoverageStatus: "NO_CANDIDATES" },
          });
        });
      }
    } else {
      await ingestInvoiceDocument({
        documentId: createdDocumentId,
        contour,
        rawText: resolvedText ?? parsed.rawText,
        parsed,
        parserVersion,
        resolvedParties,
      });
      if (version.supersedesId) {
        await copyDocumentIssueMappings({
          sourceDocumentId: version.supersedesId,
          targetDocumentId: createdDocumentId,
        });
      }
      if (!needsVersionSelection && !rustOcr) {
        await rematchUncoveredTaxInvoicesForInvoice(createdDocumentId).catch((error) => {
          console.error("Could not rematch uncovered tax invoices", error);
        });
      }
    }

    return {
      fileName: file.name,
      errorKey: null,
      detail: null,
      ...(rustOcr ? { reviewRequired: true as const } : {}),
      replacedDocumentId: rustOcr && needsVersionSelection ? null : version.supersedesId,
      replacedDocumentName: version.replacedDocumentName,
      replacedRevision: version.replacedRevision,
      revision: version.revision,
      versionSelection:
        needsVersionSelection && version.currentDocument
          ? {
              previous: toInvoiceVersionSummary(version.currentDocument),
              uploaded: {
                id: createdDocumentId,
                sourceFileName: file.name,
                documentNumber: parsed.documentNumber,
                documentDate: parsed.documentDate,
                supplierName: resolvedParties.supplier.name,
                recipientName: resolvedParties.recipient.name,
                totalAmount: parsed.totalAmount,
                currency: contour === "RU" ? "RUB" : "UAH",
                revision: version.revision,
              },
            }
          : null,
    };
  } catch (error) {
    if (error instanceof PartySelectionRequired || error instanceof PartyResolutionError) {
      await deleteUploadedFile(sourceFilePath);
      return {
        fileName: file.name,
        errorKey:
          error instanceof PartySelectionRequired
            ? ("partySelectionRequired" as const)
            : ("partyResolutionFailed" as const),
        partySelection:
          error instanceof PartySelectionRequired ? { questions: error.questions } : undefined,
        detail: error instanceof PartyResolutionError ? error.message : null,
      };
    }
    if (error instanceof PdfExtractionError) {
      await deleteUploadedFile(sourceFilePath);

      return {
        fileName: file.name,
        errorKey: error.code,
        detail: error.detail ?? null,
      };
    }

    if (error instanceof DuplicateDocumentError) {
      await deleteUploadedFile(sourceFilePath);

      return {
        fileName: file.name,
        errorKey: "duplicateDocument" as const,
        detail: null,
      };
    }

    if (error instanceof InvoiceDetectionError) {
      if (createdId === null) {
        const created = await prisma.document.create({
          data: {
            sourceFileName: file.name,
            sourceFilePath,
            uploadedById,
            documentTypeId: 2,
            parserVersion: "invoice-detector-v1",
            extractionStatus: DocumentStatus.NEEDS_REVIEW,
            reviewRequired: true,
            rawText: resolvedText,
            extractedAt: new Date(),
          },
        });
        createdId = created.id;
      } else {
        await prisma.document.update({
          where: { id: createdId },
          data: {
            parserVersion: "invoice-detector-v1",
            extractionStatus: DocumentStatus.NEEDS_REVIEW,
            reviewRequired: true,
            isCurrent: false,
            rawText: resolvedText,
            extractedAt: new Date(),
          },
        });
      }

      return {
        fileName: file.name,
        errorKey: error.code,
        detail: error.message,
      };
    }

    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      if (createdId !== null) {
        await prisma.document.delete({
          where: { id: createdId },
        });
      }
      await deleteUploadedFile(sourceFilePath);

      return {
        fileName: file.name,
        errorKey: "duplicateDocument" as const,
        detail: null,
      };
    }

    if (createdId !== null) {
      await prisma.document.update({
        where: { id: createdId },
        data: {
          extractionStatus: DocumentStatus.FAILED,
          reviewRequired: true,
          isCurrent: false,
        },
      });
    } else {
      const failedDocument = await prisma.document.create({
        data: {
          sourceFileName: file.name,
          sourceFilePath,
          uploadedById,
          documentTypeId: 2,
          contentHash: contentHash ?? undefined,
          extractionStatus: DocumentStatus.FAILED,
          reviewRequired: true,
        },
      });
      createdId = failedDocument.id;
    }

    return {
      fileName: file.name,
      errorKey:
        error instanceof InvalidDocumentDateError
          ? ("invalidDocumentDate" as const)
          : ("parseFailed" as const),
      detail:
        error instanceof InvalidDocumentDateError
          ? null
          : error instanceof Error
            ? error.message
            : null,
    };
  }
};

class DuplicateDocumentError extends Error {}

const saveUnparsedRustDocument = async ({
  headers,
  ...input
}: {
  sourceFileName: string;
  sourceFilePath: string;
  uploadedById: number;
  contentHash: string;
  rawText: string;
  ocrDraft?: OcrDraft;
  headers?: Pick<
    Prisma.DocumentUncheckedCreateInput,
    | "documentTypeId"
    | "parserVersion"
    | "documentContour"
    | "documentType"
    | "documentDate"
    | "documentNumber"
    | "currency"
    | "totalAmount"
    | "vatAmount"
    | "baseAmount"
    | "taxCoverageStatus"
  >;
}) => {
  // A draft has no invoice identity yet, so the revision unique key cannot guard this insert.
  for (let attempt = 1; ; attempt += 1) {
    try {
      await prisma.$transaction(
        async (tx) => {
          const duplicate = await tx.document.findFirst({
            where: {
              contentHash: input.contentHash,
              isCurrent: true,
              extractionStatus: { not: DocumentStatus.FAILED },
            },
            select: { id: true },
          });
          if (duplicate) throw new DuplicateDocumentError("Duplicate document");
          await tx.document.create({
            data: {
              ...input,
              documentTypeId: 2,
              parserVersion: "invoice-detector-v1",
              ...headers,
              extractionStatus: DocumentStatus.NEEDS_REVIEW,
              reviewRequired: true,
              extractedAt: new Date(),
            },
          });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
      return;
    } catch (error) {
      if (
        attempt >= 3 ||
        !(error instanceof Prisma.PrismaClientKnownRequestError) ||
        error.code !== "P2034"
      ) {
        throw error;
      }
    }
  }
};

const getDocumentVersion = async ({
  contour,
  documentDate,
  documentNumber,
  documentTypeId,
  supplierTaxId,
}: {
  contour: DocumentContour;
  documentDate: Date;
  documentNumber: string;
  documentTypeId: 1 | 2;
  supplierTaxId: string;
}) => {
  const existingSupplier = await prisma.supplier.findUnique({
    where: { taxId: supplierTaxId },
    select: { id: true },
  });

  if (!existingSupplier) {
    return {
      revision: 1,
      supersedesId: null,
      replacedDocumentName: null,
      replacedRevision: null,
      currentDocumentId: null,
      currentDocument: null,
    };
  }

  const previousDocument = await prisma.document.findFirst({
    where: {
      documentTypeId,
      documentContour: contour,
      documentNumber,
      documentDate,
      supplierId: existingSupplier.id,
    },
    select: versionDocumentSelect,
    orderBy: { revision: "desc" },
  });

  if (!previousDocument) {
    return {
      revision: 1,
      supersedesId: null,
      replacedDocumentName: null,
      replacedRevision: null,
      currentDocumentId: null,
      currentDocument: null,
    };
  }

  const currentDocument = previousDocument.isCurrent
    ? previousDocument
    : await prisma.document.findFirst({
        where: {
          documentTypeId,
          documentContour: contour,
          documentNumber,
          documentDate,
          supplierId: existingSupplier.id,
          isCurrent: true,
        },
        select: versionDocumentSelect,
        orderBy: { revision: "desc" },
      });

  return {
    revision: previousDocument.revision + 1,
    supersedesId: currentDocument?.id ?? previousDocument.id,
    replacedDocumentName: currentDocument?.sourceFileName ?? previousDocument.sourceFileName,
    replacedRevision: currentDocument?.revision ?? previousDocument.revision,
    currentDocumentId: currentDocument?.id ?? null,
    currentDocument,
  };
};

const versionDocumentSelect = {
  id: true,
  revision: true,
  sourceFileName: true,
  isCurrent: true,
  documentNumber: true,
  documentDate: true,
  totalAmount: true,
  currency: true,
  documentContour: true,
  supplier: { select: { name: true } },
  recipient: { select: { name: true } },
} as const;

const toInvoiceVersionSummary = (document: {
  id: number;
  sourceFileName: string;
  documentNumber: string | null;
  documentDate: Date | null;
  totalAmount: { toString(): string } | null;
  currency: string;
  documentContour: DocumentContour | null;
  revision: number;
  supplier: { name: string } | null;
  recipient: { name: string } | null;
}): InvoiceVersionSummary => ({
  id: document.id,
  sourceFileName: document.sourceFileName,
  documentNumber: document.documentNumber,
  documentDate: document.documentDate?.toISOString().slice(0, 10) ?? null,
  supplierName: document.supplier?.name ?? null,
  recipientName: document.recipient?.name ?? null,
  totalAmount: document.totalAmount?.toString() ?? null,
  currency: document.documentContour === "RU" ? "RUB" : document.currency,
  revision: document.revision,
});

const normalizeInvoiceText = (value: string | null) =>
  value?.trim().replace(/\s+/gu, " ").toLocaleLowerCase("uk-UA") ?? null;

const normalizeInvoiceNumber = (value: { toString(): string } | string | null) => {
  if (value === null) {
    return null;
  }

  return new Prisma.Decimal(value.toString()).toString();
};

const getParsedInvoiceLineSignature = (line: ParsedVatInvoice["lineItems"][number]) =>
  [
    normalizeInvoiceText(line.description),
    normalizeInvoiceNumber(line.quantity),
    normalizeInvoiceNumber(line.unitPrice),
    normalizeInvoiceText(line.vatRate),
    normalizeInvoiceNumber(line.lineBaseAmount),
    normalizeInvoiceNumber(line.lineVatAmount),
    normalizeInvoiceNumber(line.lineTotalAmount),
  ] as const;

const getStoredInvoiceLineSignature = (line: {
  description: string;
  quantity: { toString(): string };
  unitPrice: { toString(): string };
  vatRate: string | null;
  lineBaseAmount: { toString(): string };
  lineVatAmount: { toString(): string };
  lineTotalAmount: { toString(): string } | null;
}) =>
  [
    normalizeInvoiceText(line.description),
    normalizeInvoiceNumber(line.quantity),
    normalizeInvoiceNumber(line.unitPrice),
    normalizeInvoiceText(line.vatRate),
    normalizeInvoiceNumber(line.lineBaseAmount),
    normalizeInvoiceNumber(line.lineVatAmount),
    normalizeInvoiceNumber(line.lineTotalAmount),
  ] as const;

const hasEquivalentInvoiceContent = async ({
  contour,
  parsed,
  supplierTaxId,
  recipientTaxId,
}: {
  contour: DocumentContour;
  parsed: ParsedVatInvoice;
  supplierTaxId: string;
  recipientTaxId: string;
}) => {
  // Incomplete OCR snapshots are not equivalent merely because their typed row arrays are empty.
  if (parsed.incompleteLineItems?.length) return false;
  const supplier = await prisma.supplier.findUnique({
    where: { taxId: supplierTaxId },
    select: { id: true },
  });
  if (!supplier) {
    return false;
  }

  const candidates = await prisma.document.findMany({
    where: {
      documentTypeId: 2,
      extractionStatus: { not: DocumentStatus.FAILED },
      ocrDraft: { equals: Prisma.DbNull },
      documentContour: contour,
      documentNumber: parsed.documentNumber,
      documentDate: parseDocumentDate(parsed.documentDate),
      supplierId: supplier.id,
    },
    select: {
      totalAmount: true,
      recipient: { select: { name: true, taxId: true } },
      lineItems: {
        orderBy: { lineNo: "asc" },
        select: {
          description: true,
          quantity: true,
          unitPrice: true,
          vatRate: true,
          lineBaseAmount: true,
          lineVatAmount: true,
          lineTotalAmount: true,
        },
      },
    },
  });
  const parsedLineSignatures = parsed.lineItems.map(getParsedInvoiceLineSignature);

  return candidates.some((candidate) => {
    const sameRecipient = candidate.recipient?.taxId === recipientTaxId;
    const sameLines =
      candidate.lineItems.length === parsedLineSignatures.length &&
      candidate.lineItems.every(
        (line, index) =>
          JSON.stringify(getStoredInvoiceLineSignature(line)) ===
          JSON.stringify(parsedLineSignatures[index]),
      );

    return (
      sameRecipient &&
      normalizeInvoiceNumber(candidate.totalAmount) ===
        normalizeInvoiceNumber(parsed.totalAmount) &&
      sameLines
    );
  });
};

const deleteUploadedFile = async (filePath: string) => {
  await unlink(filePath).catch(() => undefined);
};
