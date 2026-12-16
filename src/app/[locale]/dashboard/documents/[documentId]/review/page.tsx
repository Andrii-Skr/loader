import { getTranslations, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import { z } from "zod";

import { auth } from "@/auth";
import { Link } from "@/i18n/navigation";
import { type AppLocale, routing } from "@/i18n/routing";
import { missingDraftFields, readOcrDraft } from "@/lib/documents/ocr-draft";
import { getDashboardDocumentById } from "@/lib/documents/queries";
import type { DocumentReviewData } from "@/lib/documents/review-schema";
import { prisma } from "@/lib/prisma";
import { DocumentReviewClient } from "./DocumentReviewClient";

export const dynamic = "force-dynamic";

export default async function DocumentReviewPage({
  params,
}: { params: Promise<{ locale: string; documentId: string }> }) {
  const { locale: rawLocale, documentId } = await params;
  const locale = routing.locales.includes(rawLocale as AppLocale)
    ? (rawLocale as AppLocale)
    : routing.defaultLocale;
  setRequestLocale(locale);
  const session = await auth();
  if (session?.user?.role !== "ADMIN" && session?.user?.role !== "OPERATOR") notFound();
  const id = z.coerce.number().int().positive().safeParse(documentId);
  if (!id.success) notFound();
  const [document, suppliers, recipients, t] = await Promise.all([
    getDashboardDocumentById(id.data),
    prisma.supplier.findMany({
      select: { id: true, name: true, taxId: true },
      orderBy: { name: "asc" },
    }),
    prisma.recipient.findMany({
      select: { id: true, name: true, taxId: true },
      orderBy: { name: "asc" },
    }),
    getTranslations({ locale, namespace: "DocumentReview" }),
  ]);
  if (!document) notFound();
  const draft = readOcrDraft(document.ocrDraft);
  const data: DocumentReviewData = {
    sourceFileName: document.sourceFileName,
    hasSource: Boolean(document.sourceFilePath),
    reviewRequired: document.reviewRequired,
    isCurrent: document.isCurrent,
    sourceRows: draft
      ? Object.fromEntries(
          draft.rows.map((row) => [
            row.rowKey,
            {
              sourceLineNo: row.sourceLineNo,
              rawRowText: row.rawRowText,
              missingFields: missingDraftFields(row),
              ...(row.inferredFields?.length ? { inferredFields: row.inferredFields } : {}),
            },
          ]),
        )
      : Object.fromEntries(
          document.lineItems.map((row) => [
            `id:${row.id}`,
            {
              sourceLineNo: row.lineNo,
              rawRowText: row.rawRowText ?? "",
              missingFields: [],
            },
          ]),
        ),
    values: {
      documentId: document.id,
      expectedUpdatedAt: document.updatedAt.toISOString(),
      intent: "draft",
      documentTypeId: document.documentTypeId === 1 ? 1 : 2,
      documentType: document.documentType ?? "",
      contour: document.documentContour ?? "RU",
      documentNumber: document.documentNumber ?? "",
      documentDate: document.documentDate?.toISOString().slice(0, 10) ?? "",
      supplierId: document.supplierId ?? draft?.suggestedParties?.supplierId ?? 0,
      recipientId: document.recipientId ?? draft?.suggestedParties?.recipientId ?? 0,
      baseAmount: document.baseAmount?.toString() ?? "",
      vatAmount: document.vatAmount?.toString() ?? "",
      totalAmount: document.totalAmount?.toString() ?? "",
      lineItems: draft
        ? draft.rows.map((row) => ({
            ...row.values,
            id: row.id,
            draftKey: row.rowKey,
            quantity: row.values.quantity ?? "",
            unitPrice: row.values.unitPrice ?? "",
            lineBaseAmount: row.values.lineBaseAmount ?? "",
            lineVatAmount: row.values.lineVatAmount ?? "",
            lineTotalAmount: row.values.lineTotalAmount ?? "",
          }))
        : document.lineItems.map((line) => ({
            id: line.id,
            description: line.description,
            unitName: line.unitName ?? "",
            quantity: line.quantity.toString(),
            unitPrice: line.unitPrice.toString(),
            vatRate: line.vatRate ?? "",
            lineBaseAmount: line.lineBaseAmount.toString(),
            lineVatAmount: line.lineVatAmount.toString(),
            lineTotalAmount:
              line.lineTotalAmount?.toString() ??
              line.lineBaseAmount.plus(line.lineVatAmount).toFixed(2),
          })),
    },
  };
  return (
    <div className="grid min-w-0 gap-4 sm:gap-5">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <h1 className="m-0 font-[family-name:var(--font-display)] text-3xl leading-tight">
            {t("title")}
          </h1>
          <p className="muted mt-2">{t("description")}</p>
        </div>
        <Link
          className="inline-flex min-h-11 items-center text-sm underline underline-offset-4"
          href={`/dashboard/documents/${document.id}`}
          locale={locale}
        >
          {t("back")}
        </Link>
      </div>
      <DocumentReviewClient data={data} suppliers={suppliers} recipients={recipients} />
    </div>
  );
}
