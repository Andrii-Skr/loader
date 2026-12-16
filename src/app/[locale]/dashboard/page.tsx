import { getFormatter, getTranslations, setRequestLocale } from "next-intl/server";

import { UploadInvoiceForm } from "@/app/(app)/dashboard/UploadInvoiceForm";
import { DocumentRegistry } from "@/app/[locale]/dashboard/DocumentRegistry";
import { auth } from "@/auth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Link } from "@/i18n/navigation";
import { type AppLocale, routing } from "@/i18n/routing";
import type { MappingStatusKey } from "@/lib/documents/mapping-status";
import { readOcrDraft } from "@/lib/documents/ocr-draft";
import { getDashboardDocuments } from "@/lib/documents/queries";
import { splitRegistryDocuments } from "@/lib/documents/registry";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

const getDocumentCurrency = (currency: string | null, contour: string | null) =>
  contour === "RU" ? "RUB" : (currency ?? "UAH");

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
  const resolvedCurrency = getDocumentCurrency(currency, contour);

  return formatter.number(amount, { style: "currency", currency: resolvedCurrency });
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

const formatDocumentSearchValue = ({
  documentNumber,
  documentDate,
}: {
  documentNumber: string | null;
  documentDate: Date | null;
}) => {
  if (!documentDate) {
    return documentNumber ?? "";
  }

  const day = String(documentDate.getUTCDate()).padStart(2, "0");
  const month = String(documentDate.getUTCMonth() + 1).padStart(2, "0");
  const year = documentDate.getUTCFullYear();

  return [documentNumber, `${day}.${month}.${year}`, `${year}-${month}-${day}`]
    .filter(Boolean)
    .join(" ");
};

const formatDocumentDate = (documentDate: Date | null, fallback: string) => {
  if (!documentDate) {
    return fallback;
  }

  const day = String(documentDate.getUTCDate()).padStart(2, "0");
  const month = String(documentDate.getUTCMonth() + 1).padStart(2, "0");
  const year = documentDate.getUTCFullYear();

  return `${day}.${month}.${year}`;
};

