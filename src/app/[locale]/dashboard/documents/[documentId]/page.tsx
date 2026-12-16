import { getFormatter, getTranslations, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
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
import { cn } from "@/lib/utils";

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

const lineItemColumns = [
  { key: "lineNo", className: "col-span-full" },
  { key: "description", className: "col-span-full font-medium lg:font-normal" },
  { key: "publicationIssue" },
  { key: "mappings" },
  { key: "quantity", numeric: true },
  { key: "unitPrice", numeric: true },
  { key: "baseAmount", numeric: true },
  { key: "vatAmount", numeric: true },
  { key: "totalAmount", numeric: true, className: "col-span-full font-semibold lg:font-normal" },
] as const satisfies readonly { key: string; numeric?: boolean; className?: string }[];

type LineItemColumn = (typeof lineItemColumns)[number];
type LineItemCells = Record<LineItemColumn["key"], ReactNode>;

function LineItemRow({
  columns,
  values,
}: {
  columns: ReadonlyArray<LineItemColumn & { label: string }>;
  values: LineItemCells;
}) {
  return (
    <TableRow className="grid grid-cols-1 gap-x-3 gap-y-2.5 p-3 min-[360px]:grid-cols-[repeat(2,minmax(min-content,1fr))] lg:table-row lg:p-0">
      {columns.map((column) => (
        <TableCell
          key={column.key}
          className={cn(
            "min-w-0 p-0 text-sm lg:px-2 lg:py-3 xl:px-3",
            "numeric" in column ? "tabular-nums lg:w-px lg:text-right" : "wrap-anywhere",
            "className" in column && column.className,
          )}
        >
          <span
            aria-hidden="true"
            className="muted mb-0.5 block wrap-anywhere text-xs font-medium lg:hidden"
          >
            {column.label}
          </span>
          {"numeric" in column ? (
            <span className="whitespace-nowrap">{values[column.key]}</span>
          ) : (
            values[column.key]
          )}
        </TableCell>
      ))}
    </TableRow>
  );
}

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
  const columns = lineItemColumns.map((column) => ({ ...column, label: t(`table.${column.key}`) }));
  const pendingCell = <span className="muted">{common("pending")}</span>;

  const documentTypeLabel =
    document.documentTypeId === 1
      ? common("documentTypes.taxInvoice")
      : document.documentTypeId === 2
        ? common("documentTypes.invoice")
        : common("documentTypes.unknown");

  return (
    <div className="grid min-w-0 gap-4 sm:gap-6">
      <Card className="grid min-w-0 gap-4 rounded-3xl p-4 sm:gap-5 sm:rounded-[34px] sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3 sm:gap-4">
          <div className="grid min-w-0 gap-2">
            <Badge>{t("eyebrow")}</Badge>
            <h1 className="m-0 wrap-anywhere font-[family-name:var(--font-display)] text-3xl leading-tight sm:text-[2.4rem]">
              {formatDocumentLabel({
                documentType: document.documentType,
                documentNumber: document.documentNumber,
                documentDate: document.documentDate,
                fallback: document.sourceFileName,
                onWord: t("documentDatePrefix"),
              })}
            </h1>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-2 sm:grid sm:justify-items-end">
            {document.reviewRequired ? <Badge>{review("needsReview")}</Badge> : null}
            {document.isCurrent &&
            (session?.user?.role === "ADMIN" || session?.user?.role === "OPERATOR") ? (
              <Button asChild className="h-auto min-h-11 text-center whitespace-normal">
                <Link href={`/dashboard/documents/${document.id}/review`} locale={locale}>
                  {review("reviewLink")}
                </Link>
              </Button>
            ) : null}
            <Button
              asChild
              variant="outline"
              className="h-auto min-h-11 text-center whitespace-normal"
            >
              <Link href="/dashboard" locale={locale}>
                {common("backToCabinet")}
              </Link>
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,13rem),1fr))] gap-3.5">
          <Card className="grid min-w-0 gap-2 rounded-[24px] p-4 wrap-anywhere sm:p-5">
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
          <Card className="grid min-w-0 gap-2 rounded-[24px] p-4 wrap-anywhere sm:p-5">
            <strong>{t("supplierTitle")}</strong>
            <div>{document.supplier?.name ?? common("pending")}</div>
            <div className="muted">{document.supplier?.taxId ?? common("pending")}</div>
          </Card>
          <Card className="grid min-w-0 gap-2 rounded-[24px] p-4 wrap-anywhere sm:p-5">
            <strong>{t("recipientTitle")}</strong>
            <div>{document.recipient?.name ?? common("pending")}</div>
            <div className="muted">{document.recipient?.taxId ?? common("pending")}</div>
          </Card>
          <Card className="grid min-w-0 gap-2 rounded-[24px] p-4 wrap-anywhere sm:p-5">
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
        <Card className="grid gap-2 p-4 sm:gap-3 sm:p-5">
          <p className="text-sm">{review("savedDraftRows")}</p>
          {document.isCurrent &&
          (session?.user?.role === "ADMIN" || session?.user?.role === "OPERATOR") ? (
            <Link
              className="inline-flex min-h-11 w-fit items-center text-sm underline underline-offset-4"
              href={`/dashboard/documents/${document.id}/review`}
              locale={locale}
            >
              {review("reviewLink")}
            </Link>
          ) : null}
        </Card>
      ) : null}

      <Card className="grid min-w-0 gap-4 rounded-3xl p-4 sm:rounded-[34px] sm:p-6">
        <div className="flex flex-wrap justify-between gap-3 sm:gap-4">
          <div>
            <h2
              id="document-line-items"
              className="m-0 font-[family-name:var(--font-display)] text-2xl sm:text-[1.9rem]"
            >
              {t("lineItemsTitle")}
            </h2>
            <p className="muted mt-2">{t("lineItemsDescription")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Badge>{common("records", { count: rowCount })}</Badge>
            {canUseWorkspace && !draft ? (
              <Button
                asChild
                size="sm"
                variant="outline"
                className="h-auto min-h-11 text-center whitespace-normal"
              >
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

        <TableShell className="min-w-0 rounded-2xl sm:rounded-[24px]">
          <Table aria-labelledby="document-line-items" className="block lg:table">
            <TableHeader className="sr-only lg:not-sr-only lg:table-header-group">
              <TableRow>
                {columns.map((column) => (
                  <TableHead
                    key={column.key}
                    scope="col"
                    className={cn("px-2 py-3 xl:px-3", "numeric" in column && "text-right")}
                  >
                    {column.label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody className="block lg:table-row-group">
              {rowCount === 0 ? (
                <TableRow>
                  <TableCell className="muted p-3" colSpan={columns.length}>
                    {t("emptyLineItems")}
                  </TableCell>
                </TableRow>
              ) : draft ? (
                draft.rows.map(({ rowKey, values }, index) => (
                  <LineItemRow
                    key={rowKey}
                    columns={columns}
                    values={{
                      lineNo: index + 1,
                      description: values.description || review("unrecognized"),
                      publicationIssue: pendingCell,
                      mappings: pendingCell,
                      quantity: values.quantity ?? review("unrecognized"),
                      unitPrice: draftAmount(values.unitPrice),
                      baseAmount: draftAmount(values.lineBaseAmount),
                      vatAmount: draftAmount(values.lineVatAmount),
                      totalAmount: draftAmount(values.lineTotalAmount),
                    }}
                  />
                ))
              ) : (
                document.lineItems.map((item) => {
                  const mappingStatus = getLineItemMappingStatusKey(item);

                  return (
                    <LineItemRow
                      key={item.id}
                      columns={columns}
                      values={{
                        lineNo: item.lineNo,
                        description: item.description,
                        publicationIssue: formatPublicationIssueLabel(item) ?? pendingCell,
                        mappings: (
                          <>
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
                          </>
                        ),
                        quantity: item.quantity.toString(),
                        unitPrice: formatDecimal(format, item.unitPrice),
                        baseAmount: formatDecimal(format, item.lineBaseAmount),
                        vatAmount: formatDecimal(format, item.lineVatAmount),
                        totalAmount:
                          item.lineTotalAmount === null
                            ? pendingCell
                            : formatDecimal(format, item.lineTotalAmount),
                      }}
                    />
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
