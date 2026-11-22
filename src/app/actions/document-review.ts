"use server";

import { getTranslations } from "next-intl/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { Prisma } from "@/generated/prisma/client";
import { routing } from "@/i18n/routing";
import { DocumentReviewError, saveDocumentReview } from "@/lib/documents/review";
import {
  type DocumentReviewValues,
  createDocumentReviewSchema,
} from "@/lib/documents/review-schema";
import {
  autoMatchTaxInvoice,
  rematchUncoveredTaxInvoicesForInvoice,
} from "@/lib/documents/tax-coverage";
import { prisma } from "@/lib/prisma";
import { appAction } from "@/utils/appAction";

export type SaveDocumentReviewResult = {
  errorKey:
    | "missingSession"
    | "forbidden"
    | "invalidInput"
    | "notFound"
    | "historicalVersion"
    | "staleDocument"
    | "invalidRows"
    | "invalidParty"
    | "duplicateIdentity"
    | "saveFailed"
    | null;
  fieldErrors?: Record<string, string>;
  updatedAt?: string;
  lineIds?: Array<number | null>;
  draftKeys?: string[];
};

export const updateDocumentReview = appAction<
  { locale: string; values: DocumentReviewValues },
  { locale: "ru" | "uk" | "en"; values?: unknown },
  SaveDocumentReviewResult
>(
  async ({ locale, values }, { user }) => {
    const account = await prisma.user.findUnique({
      where: { id: user?.id ?? 0 },
      select: { id: true, role: true },
    });
    if (!account) return { errorKey: "missingSession" };
    if (account.role !== "ADMIN" && account.role !== "OPERATOR") return { errorKey: "forbidden" };
    const t = await getTranslations({ locale, namespace: "DocumentReview.validation" });
    const parsed = createDocumentReviewSchema((key) => t(key)).safeParse(values);
    if (!parsed.success)
      return {
        errorKey: "invalidInput",
        fieldErrors: Object.fromEntries(
          parsed.error.issues.map((issue) => [issue.path.join("."), issue.message]),
        ),
      };
    try {
      const result = await saveDocumentReview(parsed.data);
      if (parsed.data.intent === "confirm") {
        // Corrections are already committed. A rematch failure must not report the save as failed.
        for (const id of result.taxIds) {
          try {
            await autoMatchTaxInvoice(id);
          } catch (error) {
            console.error("Could not rematch reviewed document", error);
          }
        }
        if (parsed.data.documentTypeId === 2) {
          try {
            await rematchUncoveredTaxInvoicesForInvoice(parsed.data.documentId);
          } catch (error) {
            console.error("Could not refresh reviewed invoice coverage", error);
          }
        }
      }
      for (const language of routing.locales) revalidatePath(`/${language}/dashboard`, "layout");
      return {
        errorKey: null,
        updatedAt: result.updatedAt,
        lineIds: result.lineIds,
        ...("draftKeys" in result ? { draftKeys: result.draftKeys } : {}),
      };
    } catch (error) {
      if (error instanceof DocumentReviewError) return { errorKey: error.code };
      if (error instanceof Prisma.PrismaClientKnownRequestError) {
        if (error.code === "P2002") return { errorKey: "duplicateIdentity" };
        if (error.code === "P2034" || error.code === "P2025") return { errorKey: "staleDocument" };
      }
      console.error("Could not save document review", error);
      return { errorKey: "saveFailed" };
    }
  },
  {
    requireAuth: true,
    roles: ["ADMIN", "OPERATOR"],
    schema: z.object({ locale: z.enum(["ru", "uk", "en"]), values: z.unknown() }),
    onUnauthorized: () => ({ errorKey: "missingSession" }),
    onForbidden: () => ({ errorKey: "forbidden" }),
    onInvalidInput: () => ({ errorKey: "invalidInput" }),
  },
);
