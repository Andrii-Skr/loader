"use server";

import { type OcrPreviewResult, ocrPreviewSchema } from "@/lib/documents/ocr-preview";
import { invoiceOcrEnabled } from "@/lib/pdf/ocr-config";
import { detectAndParseDocument } from "@/lib/pdf/registry";
import { RustOcrError, recognizeRustOcr } from "@/lib/pdf/rust-ocr";
import { completeScannedPaymentRows, readScannedInvoiceRows } from "@/lib/pdf/scanned-invoice-rows";
import { enrichScannedPublications } from "@/lib/pdf/scanned-publications";
import { groupRustInvoicePages } from "@/lib/pdf/split-invoices";
import { abortAction, appFormDataAction, continueAction } from "@/utils/appAction";

export const previewRustOcr = appFormDataAction<{ file: File }, { file: File }, OcrPreviewResult>(
  async ({ file }) => {
    if (!invoiceOcrEnabled) return { errorKey: "ocrUnavailable" };
    try {
      const pages = await recognizeRustOcr(file);
      const groups = groupRustInvoicePages(pages.map((page) => page.text));
      const documents = await Promise.all(
        groups.map(async (group) => {
          try {
            const { parsed, contour, documentTypeId } = detectAndParseDocument(group.text);
            const scanned =
              contour === "RU" && documentTypeId === 2
                ? completeScannedPaymentRows(parsed)
                : parsed;
            const { rawText: _, ...fields } = await enrichScannedPublications(scanned, contour);
            return {
              pages: group.pageNumbers,
              parsed: {
                ...fields,
                reviewRequired: fields.reviewRequired || !!group.reviewRequired,
              },
            };
          } catch {
            const observedRows = readScannedInvoiceRows(group.text);
            return {
              pages: group.pageNumbers,
              parsed: null,
              ...(observedRows.length ? { observedRows } : {}),
            };
          }
        }),
      );
      return {
        errorKey: null,
        pages: pages.map(({ pageNumber, rawText, warnings }) => ({
          pageNumber,
          text: rawText,
          warnings,
        })),
        documents,
      };
    } catch (error) {
      return { errorKey: error instanceof RustOcrError ? error.code : "ocrFailed" };
    }
  },
  {
    requireAuth: true,
    onUnauthorized: () => ({ errorKey: "missingSession" }),
    prepareInput: (data) => {
      const files = data.getAll("file");
      if (files.length > 1) return abortAction({ errorKey: "invalidInput" });
      const result = ocrPreviewSchema.safeParse({ file: files[0] });
      if (result.success) return continueAction(result.data);
      const error = result.error.issues[0]?.message;
      return abortAction({ errorKey: error === "fileTooLarge" ? error : "missingFile" });
    },
  },
);