export default async function LocalizedDashboardPage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale: rawLocale } = await params;
  const locale = routing.locales.includes(rawLocale as AppLocale)
    ? (rawLocale as AppLocale)
    : routing.defaultLocale;
  setRequestLocale(locale);

  const [documents, documentTypes, session, t, documentDetails, common, format] = await Promise.all(
    [
      getDashboardDocuments(),
      prisma.documentType.findMany({ orderBy: { id: "asc" }, select: { id: true, name: true } }),
      auth(),
      getTranslations({ locale, namespace: "Dashboard" }),
      getTranslations({ locale, namespace: "DocumentDetails" }),
      getTranslations({ locale, namespace: "Common" }),
      getFormatter({ locale }),
    ],
  );
  const canUseWorkspace = Boolean(session?.user);
  const documentTypeLabel = (id: number) =>
    id === 1
      ? common("documentTypes.taxInvoice")
      : id === 2
        ? common("documentTypes.invoice")
        : common("documentTypes.unknown");

  const mappingStatusLabels: Record<MappingStatusKey, string> = {
    unparsed: documentDetails("mappingStatus.unparsed"),
    unmatched: documentDetails("mappingStatus.unmatched"),
    partiallyMatched: documentDetails("mappingStatus.partiallyMatched"),
    fullyMatched: documentDetails("mappingStatus.fullyMatched"),
  };
  const tableLabels = {
    document: t("table.document"),
    type: t("table.type"),
    supplier: t("table.supplier"),
    recipient: t("table.recipient"),
    amount: t("table.amount"),
    status: t("table.status"),
    rows: t("table.rows"),
    taxInvoice: t("table.taxInvoice"),
    actions: t("table.actions"),
  };

  const documentDrafts = documents.map(({ ocrDraft }) => readOcrDraft(ocrDraft));
  const suggestedPartyIds = (role: "supplierId" | "recipientId") => [
    ...new Set(
      documentDrafts.flatMap((draft) => {
        const id = draft?.suggestedParties?.[role];
        return id === undefined ? [] : [id];
      }),
    ),
  ];
  const suggestedSupplierIds = suggestedPartyIds("supplierId");
  const suggestedRecipientIds = suggestedPartyIds("recipientId");
  const partySelect = { id: true, name: true, taxId: true } as const;
  const [suggestedSuppliers, suggestedRecipients] = await Promise.all([
    suggestedSupplierIds.length
      ? prisma.supplier.findMany({
          where: { id: { in: suggestedSupplierIds } },
          select: partySelect,
        })
      : [],
    suggestedRecipientIds.length
      ? prisma.recipient.findMany({
          where: { id: { in: suggestedRecipientIds } },
          select: partySelect,
        })
      : [],
  ]);
  const supplierById = new Map(suggestedSuppliers.map((party) => [party.id, party]));
  const recipientById = new Map(suggestedRecipients.map((party) => [party.id, party]));
  const serializedDocuments = documents.map((document, index) => {
    const draft = documentDrafts[index];
    const supplier =
      document.supplier ?? supplierById.get(draft?.suggestedParties?.supplierId ?? 0);
    const recipient =
      document.recipient ?? recipientById.get(draft?.suggestedParties?.recipientId ?? 0);
    return {
      id: document.id,
      documentTypeId: document.documentTypeId,
      documentTypeName: documentTypeLabel(document.documentTypeId),
      label: formatDocumentLabel({
        documentType: document.documentType,
        documentNumber: document.documentNumber,
        documentDate: document.documentDate,
        fallback: document.sourceFileName,
        onWord: t("documentDatePrefix"),
      }),
      documentSearchValue: formatDocumentSearchValue({
        documentNumber: document.documentNumber,
        documentDate: document.documentDate,
      }),
      documentDateIso: document.documentDate?.toISOString().slice(0, 10) ?? null,
      supplierTaxId: supplier?.taxId ?? null,
      supplierName: supplier?.name ?? null,
      recipientName: recipient?.name ?? null,
      totalAmount: formatCurrency(
        format,
        document.totalAmount?.toString() ?? null,
        document.currency,
        document.documentContour,
        common("pending"),
      ),
      totalAmountValue: document.totalAmount === null ? null : Number(document.totalAmount),
      totalAmountRaw: document.totalAmount?.toString() ?? null,
      currency: getDocumentCurrency(document.currency, document.documentContour),
      mappingStatus: document.mappingStatus,
      reviewRequired: document.reviewRequired,
      partySelectionRequired: Boolean(draft?.suggestedParties) && (!supplier || !recipient),
      lineItemsCount: draft?.rows.length ?? document._count.lineItems,
      hasTaxInvoice: document.hasTaxInvoice,
      documentDate: document.documentDate,
      versionHistory: document.versionHistory.map((version) => ({
        id: version.id,
        sourceFileName: version.sourceFileName,
        documentNumber: version.documentNumber ?? common("pending"),
        documentDate: formatDocumentDate(version.documentDate, common("pending")),
        supplierName: version.supplier?.name ?? common("pending"),
        recipientName: version.recipient?.name ?? common("pending"),
        totalAmount: formatCurrency(
          format,
          version.totalAmount?.toString() ?? null,
          version.currency,
          version.documentContour,
          common("pending"),
        ),
        revision: version.revision,
        isCurrent: version.isCurrent,
      })),
    };
  });

  const { actionableDocuments, completedGroups } = splitRegistryDocuments({
    documents: serializedDocuments,
    locale,
    undatedTitle: t("completedUndatedMonth"),
  });
  const partyNameCollator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
  const supplierNames = Array.from(
    new Set(
      serializedDocuments.flatMap((document) =>
        document.supplierName ? [document.supplierName] : [],
      ),
    ),
  ).sort(partyNameCollator.compare);
  const recipientNames = Array.from(
    new Set(
      serializedDocuments.flatMap((document) =>
        document.recipientName ? [document.recipientName] : [],
      ),
    ),
  ).sort(partyNameCollator.compare);

  return (
    <div className="grid min-w-0 gap-4 sm:gap-6">
      <Card className="grid min-w-0 gap-4 rounded-3xl p-4 sm:gap-6 sm:rounded-[34px] sm:p-[26px]">
        <div className="grid gap-2">
          <h1 className="section-title text-[clamp(2rem,4vw,4rem)]!">
            {t("titleLine1")}
            {t("titleLine2") ? (
              <>
                <br />
                {t("titleLine2")}
              </>
            ) : null}
          </h1>
        </div>

        <div className="min-w-0 rounded-2xl border border-[color:var(--line)] bg-[color:var(--panel-strong)] p-3 sm:rounded-[28px] sm:p-[22px]">
          <UploadInvoiceForm />
        </div>
      </Card>

      <Card className="grid min-w-0 gap-4 rounded-3xl p-4 sm:gap-[18px] sm:rounded-[34px] sm:p-6">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3 sm:gap-4">
          <div>
            <h2 className="m-0 font-[var(--font-display)] text-2xl sm:text-[2rem]">
              {t("registryTitle")}
            </h2>
            <p className="muted mt-1.5 text-sm sm:mt-2 sm:text-base">{t("registryDescription")}</p>
          </div>
          <div className="grid w-full min-w-0 grid-cols-2 items-center gap-2 sm:flex sm:w-auto sm:flex-wrap sm:gap-3">
            <Badge className="w-fit">{common("records", { count: documents.length })}</Badge>
            <Button
              asChild
              className="h-auto min-h-11 px-3 py-1.5 text-center text-xs whitespace-normal sm:min-h-9 sm:text-sm"
              size="sm"
              variant="outline"
            >
              <Link href="/dashboard/counterparties" locale={locale}>
                {common("counterparties")}
              </Link>
            </Button>
            {canUseWorkspace ? (
              <Button
                asChild
                className="h-auto min-h-11 px-3 py-1.5 text-center text-xs whitespace-normal sm:min-h-9 sm:text-sm"
                size="sm"
                variant="outline"
              >
                <Link href="/dashboard/tax-coverage" locale={locale}>
                  {t("taxCoverageQueue")}
                </Link>
              </Button>
            ) : null}
            {canUseWorkspace ? (
              <Button
                asChild
                className="h-auto min-h-11 px-3 py-1.5 text-center text-xs whitespace-normal sm:min-h-9 sm:text-sm"
                size="sm"
                variant="outline"
              >
                <Link
                  href={{
                    pathname: "/dashboard/publication-issue-mappings",
                    query: { filter: "unmatched" },
                  }}
                  locale={locale}
                >
                  {common("editionMappings")}
                </Link>
              </Button>
            ) : null}
          </div>
        </div>

        <DocumentRegistry
          actionableDocuments={actionableDocuments}
          actionableSectionTitle={t("actionableSectionTitle")}
          canDeleteDocuments={canUseWorkspace}
          completedGroups={completedGroups}
          completedMonthToggleLabel={t("completedMonthToggle")}
          completedSectionTitle={t("completedSectionTitle")}
          emptySearchLabel={t("emptySearch")}
          emptyRegistryLabel={t("emptyRegistry")}
          documentTypes={documentTypes.map((documentType) => ({
            id: documentType.id,
            name: documentTypeLabel(documentType.id),
          }))}
          locale={locale}
          mappingStatusLabels={mappingStatusLabels}
          pendingLabel={common("pending")}
          reconciliationLabel={t("reconciliation.open")}
          recipientFilterPlaceholder={t("allRecipients")}
          recipientNames={recipientNames}
          searchPlaceholder={t("searchPlaceholder")}
          dateRangeLabels={{
            title: t("documentDateRange.title"),
            from: t("documentDateRange.from"),
            to: t("documentDateRange.to"),
            clear: t("documentDateRange.clear"),
          }}
          searchLabels={{
            document: t("searchByColumn", { column: tableLabels.document }),
            supplier: t("searchByColumn", { column: tableLabels.supplier }),
            recipient: t("searchByColumn", { column: tableLabels.recipient }),
            amount: t("searchByColumn", { column: tableLabels.amount }),
            rows: t("searchByColumn", { column: tableLabels.rows }),
          }}
          statusFilterLabel={t("searchByColumn", { column: tableLabels.status })}
          statusFilterPlaceholder={t("allStatuses")}
          sortLabels={{
            ascending: t("sortAscending"),
            descending: t("sortDescending"),
          }}
          sortAlphabet={t("sortAlphabet")}
          supplierFilterPlaceholder={t("allSuppliers")}
          supplierNames={supplierNames}
          tableLabels={tableLabels}
          typeFilterLabel={t("searchByColumn", { column: tableLabels.type })}
          typeFilterPlaceholder={t("allDocumentTypes")}
          versionHistoryLabels={{
            toggle: t("versionHistory.toggle"),
            title: t("versionHistory.title"),
            current: t("versionHistory.current"),
            makeCurrent: t("versionHistory.makeCurrent"),
            selectionFailed: t("versionHistory.selectionFailed"),
            number: t("versionHistory.number", { value: "{value}" }),
            date: t("versionHistory.date", { value: "{value}" }),
            supplier: t("versionHistory.supplier", { value: "{value}" }),
            recipient: t("versionHistory.recipient", { value: "{value}" }),
          }}
        />
      </Card>
    </div>
  );
}
