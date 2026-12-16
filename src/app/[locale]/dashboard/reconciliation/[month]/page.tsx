import { ChevronRight } from "lucide-react";
import { getFormatter, getTranslations, setRequestLocale } from "next-intl/server";
import { notFound } from "next/navigation";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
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
import { getMonthlyReconciliationReport } from "@/lib/reconciliation/queries";
import type { ReconciliationRow, ReconciliationSide } from "@/lib/reconciliation/types";
import { cn } from "@/lib/utils";

type TableLabels = {
  edition: string;
  issue: string;
  periods: string;
  pdf: string;
  receipt: string;
  quantity: string;
  price: string;
  amount: string;
};

type FormatCalculatedAmount = (
  calculation: NonNullable<ReconciliationSide["totalAmountCalculation"]>,
  totalAmount: string,
) => string;

const mobileCell = "max-lg:block max-lg:min-w-0 max-lg:p-0 max-lg:[overflow-wrap:anywhere]";
const mobileQuantity =
  "max-lg:rounded-xl max-lg:border max-lg:border-[color:var(--line)] max-lg:bg-[color:var(--panel-strong)] max-lg:p-2.5";

const formatQuantity = (formatter: Awaited<ReturnType<typeof getFormatter>>, value: string) =>
  formatter.number(Number(value), {
    maximumFractionDigits: 3,
  });

const formatMoney = (formatter: Awaited<ReturnType<typeof getFormatter>>, value: string) =>
  formatter.number(Number(value), {
    style: "currency",
    currency: "UAH",
  });

function MobileCellLabel({ children }: { children: string }) {
  return (
    <span
      aria-hidden="true"
      className="block text-xs font-medium text-[color:var(--ink-soft)] lg:hidden"
    >
      {children}
    </span>
  );
}

function PdfSideCells({
  formatter,
  formatCalculatedAmount,
  labels,
  missingLabel,
  side,
}: {
  formatter: Awaited<ReturnType<typeof getFormatter>>;
  formatCalculatedAmount: FormatCalculatedAmount;
  labels: TableLabels;
  missingLabel: string;
  side: ReconciliationSide | null;
}) {
  if (!side) {
    return (
      <TableCell
        className={cn("muted", mobileCell, mobileQuantity, "max-lg:col-start-1 max-lg:row-start-3")}
        colSpan={3}
      >
        <MobileCellLabel>{`${labels.pdf} · ${labels.quantity}`}</MobileCellLabel>
        {missingLabel}
      </TableCell>
    );
  }

  const calculation =
    side.totalAmount && side.totalAmountCalculation
      ? formatCalculatedAmount(side.totalAmountCalculation, side.totalAmount)
      : null;
  const total = side.totalAmount ? formatMoney(formatter, side.totalAmount) : missingLabel;

  return (
    <>
      <TableCell
        className={cn(mobileCell, mobileQuantity, "max-lg:col-start-1 max-lg:row-start-3")}
      >
        <MobileCellLabel>{`${labels.pdf} · ${labels.quantity}`}</MobileCellLabel>
        <span className="tabular-nums max-lg:font-semibold">
          {formatQuantity(formatter, side.quantity)}
        </span>
      </TableCell>
      <TableCell className={cn(mobileCell, "tabular-nums max-lg:col-start-1 max-lg:row-start-4")}>
        <MobileCellLabel>{labels.price}</MobileCellLabel>
        {side.prices.length > 0
          ? side.prices.map((price) => formatMoney(formatter, price)).join(", ")
          : missingLabel}
      </TableCell>
      <TableCell className={cn(mobileCell, "tabular-nums max-lg:col-start-2 max-lg:row-start-4")}>
        <MobileCellLabel>{labels.amount}</MobileCellLabel>
        {calculation ? (
          <Popover>
            <PopoverTrigger
              aria-description={calculation}
              className="cursor-pointer underline decoration-[color:var(--accent)] decoration-dotted underline-offset-4 max-lg:min-h-9"
            >
              {total}
            </PopoverTrigger>
            <PopoverContent
              align="center"
              aria-label={labels.amount}
              className="w-fit text-sm [overflow-wrap:anywhere]"
            >
              {calculation}
            </PopoverContent>
          </Popover>
        ) : (
          total
        )}
      </TableCell>
    </>
  );
}

function ReceiptQuantityCell({
  formatter,
  labels,
  missingLabel,
  side,
}: {
  formatter: Awaited<ReturnType<typeof getFormatter>>;
  labels: TableLabels;
  missingLabel: string;
  side: ReconciliationSide | null;
}) {
  return (
    <TableCell className={cn(mobileCell, mobileQuantity, "max-lg:col-start-2 max-lg:row-start-3")}>
      <MobileCellLabel>{`${labels.receipt} · ${labels.quantity}`}</MobileCellLabel>
      <span className="tabular-nums max-lg:font-semibold">
        {side ? formatQuantity(formatter, side.quantity) : missingLabel}
      </span>
    </TableCell>
  );
}

