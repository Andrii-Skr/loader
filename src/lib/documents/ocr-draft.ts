import type { ParsedIncompleteLineItem, ParsedLineItem } from "@/lib/pdf/types";
import Decimal from "decimal.js";
import { z } from "zod";

export const draftNumberFields = [
  "quantity",
  "unitPrice",
  "lineBaseAmount",
  "lineVatAmount",
  "lineTotalAmount",
] as const;
export type DraftMissingField = (typeof draftNumberFields)[number] | "description";
const money = z
  .string()
  .regex(/^\d{1,13}(?:\.\d{1,2})?$/u)
  .nullable();
export const ocrDraftRowSchema = z.object({
  rowKey: z.string().min(1).max(100),
  id: z.number().int().positive().nullable(),
  sourceLineNo: z.number().int().positive().nullable(),
  rawRowText: z.string().max(30000),
  inferredFields: z.array(z.enum(draftNumberFields)).optional(),
  values: z.object({
    description: z.string().max(4000),
    unitName: z.string().max(40),
    vatRate: z.string().max(40),
    quantity: z
      .string()
      .regex(/^\d{1,12}(?:\.\d{1,3})?$/u)
      .nullable(),
    unitPrice: money,
    lineBaseAmount: money,
    lineVatAmount: money,
    lineTotalAmount: money,
  }),
});
export const ocrDraftSchema = z
  .object({
    version: z.literal(1),
    rows: z.array(ocrDraftRowSchema).max(500),
    suggestedParties: z
      .object({
        supplierId: z.number().int().positive().optional(),
        recipientId: z.number().int().positive().optional(),
      })
      .optional(),
  })
  .superRefine((draft, context) => {
    if (new Set(draft.rows.map((row) => row.rowKey)).size !== draft.rows.length)
      context.addIssue({ code: "custom", message: "Duplicate OCR draft row keys" });
    const ids = draft.rows.flatMap((row) => (row.id === null ? [] : [row.id]));
    if (new Set(ids).size !== ids.length)
      context.addIssue({ code: "custom", message: "Duplicate OCR draft row IDs" });
  });
export type OcrDraftRow = z.infer<typeof ocrDraftRowSchema>;
export type OcrDraft = z.infer<typeof ocrDraftSchema>;
/** Fail closed on a non-null invalid draft instead of falling back to stale typed rows. */
export const readOcrDraft = (value: unknown): OcrDraft | null =>
  value === null || value === undefined ? null : ocrDraftSchema.parse(value);

export const createOcrDraft = (
  rows: (ParsedLineItem | ParsedIncompleteLineItem)[],
  suggestedParties?: OcrDraft["suggestedParties"],
): OcrDraft =>
  ocrDraftSchema.parse({
    version: 1,
    ...(suggestedParties ? { suggestedParties } : {}),
    rows: [...rows]
      .sort((a, b) => a.lineNo - b.lineNo)
      .map((row) => {
        const normalizeMoney = (value: string | null) =>
          value === null ? null : new Decimal(value).toFixed(2);
        return {
          rowKey: crypto.randomUUID(),
          id: null,
          sourceLineNo: "sourceLineNo" in row ? (row.sourceLineNo ?? null) : row.lineNo,
          rawRowText: row.rawRowText,
          ...("inferredFields" in row && row.inferredFields?.length
            ? { inferredFields: row.inferredFields }
            : {}),
          values: {
            description: row.description,
            unitName: row.unitName ?? "",
            vatRate: row.vatRate ?? "",
            quantity: row.quantity,
            unitPrice: normalizeMoney(row.unitPrice),
            lineBaseAmount: normalizeMoney(row.lineBaseAmount),
            lineVatAmount: normalizeMoney(row.lineVatAmount),
            lineTotalAmount: normalizeMoney(row.lineTotalAmount),
          },
        };
      }),
  });

export const missingDraftFields = (row: OcrDraftRow): DraftMissingField[] => [
  ...draftNumberFields.filter((field) => row.values[field] === null),
  ...(row.values.description.trim() ? [] : ["description" as const]),
];

type ReviewRow = {
  id: number | null;
  draftKey?: string;
  description: string;
  unitName: string;
  vatRate: string;
  quantity: string;
  unitPrice: string;
  lineBaseAmount: string;
  lineVatAmount: string;
  lineTotalAmount: string;
};
export const reviewRowToDraft = (
  row: ReviewRow,
  trustedSource?: Pick<OcrDraftRow, "rowKey" | "sourceLineNo" | "rawRowText" | "inferredFields"> &
    Partial<Pick<OcrDraftRow, "values">>,
): OcrDraftRow =>
  ocrDraftRowSchema.parse({
    rowKey:
      trustedSource?.rowKey ??
      row.draftKey ??
      (row.id === null ? crypto.randomUUID() : `id:${row.id}`),
    id: row.id,
    sourceLineNo: trustedSource?.sourceLineNo ?? null,
    rawRowText: trustedSource?.rawRowText ?? "",
    ...(trustedSource?.inferredFields?.length
      ? {
          inferredFields: trustedSource.inferredFields.filter((field) => {
            const value = trustedSource.values?.[field];
            return value != null && row[field].trim() && new Decimal(value).eq(row[field]);
          }),
        }
      : {}),
    values: {
      description: row.description,
      unitName: row.unitName,
      vatRate: row.vatRate,
      ...Object.fromEntries(draftNumberFields.map((field) => [field, row[field].trim() || null])),
    },
  });
