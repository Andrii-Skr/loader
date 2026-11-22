import { getFormatter, getTranslations, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import { z } from "zod";

import { auth } from "@/auth";
import { MappingStatusIcon } from "@/components/documents/mapping-status-icon";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableShell,
} from "@/components/ui/table";
import { Link } from "@/i18n/navigation";
import { type AppLocale, routing } from "@/i18n/routing";
import { getLineItemMappingStatusKey } from "@/lib/documents/mapping-status";
import { readOcrDraft } from "@/lib/documents/ocr-draft";
import { getDashboardDocumentById } from "@/lib/documents/queries";

export const dynamic = "force-dynamic";

const formatCurrency = (
  formatter: Awaited<ReturnType<typeof getFormatter>>,
  value: number | string | null,
  currency: string | null,
  contour: string | null,
  fallback: string,
) => {
  if (value === null) {
    return fallback;
  }

  const amount = typeof value === "number" ? value : Number(value);
  const resolvedCurrency = contour === "RU" ? "RUB" : (currency ?? "UAH");

  return formatter.number(amount, { style: "currency", currency: resolvedCurrency });
};

const formatDecimal = (
  formatter: Awaited<ReturnType<typeof getFormatter>>,
  value: number | string | { toString(): string },
) => {
  const amount = typeof value === "number" ? value : Number(value.toString());
  return formatter.number(amount, {
    maximumFractionDigits: 2,
    minimumFractionDigits: 2,
  });
};

const formatDocumentLabel = ({
  documentType,
  documentNumber,
  documentDate,
  fallback,
  onWord,
}: {
  documentType: string | null;
  documentNumber: string | null;
  documentDate: Date | null;
  fallback: string;
  onWord: string;
}) => {
  if (!documentType || !documentNumber || !documentDate) {
    return fallback;
  }

  const day = String(documentDate.getUTCDate()).padStart(2, "0");
  const month = String(documentDate.getUTCMonth() + 1).padStart(2, "0");
  const year = documentDate.getUTCFullYear();

  return `${documentType} № ${documentNumber} ${onWord} ${day}.${month}.${year}`;
};

const formatPublicationIssueLabel = (item: {
  publicationIssue: {
    publication: { displayName: string; _count: { mappings: number } };
    issueNumber: { canonicalValue: string };
  } | null;
}) => {
  if (!item.publicationIssue) {
    return null;
  }

  return `${item.publicationIssue.publication.displayName} · ${item.publicationIssue.issueNumber.canonicalValue}`;
};