function ReconciliationTable({
  emptyLabel,
  formatter,
  formatCalculatedAmount,
  labels,
  missingLabel,
  rows,
}: {
  emptyLabel: string;
  formatter: Awaited<ReturnType<typeof getFormatter>>;
  formatCalculatedAmount: FormatCalculatedAmount;
  labels: TableLabels;
  missingLabel: string;
  rows: ReconciliationRow[];
}) {
  return (
    <TableShell className="max-lg:overflow-visible">
      <Table className="max-lg:block">
        <TableHeader className="max-lg:sr-only">
          <TableRow>
            <TableHead rowSpan={2} scope="col">
              {labels.edition}
            </TableHead>
            <TableHead rowSpan={2} scope="col">
              {labels.issue}
            </TableHead>
            <TableHead rowSpan={2} scope="col">
              {labels.periods}
            </TableHead>
            <TableHead colSpan={3} className="text-center">
              {labels.pdf}
            </TableHead>
            <TableHead className="text-center">{labels.receipt}</TableHead>
          </TableRow>
          <TableRow>
            <TableHead scope="col">{labels.quantity}</TableHead>
            <TableHead scope="col">{labels.price}</TableHead>
            <TableHead scope="col">{labels.amount}</TableHead>
            <TableHead scope="col">{labels.quantity}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="max-lg:block">
          {rows.length === 0 ? (
            <TableRow className="max-lg:block">
              <TableCell className="muted max-lg:block" colSpan={7}>
                {emptyLabel}
              </TableCell>
            </TableRow>
          ) : (
            rows.map((row) => (
              <TableRow
                className="max-lg:grid max-lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] max-lg:gap-x-3 max-lg:gap-y-2 max-lg:p-3"
                key={`${row.externalEditionId}:${row.externalIssueId}`}
              >
                <TableCell className={cn(mobileCell, "max-lg:col-span-2 max-lg:row-start-1")}>
                  <strong>{row.externalEditionName}</strong>
                </TableCell>
                <TableCell className={cn(mobileCell, "max-lg:col-start-1 max-lg:row-start-2")}>
                  <MobileCellLabel>{labels.issue}</MobileCellLabel>
                  {row.externalIssueNumber}
                </TableCell>
                <TableCell
                  className={cn(
                    mobileCell,
                    "text-sm text-[color:var(--ink-soft)] max-lg:col-start-2 max-lg:row-start-2",
                  )}
                >
                  <MobileCellLabel>{labels.periods}</MobileCellLabel>
                  {row.receiptPeriods.length > 0 ? row.receiptPeriods.join(", ") : missingLabel}
                </TableCell>
                <PdfSideCells
                  formatter={formatter}
                  formatCalculatedAmount={formatCalculatedAmount}
                  labels={labels}
                  missingLabel={missingLabel}
                  side={row.pdf}
                />
                <ReceiptQuantityCell
                  formatter={formatter}
                  labels={labels}
                  missingLabel={missingLabel}
                  side={row.receipt}
                />
              </TableRow>
            ))
          )}
        </TableBody>
      </Table>
    </TableShell>
  );
}

