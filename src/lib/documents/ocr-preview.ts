import { z } from "zod";

import type { ParsedIncompleteLineItem, ParsedVatInvoice } from "@/lib/pdf/types";

// Leave room for the multipart envelope under the 10 MB Server Action limit.
export const ocrPreviewMaxBytes = 9 * 1024 * 1024;

export const ocrPreviewSchema = z.object({
  file: z
    .instanceof(File, { message: "missingFile" })
    .refine((file) => file.size > 0, "missingFile")
    .refine((file) => file.size <= ocrPreviewMaxBytes, "fileTooLarge"),
});

export type OcrPreviewError =
  | "missingSession"
  | "missingFile"
  | "fileTooLarge"
  | "invalidInput"
  | "unsupportedFile"
  | "ocrUnavailable"
  | "ocrFailed";

export type OcrPreviewResult =
  | { errorKey: OcrPreviewError; pages?: never; documents?: never }
  | {
      errorKey: null;
      pages: { pageNumber: number; text: string; warnings: string[] }[];
      documents: {
        pages: number[];
        parsed: Omit<ParsedVatInvoice, "rawText"> | null;
        observedRows?: ParsedIncompleteLineItem[];
      }[];
    };