export default async function DocumentDetailsPage({
  params,
}: {
  params: Promise<{ locale: string; documentId: string }>;
}) {
  const { locale: rawLocale, documentId } = await params;
  const locale = routing.locales.includes(rawLocale as AppLocale)
    ? (rawLocale as AppLocale)
    : routing.defaultLocale;
  setRequestLocale(locale);

  const parsedDocumentId = z.coerce.number().int().positive().safeParse(documentId);

  if (!parsedDocumentId.success) {
    notFound();
  }

  const [session, document, t, common, format, review] = await Promise.all([
    auth(),
    getDashboardDocumentById(parsedDocumentId.data),
    getTranslations({ locale, namespace: "DocumentDetails" }),
    getTranslations({ locale, namespace: "Common" }),
    getFormatter({ locale }),
    getTranslations({ locale, namespace: "DocumentReview" }),
  ]);
  const canUseWorkspace = Boolean(session?.user);

  if (!document) {
    notFound();
  }
  const draft = readOcrDraft(document.ocrDraft);
  const rowCount = draft?.rows.length ?? document.lineItems.length;
  const draftAmount = (value: string | null) =>
    value === null ? review("unrecognized") : formatDecimal(format, value);

  const documentTypeLabel =
    document.documentTypeId === 1
      ? common("documentTypes.taxInvoice")
      : document.documentTypeId === 2
        ? common("documentTypes.invoice")
        : common("documentTypes.unknown");

  return (
    <div style={{ display: "grid", gap: 24 }}>
      <Card className="grid gap-5 rounded-[34px] p-6">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            gap: 16,
            flexWrap: "wrap",
            alignItems: "start",
          }}
        >
          <div style={{ display: "grid", gap: 8 }}>
            <Badge>{t("eyebrow")}</Badge>
            <h1 style={{ margin: 0, fontFamily: "var(--font-display)", fontSize: "2.4rem" }}>
              {formatDocumentLabel({
                documentType: document.documentType,
                documentNumber: document.documentNumber,
                documentDate: document.documentDate,
                fallback: document.sourceFileName,
                onWord: t("documentDatePrefix"),
              })}
            </h1>
          </div>

          <div style={{ display: "grid", gap: 8, justifyItems: "end" }}>
            {document.reviewRequired ? <Badge>{review("needsReview")}</Badge> : null}
            {document.isCurrent &&
            (session?.user?.role === "ADMIN" || session?.user?.role === "OPERATOR") ? (
              <Button asChild>
                <Link href={`/dashboard/documents/${document.id}/review`} locale={locale}>
                  {review("reviewLink")}
                </Link>
              </Button>
            ) : null}
            <Button asChild variant="outline">
              <Link href="/dashboard" locale={locale}>
                {common("backToCabinet")}
              </Link>
            </Button>
          </div>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: 14,
          }}
        >
          <Card className="grid gap-2 rounded-[24px] p-5">
            <strong>{t("documentTitle")}</strong>
            <div className="muted">{document.sourceFileName}</div>
            <div>{t("type", { value: documentTypeLabel })}</div>
            <div className="muted">{t("revision", { value: document.revision })}</div>
            {document.documentTypeId === 2 ? (
              <div>{document.hasTaxInvoice ? t("taxCovered") : t("taxNotCovered")}</div>
            ) : null}
            {document.invoiceCoverages.length + document.taxCoverages.length > 0 ? (
              <div className="grid gap-1 text-sm">
                {document.invoiceCoverages.map((coverage) => (
                  <span key={coverage.id}>
                    {t("linkedTax", {
                      value:
                        coverage.taxInvoiceDocument.documentNumber ??
                        coverage.taxInvoiceDocument.sourceFileName,
                    })}
                  </span>
                ))}
                {document.taxCoverages.map((coverage) => (
                  <span key={coverage.id}>
                    {t("linkedInvoice", {
                      value:
                        coverage.invoiceDocument.documentNumber ??
                        coverage.invoiceDocument.sourceFileName,
                    })}
                  </span>
                ))}
              </div>
            ) : null}
          </Card>
          <Card className="grid gap-2 rounded-[24px] p-5">
            <strong>{t("supplierTitle")}</strong>
            <div>{document.supplier?.name ?? common("pending")}</div>
            <div className="muted">{document.supplier?.taxId ?? common("pending")}</div>
          </Card>
          <Card className="grid gap-2 rounded-[24px] p-5">
            <strong>{t("recipientTitle")}</strong>
            <div>{document.recipient?.name ?? common("pending")}</div>
            <div className="muted">{document.recipient?.taxId ?? common("pending")}</div>
          </Card>
          <Card className="grid gap-2 rounded-[24px] p-5">
            <strong>{t("amountsTitle")}</strong>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "max-content 1fr",
                columnGap: 12,
                rowGap: 6,
                alignItems: "baseline",
              }}
            >
              <span>{t("total")}:</span>
              <span style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                {formatCurrency(
                  format,
                  document.totalAmount?.toString() ?? null,
                  document.currency,
                  document.documentContour,
                  common("pending"),
                )}
              </span>
              <span>{t("vat")}:</span>
              <span style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                {formatCurrency(
                  format,
                  document.vatAmount?.toString() ?? null,
                  document.currency,
                  document.documentContour,
                  common("pending"),
                )}
              </span>
              <span>{t("base")}:</span>
              <span style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                {formatCurrency(
                  format,
                  document.baseAmount?.toString() ?? null,
                  document.currency,
                  document.documentContour,
                  common("pending"),
                )}
              </span>
            </div>
          </Card>
        </div>
      </Card>

      {document.ocrDraft ? (
        <Card className="grid gap-3 p-5">
          <p className="text-sm">{review("savedDraftRows")}</p>
          {document.isCurrent &&
          (session?.user?.role === "ADMIN" || session?.user?.role === "OPERATOR") ? (
            <Link
              className="text-sm underline underline-offset-4"
              href={`/dashboard/documents/${document.id}/review`}
              locale={locale}
            >
              {review("reviewLink")}
            </Link>
          ) : null}
        </Card>
      ) : null}

      <Card className="grid gap-4 rounded-[34px] p-6">
        <div
          style={{ display: "flex", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}
        >
          <div>
            <h2 style={{ margin: 0, fontFamily: "var(--font-display)", fontSize: "1.9rem" }}>
              {t("lineItemsTitle")}
            </h2>
            <p className="muted" style={{ margin: "8px 0 0" }}>
              {t("lineItemsDescription")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Badge>{common("records", { count: rowCount })}</Badge>
            {canUseWorkspace && !draft ? (
              <Button asChild size="sm" variant="outline">
                <Link
                  href={{
                    pathname: "/dashboard/publication-issue-mappings",
                    query: {
                      filter: "document-unmatched",
                      documentId: document.id,
                    },
                  }}
                  locale={locale}
                >
                  {common("editionMappings")}
                </Link>
              </Button>
            ) : null}
          </div>
        </div>

        <TableShell>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("table.lineNo")}</TableHead>
                <TableHead>{t("table.description")}</TableHead>
                <TableHead>{t("table.publicationIssue")}</TableHead>
                <TableHead>{t("table.mappings")}</TableHead>
                <TableHead>{t("table.quantity")}</TableHead>
                <TableHead className="text-right">{t("table.unitPrice")}</TableHead>
                <TableHead className="text-right">{t("table.baseAmount")}</TableHead>
                <TableHead className="text-right">{t("table.vatAmount")}</TableHead>
                <TableHead className="text-right">{t("table.totalAmount")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rowCount === 0 ? (
                <TableRow>
                  <TableCell className="muted" colSpan={9}>
                    {t("emptyLineItems")}
                  </TableCell>
                </TableRow>
              ) : draft ? (
                draft.rows.map(({ rowKey, values }, index) => (
                  <TableRow key={rowKey}>
                    <TableCell>{index + 1}</TableCell>
                    <TableCell>{values.description || review("unrecognized")}</TableCell>
                    <TableCell className="muted">{common("pending")}</TableCell>
                    <TableCell className="muted">{common("pending")}</TableCell>
                    <TableCell>{values.quantity ?? review("unrecognized")}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {draftAmount(values.unitPrice)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {draftAmount(values.lineBaseAmount)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {draftAmount(values.lineVatAmount)}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {draftAmount(values.lineTotalAmount)}
                    </TableCell>
                  </TableRow>
                ))
              ) : (
                document.lineItems.map((item) => {
                  const mappingStatus = getLineItemMappingStatusKey(item);

                  return (
                    <TableRow key={item.id}>
                      <TableCell>{item.lineNo}</TableCell>
                      <TableCell>{item.description}</TableCell>
                      <TableCell>
                        {formatPublicationIssueLabel(item) ?? (
                          <span className="muted">{common("pending")}</span>
                        )}
                      </TableCell>
                      <TableCell>
                        <MappingStatusIcon
                          label={t(`mappingStatus.${mappingStatus}`)}
                          status={mappingStatus}
                        />
                        {item.externalMatches.length > 0 ? (
                          <div className="mt-2 grid gap-1 text-xs text-[color:var(--ink-soft)]">
                            {item.externalMatches.map((match, index) => (
                              <span
                                key={`${match.externalEditionName}-${match.externalIssueNumber}-${index}`}
                              >
                                {`${match.externalEditionName} · ${match.externalIssueNumber ?? "—"} · ${match.quantity.toString()}`}
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell>{item.quantity.toString()}</TableCell>
                      <TableCell className="text-right [font-variant-numeric:tabular-nums]">
                        {formatDecimal(format, item.unitPrice)}
                      </TableCell>
                      <TableCell className="text-right [font-variant-numeric:tabular-nums]">
                        {formatDecimal(format, item.lineBaseAmount)}
                      </TableCell>
                      <TableCell className="text-right [font-variant-numeric:tabular-nums]">
                        {formatDecimal(format, item.lineVatAmount)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {item.lineTotalAmount === null
                          ? common("pending")
                          : formatDecimal(format, item.lineTotalAmount)}
                      </TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </TableShell>
      </Card>
    </div>
  );
}