export default async function MonthlyReconciliationPage({
  params,
}: {
  params: Promise<{ locale: string; month: string }>;
}) {
  const { locale: rawLocale, month } = await params;
  const locale = routing.locales.includes(rawLocale as AppLocale)
    ? (rawLocale as AppLocale)
    : routing.defaultLocale;
  setRequestLocale(locale);

  const [report, t, common, formatter] = await Promise.all([
    getMonthlyReconciliationReport(month),
    getTranslations({ locale, namespace: "Dashboard" }),
    getTranslations({ locale, namespace: "Common" }),
    getFormatter({ locale }),
  ]);

  if (!report) {
    notFound();
  }

  const tableLabels = {
    edition: t("reconciliation.table.edition"),
    issue: t("reconciliation.table.issue"),
    periods: t("reconciliation.table.periods"),
    pdf: t("reconciliation.table.pdf"),
    receipt: t("reconciliation.table.receipt"),
    quantity: t("reconciliation.table.quantity"),
    price: t("reconciliation.table.price"),
    amount: t("reconciliation.table.amount"),
  };
  const formatCalculatedAmount = (
    calculation: NonNullable<ReconciliationSide["totalAmountCalculation"]>,
    totalAmount: string,
  ) =>
    t("reconciliation.calculatedAmountFormula", {
      base: formatMoney(formatter, calculation.baseAmount),
      vat: formatMoney(formatter, calculation.vatAmount),
      total: formatMoney(formatter, totalAmount),
    });

  return (
    <div className="grid min-w-0 gap-4 sm:gap-6">
      <Card className="grid min-w-0 gap-4 rounded-[24px] p-4 sm:gap-6 sm:rounded-[34px] sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="grid min-w-0 gap-2">
            <p className="text-xs font-semibold tracking-[0.16em] text-[color:var(--accent)] uppercase">
              {t("reconciliation.eyebrow")}
            </p>
            <h1 className="font-[family-name:var(--font-display)] text-[clamp(1.75rem,5vw,4rem)] leading-tight tracking-[-0.04em] [overflow-wrap:anywhere]">
              {t("reconciliation.title")}
            </h1>
            <p className="muted">
              {t("reconciliation.period", {
                period: report.externalPeriod ?? month,
              })}
            </p>
          </div>
          <Button
            asChild
            className="max-w-full max-sm:h-auto max-sm:min-h-11 max-sm:whitespace-normal"
            variant="outline"
          >
            <Link href="/dashboard" locale={locale}>
              {common("backToCabinet")}
            </Link>
          </Button>
        </div>

        <div className="flex flex-wrap gap-2 sm:gap-3">
          <Badge>{t("reconciliation.mismatches", { count: report.mismatches.length })}</Badge>
          <Badge>{t("reconciliation.matches", { count: report.matches.length })}</Badge>
        </div>

        {report.externalPeriod === null ? (
          <p className="rounded-2xl border border-[color:var(--accent)] bg-[rgba(177,74,47,0.08)] px-4 py-3 text-sm">
            {t("reconciliation.externalPeriodMissing")}
          </p>
        ) : null}
      </Card>

      {report.receiptConflicts.length > 0 ? (
        <Card className="grid min-w-0 gap-3 rounded-[24px] p-4 sm:rounded-[34px] sm:p-6">
          <h2 className="font-[family-name:var(--font-display)] text-[clamp(1.375rem,4vw,2rem)] leading-tight tracking-[-0.04em] [overflow-wrap:anywhere]">
            {t("reconciliation.receiptConflicts")}
          </h2>
          <ul className="grid gap-2">
            {report.receiptConflicts.map((conflict) => (
              <li key={conflict.lineId}>
                <Link
                  className="flex min-h-11 items-center justify-between gap-3 rounded-xl border border-[color:var(--line)] px-3 py-2.5 text-sm [overflow-wrap:anywhere] hover:bg-[color:var(--panel-strong)] sm:text-base"
                  href={{
                    pathname: "/dashboard/publication-issue-mappings",
                    query: { documentId: conflict.documentId, filter: "document-unmatched" },
                    hash: `publication-issue-${conflict.publicationIssueId}`,
                  }}
                  locale={locale}
                >
                  <span>
                    {t("reconciliation.receiptConflictLink", {
                      document: conflict.documentLabel,
                      edition: conflict.externalEditionName,
                      number: conflict.expectedIssueNumber,
                    })}
                  </span>
                  <ChevronRight
                    aria-hidden="true"
                    className="size-4 shrink-0 text-[color:var(--ink-soft)]"
                  />
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      <Card className="grid min-w-0 gap-4 rounded-[24px] p-4 sm:rounded-[34px] sm:p-6">
        <div>
          <h2 className="font-[family-name:var(--font-display)] text-2xl tracking-[-0.04em] sm:text-3xl">
            {t("reconciliation.mismatchesTitle")}
          </h2>
          <p className="muted">{t("reconciliation.mismatchesDescription")}</p>
        </div>
        <ReconciliationTable
          emptyLabel={t("reconciliation.emptyMismatches")}
          formatter={formatter}
          formatCalculatedAmount={formatCalculatedAmount}
          labels={tableLabels}
          missingLabel={t("reconciliation.missing")}
          rows={report.mismatches}
        />
      </Card>

      <Card className="grid min-w-0 gap-4 rounded-[24px] p-4 sm:rounded-[34px] sm:p-6">
        <div>
          <h2 className="font-[family-name:var(--font-display)] text-2xl tracking-[-0.04em] sm:text-3xl">
            {t("reconciliation.matchesTitle")}
          </h2>
          <p className="muted">{t("reconciliation.matchesDescription")}</p>
        </div>
        <ReconciliationTable
          emptyLabel={t("reconciliation.emptyMatches")}
          formatter={formatter}
          formatCalculatedAmount={formatCalculatedAmount}
          labels={tableLabels}
          missingLabel={t("reconciliation.missing")}
          rows={report.matches}
        />
      </Card>
    </div>
  );
}
