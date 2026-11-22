import Decimal from "decimal.js";
import { z } from "zod";

import type { InferredInvoiceField } from "@/lib/pdf/types";
import { parseDocumentDate } from "./date";
import { type DraftMissingField, draftNumberFields } from "./ocr-draft";

const ExactDecimal = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
type Translate = (key: string) => string;
const normalizedNumber = (value: string) => value.replace(/\s/gu, "").replace(",", ".");

/** Ordinary UA invoices can print VAT only in the footer, leaving net amounts on each row. */
export const usesDocumentLevelVat = (input: {
  contour: "RU" | "UA";
  documentTypeId: 1 | 2;
  lineItems: readonly { lineBaseAmount: string; lineVatAmount: string; lineTotalAmount: string }[];
}): boolean =>
  input.contour === "UA" &&
  input.documentTypeId === 2 &&
  input.lineItems.length > 0 &&
  input.lineItems.every(
    (line) =>
      new ExactDecimal(normalizedNumber(line.lineVatAmount)).isZero() &&
      new ExactDecimal(normalizedNumber(line.lineTotalAmount)).eq(
        normalizedNumber(line.lineBaseAmount),
      ),
  );

export const reviewDate = (value: string): Date => {
  const [year, month, day] = value.split("-");
  return parseDocumentDate(`${day}.${month}.${year}`);
};

export const hasIncompleteReviewRows = (input: {
  lineItems: readonly ({ description: string } & Record<
    (typeof draftNumberFields)[number],
    string
  >)[];
}): boolean =>
  input.lineItems.some(
    (row) => !row.description.trim() || draftNumberFields.some((field) => !row[field].trim()),
  );

export const createDocumentReviewSchema = (t: Translate) => {
  const number = (whole: number, decimals: number, allowMissing = false) =>
    z
      .string()
      .transform(normalizedNumber)
      .pipe(
        z
          .string()
          .regex(
            new RegExp(
              `^${allowMissing ? "(?:" : ""}\\d{1,${whole}}(?:\\.\\d{1,${decimals}})?${allowMissing ? ")?" : ""}$`,
            ),
            t("invalidNumber"),
          ),
      );
  const money = number(13, 2);
  const schema = z.object({
    documentId: z.number().int().positive(),
    expectedUpdatedAt: z.string().datetime(),
    intent: z.enum(["draft", "confirm"]),
    documentTypeId: z.union([z.literal(1), z.literal(2)]),
    contour: z.enum(["RU", "UA"]),
    documentType: z.string().trim().max(160, t("tooLong")),
    documentNumber: z.string().trim().min(1, t("required")).max(120, t("tooLong")),
    documentDate: z.string().refine((value) => {
      try {
        return /^\d{4}-\d{2}-\d{2}$/u.test(value) && Boolean(reviewDate(value));
      } catch {
        return false;
      }
    }, t("invalidDate")),
    supplierId: z
      .number({ error: t("required") })
      .int()
      .positive(t("required")),
    recipientId: z
      .number({ error: t("required") })
      .int()
      .positive(t("required")),
    baseAmount: money,
    vatAmount: money,
    totalAmount: money,
    lineItems: z
      .array(
        z.object({
          id: z.number().int().positive().nullable(),
          draftKey: z.string().min(1, t("invalidRows")).max(100, t("invalidRows")).optional(),
          description: z.string().trim().max(4000, t("tooLong")),
          unitName: z.string().trim().max(40, t("tooLong")),
          quantity: number(12, 3, true),
          unitPrice: number(13, 2, true),
          vatRate: z
            .string()
            .trim()
            .refine(
              (value) => value === "" || /^(?:\d{1,2}(?:[.,]\d{1,2})?|100)(?:\s*%)?$/u.test(value),
              t("invalidNumber"),
            ),
          lineBaseAmount: number(13, 2, true),
          lineVatAmount: number(13, 2, true),
          lineTotalAmount: number(13, 2, true),
        }),
      )
      .max(500, t("tooManyRows")),
  });
  return schema.superRefine((input, context) => {
    const ids = input.lineItems.flatMap((line) => (line.id === null ? [] : [line.id]));
    if (new Set(ids).size !== ids.length)
      context.addIssue({ code: "custom", path: ["lineItems"], message: t("invalidRows") });
    const keys = input.lineItems.flatMap((line) => (line.draftKey ? [line.draftKey] : []));
    if (new Set(keys).size !== keys.length)
      context.addIssue({ code: "custom", path: ["lineItems"], message: t("invalidRows") });
    if (!schema.safeParse(input).success || input.intent !== "confirm") return;
    if (hasIncompleteReviewRows(input)) {
      for (const [index, row] of input.lineItems.entries())
        for (const field of ["description", ...draftNumberFields] as const)
          if (!row[field].trim())
            context.addIssue({
              code: "custom",
              path: ["lineItems", index, field],
              message: t("required"),
            });
      return;
    }
    if (!input.lineItems.length)
      context.addIssue({ code: "custom", path: ["lineItems"], message: t("missingRows") });
    const differs = (left: Decimal, right: Decimal) => left.minus(right).abs().gt("0.01");
    let base = new ExactDecimal(0);
    let vat = new ExactDecimal(0);
    let total = new ExactDecimal(0);
    for (const [index, line] of input.lineItems.entries()) {
      if (new ExactDecimal(line.quantity).lte(0))
        context.addIssue({
          code: "custom",
          path: ["lineItems", index, "quantity"],
          message: t("positiveQuantity"),
        });
      const lineBase = new ExactDecimal(line.lineBaseAmount);
      const lineVat = new ExactDecimal(line.lineVatAmount);
      const lineTotal = new ExactDecimal(line.lineTotalAmount);
      if (differs(lineBase.plus(lineVat), lineTotal))
        context.addIssue({
          code: "custom",
          path: ["lineItems", index, "lineTotalAmount"],
          message: t("rowTotalsMismatch"),
        });
      base = base.plus(lineBase);
      vat = vat.plus(lineVat);
      total = total.plus(lineTotal);
    }
    if (usesDocumentLevelVat(input)) {
      vat = new ExactDecimal(input.vatAmount);
      total = base.plus(vat);
    }
    for (const [key, sum] of [
      ["baseAmount", base],
      ["vatAmount", vat],
      ["totalAmount", total],
    ] as const) {
      if (differs(sum, new ExactDecimal(input[key])))
        context.addIssue({ code: "custom", path: [key], message: t("totalsMismatch") });
    }
    if (
      differs(
        new ExactDecimal(input.baseAmount).plus(input.vatAmount),
        new ExactDecimal(input.totalAmount),
      )
    )
      context.addIssue({
        code: "custom",
        path: ["totalAmount"],
        message: t("documentTotalsMismatch"),
      });
  });
};

export type DocumentReviewValues = z.input<ReturnType<typeof createDocumentReviewSchema>>;
export type ValidatedDocumentReview = z.output<ReturnType<typeof createDocumentReviewSchema>>;
export type ReviewPartyOption = { id: number; name: string; taxId: string };
export type DocumentReviewData = {
  values: DocumentReviewValues;
  sourceFileName: string;
  hasSource: boolean;
  reviewRequired: boolean;
  isCurrent: boolean;
  sourceRows?: Record<
    string,
    {
      sourceLineNo: number | null;
      rawRowText: string;
      missingFields: DraftMissingField[];
      inferredFields?: InferredInvoiceField[];
    }
  >;
};
