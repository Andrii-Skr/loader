import { getTranslations, setRequestLocale } from "next-intl/server";

import { TaxCoverageQueueClient } from "@/app/[locale]/dashboard/tax-coverage/TaxCoverageQueueClient";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { TaxCoverageStatus } from "@/generated/prisma/client";
import { Link } from "@/i18n/navigation";
import { type AppLocale, routing } from "@/i18n/routing";
import { getTaxCoverageCandidates } from "@/lib/documents/tax-coverage";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export default async function TaxCoverageQueuePage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale: rawLocale } = await params;
  const locale = routing.locales.includes(rawLocale as AppLocale)
    ? (rawLocale as AppLocale)
    : routing.defaultLocale;
  setRequestLocale(locale);

  const [t, common, taxInvoices] = await Promise.all([
    getTranslations({ locale, namespace: "TaxCoverage" }),
    getTranslations({ locale, namespace: "Common" }),
    prisma.document.findMany({
      where: {
        documentTypeId: 1,
        isCurrent: true,
        taxCoverageStatus: TaxCoverageStatus.NEEDS_SELECTION,
      },
      select: { id: true, sourceFileName: true, documentNumber: true },
      orderBy: { createdAt: "desc" },
    }),
  ]);
  const candidates = await Promise.all(
    taxInvoices.map((item) => getTaxCoverageCandidates(item.id)),
  );

  return (
    <Card className="grid min-w-0 gap-4 rounded-3xl p-4 sm:gap-5 sm:rounded-[34px] sm:p-6">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="section-title text-[clamp(1.75rem,4vw,2.5rem)]! [overflow-wrap:anywhere]">
            {t("title")}
          </h1>
          <p className="muted mt-1.5 text-sm sm:text-base">{t("description")}</p>
        </div>
        <Button asChild className="min-h-11 shrink-0" size="sm" variant="outline">
          <Link href="/dashboard" locale={locale}>
            {common("backToCabinet")}
          </Link>
        </Button>
      </header>
      <TaxCoverageQueueClient
        items={taxInvoices.map((item, index) => ({
          taxInvoiceDocumentId: item.id,
          sourceFileName: item.sourceFileName,
          documentNumber: item.documentNumber,
          candidates: (candidates[index] ?? []).map((candidate) => ({
            invoiceDocumentId: candidate.invoiceDocumentId,
            sourceFileName: candidate.sourceFileName,
            documentNumber: candidate.documentNumber,
            matchedLineCount: candidate.matchedLineCount,
            totalLineCount: candidate.totalLineCount,
          })),
        }))}
        labels={{
          choose: t("choose"),
          error: t("error"),
          pending: t("pending"),
          noItems: t("noItems"),
          matched: t("matched"),
        }}
        locale={locale}
      />
    </Card>
  );
}
