"use client";

import {
  ArrowUpDown,
  CalendarRange,
  ChevronDown,
  ClipboardCheck,
  LoaderCircle,
  Minus,
  Plus,
  ScanText,
  SlidersHorizontal,
} from "lucide-react";
import { useTranslations } from "next-intl";
import { Fragment, useDeferredValue, useState, useTransition } from "react";

import { DeleteDocumentButton } from "@/app/(app)/dashboard/DeleteDocumentButton";
import { selectInvoiceVersion } from "@/app/actions/documents";
import { MappingStatusIcon } from "@/components/documents/mapping-status-icon";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableShell,
} from "@/components/ui/table";
import { Link, useRouter } from "@/i18n/navigation";
import type { AppLocale } from "@/i18n/routing";
import type { MappingStatusKey } from "@/lib/documents/mapping-status";
import { formatRegistryMoneyTotals, getRegistryReconciliationPath } from "@/lib/documents/registry";
import { cn } from "@/lib/utils";

type RegistryDocumentRow = {
  id: number;
  documentTypeId: number;
  documentTypeName: string;
  label: string;
  documentSearchValue: string;
  documentDateIso: string | null;
  supplierTaxId: string | null;
  supplierName: string | null;
  recipientName: string | null;
  totalAmount: string | null;
  totalAmountValue: number | null;
  totalAmountRaw: string | null;
  currency: string;
  mappingStatus: MappingStatusKey;
  reviewRequired: boolean;
  partySelectionRequired: boolean;
  lineItemsCount: number;
  hasTaxInvoice: boolean;
  versionHistory: Array<{
    id: number;
    sourceFileName: string;
    documentNumber: string;
    documentDate: string;
    supplierName: string;
    recipientName: string;
    totalAmount: string;
    revision: number;
    isCurrent: boolean;
  }>;
};

type RegistryMonthGroup = {
  key: string;
  title: string;
  count: number;
  documents: RegistryDocumentRow[];
};

type SearchKey = "document" | "amount" | "rows";
type SearchQueries = Record<SearchKey, string>;
type SortKey = "label" | "supplierName" | "recipientName" | "totalAmountValue";
type SortDirection = "ascending" | "descending";

const mappingStatusKeys = [
  "unparsed",
  "unmatched",
  "partiallyMatched",
  "fullyMatched",
] as const satisfies readonly MappingStatusKey[];

const mobileFieldLabelClassName = "muted mb-0.5 block text-xs font-medium min-[901px]:hidden";

type DocumentRegistryProps = {
  locale: AppLocale;
  pendingLabel: string;
  emptyRegistryLabel: string;
  emptySearchLabel: string;
  searchPlaceholder: string;
  searchLabels: Record<SearchKey | "supplier" | "recipient", string>;
  dateRangeLabels: { title: string; from: string; to: string; clear: string };
  supplierFilterPlaceholder: string;
  recipientFilterPlaceholder: string;
  supplierNames: string[];
  recipientNames: string[];
  typeFilterLabel: string;
  typeFilterPlaceholder: string;
  documentTypes: Array<{ id: number; name: string }>;
  statusFilterLabel: string;
  statusFilterPlaceholder: string;
  sortLabels: {
    ascending: string;
    descending: string;
  };
  sortAlphabet: string;
  actionableSectionTitle: string;
  completedSectionTitle: string;
  completedMonthToggleLabel: string;
  canDeleteDocuments: boolean;
  reconciliationLabel: string;
  tableLabels: {
    document: string;
    type: string;
    supplier: string;
    recipient: string;
    amount: string;
    status: string;
    rows: string;
    taxInvoice: string;
    actions: string;
  };
  mappingStatusLabels: Record<MappingStatusKey, string>;
  versionHistoryLabels: {
    toggle: string;
    title: string;
    current: string;
    makeCurrent: string;
    selectionFailed: string;
    number: string;
    date: string;
    supplier: string;
    recipient: string;
  };
  actionableDocuments: RegistryDocumentRow[];
  completedGroups: RegistryMonthGroup[];
};

function SortDirectionArrow({ direction }: { direction: SortDirection }) {
  const isAscending = direction === "ascending";

  return (
    <svg
      aria-hidden="true"
      className="row-span-2 size-3.5 self-center"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2"
      viewBox="0 0 24 24"
    >
      {isAscending ? (
        <>
          <path d="m16 16-4 4-4-4" />
          <path d="M12 20V4" />
        </>
      ) : (
        <>
          <path d="m8 8 4-4 4 4" />
          <path d="M12 4v16" />
        </>
      )}
    </svg>
  );
}

function DocumentTypeFilter({
  documentTypes,
  label,
  onChange,
  placeholder,
  value,
}: {
  documentTypes: DocumentRegistryProps["documentTypes"];
  label: string;
  onChange: (value: number | null) => void;
  placeholder: string;
  value: number | null;
}) {
  const [open, setOpen] = useState(false);
  const selectedType = documentTypes.find((documentType) => documentType.id === value) ?? null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          aria-label={label}
          className="h-9 w-full min-w-0 justify-between rounded-xl px-3 text-xs max-[901px]:min-h-11"
          size="xs"
          type="button"
          variant="outline"
        >
          <span className={selectedType ? "truncate" : "muted truncate"}>
            {selectedType?.name ?? placeholder}
          </span>
          <ChevronDown aria-hidden="true" className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[17rem] max-w-[calc(100vw-2rem)] p-1.5">
        <div className="grid">
          <Button
            className="justify-start px-3 text-xs max-[901px]:min-h-11"
            onClick={() => {
              onChange(null);
              setOpen(false);
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            {placeholder}
          </Button>
          {documentTypes.map((documentType) => (
            <Button
              key={documentType.id}
              className="justify-start px-3 text-xs max-[901px]:min-h-11"
              onClick={() => {
                onChange(documentType.id);
                setOpen(false);
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              {documentType.name}
            </Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function PartyNameFilter({
  label,
  names,
  onChange,
  placeholder,
  value,
}: {
  label: string;
  names: string[];
  onChange: (value: string | null) => void;
  placeholder: string;
  value: string | null;
}) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          aria-label={label}
          className="h-9 w-full min-w-0 justify-between rounded-xl px-3 text-xs max-[901px]:min-h-11"
          size="xs"
          type="button"
          variant="outline"
        >
          <span className={value ? "truncate" : "muted truncate"}>{value ?? placeholder}</span>
          <ChevronDown aria-hidden="true" className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[17rem] max-w-[calc(100vw-2rem)] p-1.5">
        <div className="grid max-h-72 overflow-y-auto">
          <Button
            className="justify-start px-3 text-xs max-[901px]:min-h-11"
            onClick={() => {
              onChange(null);
              setOpen(false);
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            {placeholder}
          </Button>
          {names.map((name) => (
            <Button
              key={name}
              className="h-auto justify-start px-3 py-2 text-left text-xs whitespace-normal"
              onClick={() => {
                onChange(name);
                setOpen(false);
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              {name}
            </Button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function SortableTableHead({
  children,
  sortDirection,
  sortKey,
  onSort,
  sortAlphabet,
  sortLabels,
}: {
  children: string;
  sortDirection: SortDirection | null;
  sortKey: SortKey;
  onSort: (sortKey: SortKey) => void;
  sortAlphabet: string;
  sortLabels: DocumentRegistryProps["sortLabels"];
}) {
  const nextSortLabel =
    sortDirection === "ascending" ? sortLabels.descending : sortLabels.ascending;
  const [alphabetStart, alphabetEnd] = sortAlphabet.split("–");
  const [topLetter, bottomLetter] =
    sortDirection === "ascending" ? [alphabetStart, alphabetEnd] : [alphabetEnd, alphabetStart];

  return (
    <TableHead aria-sort={sortDirection ?? "none"}>
      <Button
        aria-label={`${children}: ${nextSortLabel}`}
        className="-mx-2 -my-1 h-auto rounded-lg px-2 py-1 text-[0.8rem] font-semibold tracking-[0.08em] uppercase"
        onClick={() => onSort(sortKey)}
        size="xs"
        variant="ghost"
      >
        {children}
        {sortDirection ? (
          <span
            aria-hidden="true"
            className="inline-grid grid-cols-[0.875rem_auto] grid-rows-2 items-center gap-x-px text-[0.5rem] leading-[0.46rem] tracking-normal"
          >
            <SortDirectionArrow direction={sortDirection} />
            <span className="col-start-2">{topLetter}</span>
            <span className="col-start-2 row-start-2">{bottomLetter}</span>
          </span>
        ) : (
          <ArrowUpDown aria-hidden="true" className="size-3.5 text-[color:var(--ink-soft)]" />
        )}
      </Button>
    </TableHead>
  );
}

function RegistrySearchInput({
  label,
  onChange,
  placeholder,
  value,
}: {
  label: string;
  onChange: (value: string) => void;
  placeholder: string;
  value: string;
}) {
  return (
    <Input
      aria-label={label}
      className="h-9 min-w-0 rounded-xl px-3 py-2 max-[901px]:min-h-11 max-[901px]:text-base min-[901px]:text-xs"
      onChange={(event) => onChange(event.target.value)}
      placeholder={placeholder}
      type="search"
      value={value}
    />
  );
}

function DocumentDateRangeFilter({
  from,
  labels,
  onFromChange,
  onToChange,
  to,
}: {
  from: string;
  labels: DocumentRegistryProps["dateRangeLabels"];
  onFromChange: (value: string) => void;
  onToChange: (value: string) => void;
  to: string;
}) {
  const isActive = Boolean(from || to);

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          aria-label={labels.title}
          className="h-9 shrink-0 rounded-xl max-[901px]:size-11"
          size="icon-sm"
          title={labels.title}
          type="button"
          variant={isActive ? "secondary" : "outline"}
        >
          <CalendarRange aria-hidden="true" className="size-4" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="grid w-[17rem] max-w-[calc(100vw-2rem)] gap-3 p-3">
        <strong className="text-sm">{labels.title}</strong>
        <label className="grid gap-1 text-xs">
          <span>{labels.from}</span>
          <Input
            className="h-9 rounded-xl px-3 max-[901px]:min-h-11 max-[901px]:text-base min-[901px]:text-xs"
            max={to || undefined}
            onChange={(event) => onFromChange(event.target.value)}
            type="date"
            value={from}
          />
        </label>
        <label className="grid gap-1 text-xs">
          <span>{labels.to}</span>
          <Input
            className="h-9 rounded-xl px-3 max-[901px]:min-h-11 max-[901px]:text-base min-[901px]:text-xs"
            min={from || undefined}
            onChange={(event) => onToChange(event.target.value)}
            type="date"
            value={to}
          />
        </label>
        {isActive ? (
          <Button
            className="justify-self-start"
            onClick={() => {
              onFromChange("");
              onToChange("");
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            {labels.clear}
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

function StatusFilter({
  label,
  mappingStatusLabels,
  onChange,
  onReviewChange,
  placeholder,
  reviewOnly,
  value,
}: {
  label: string;
  mappingStatusLabels: Record<MappingStatusKey, string>;
  onChange: (value: MappingStatusKey | null) => void;
  onReviewChange: (value: boolean) => void;
  placeholder: string;
  reviewOnly: boolean;
  value: MappingStatusKey | null;
}) {
  const review = useTranslations("DocumentReview");
  const [open, setOpen] = useState(false);
  const selectedStatus = value ? mappingStatusLabels[value] : null;
  const reviewLabel = review("reviewStatus");
  const filterActive = value !== null || reviewOnly;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          aria-description={
            [selectedStatus, reviewOnly ? reviewLabel : null].filter(Boolean).join(" · ") ||
            undefined
          }
          aria-label={label}
          className="h-9 w-full min-w-0 justify-between rounded-xl px-3 text-xs max-[901px]:min-h-11"
          size="xs"
          type="button"
          variant="outline"
        >
          <span className="flex min-w-0 items-center gap-2 truncate">
            {reviewOnly ? (
              <ScanText
                aria-hidden="true"
                className="size-3.5 shrink-0 text-[color:var(--accent-strong)]"
              />
            ) : null}
            {value ? (
              <span aria-hidden="true" className="inline-flex shrink-0">
                <MappingStatusIcon label={mappingStatusLabels[value]} status={value} />
              </span>
            ) : null}
            <span className={filterActive ? "truncate" : "muted truncate"}>
              {selectedStatus ?? (reviewOnly ? review("needsReview") : placeholder)}
            </span>
          </span>
          <ChevronDown aria-hidden="true" className="size-3.5" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[17rem] max-w-[calc(100vw-2rem)] p-1.5">
        <div className="grid">
          <Button
            className="justify-start px-3 text-xs max-[901px]:min-h-11"
            onClick={() => {
              onChange(null);
              onReviewChange(false);
              setOpen(false);
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            {placeholder}
          </Button>
          {mappingStatusKeys.map((status) => (
            <Button
              key={status}
              className="justify-start px-3 text-xs max-[901px]:min-h-11"
              onClick={() => {
                onChange(status);
                setOpen(false);
              }}
              size="sm"
              type="button"
              variant="ghost"
            >
              <span aria-hidden="true" className="inline-flex shrink-0">
                <MappingStatusIcon label={mappingStatusLabels[status]} status={status} />
              </span>
              {mappingStatusLabels[status]}
            </Button>
          ))}
          <label className="mt-1 flex cursor-pointer items-center gap-2 border-t border-[color:var(--line)] px-3 pt-2 pb-1 text-xs font-medium max-[901px]:min-h-11">
            <input
              checked={reviewOnly}
              className="size-3.5 shrink-0 accent-[color:var(--accent-strong)]"
              onChange={(event) => onReviewChange(event.target.checked)}
              type="checkbox"
            />
            {reviewLabel}
          </label>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function RegistryDocumentTableRow({
  canDeleteDocuments,
  document,
  locale,
  pendingLabel,
  mappingStatusLabels,
  tableLabels,
  versionHistoryLabels,
}: {
  canDeleteDocuments: boolean;
  document: RegistryDocumentRow;
  locale: AppLocale;
  pendingLabel: string;
  mappingStatusLabels: Record<MappingStatusKey, string>;
  tableLabels: DocumentRegistryProps["tableLabels"];
  versionHistoryLabels: DocumentRegistryProps["versionHistoryLabels"];
}) {
  const review = useTranslations("DocumentReview");
  const router = useRouter();
  const [isVersionHistoryOpen, setIsVersionHistoryOpen] = useState(false);
  const [isVersionSelectionPending, startVersionSelectionTransition] = useTransition();
  const [versionSelectionError, setVersionSelectionError] = useState<string | null>(null);
  const href = `/dashboard/documents/${document.id}`;
  const rowCellClassName =
    "min-w-0 px-0 py-0 min-[901px]:table-cell min-[901px]:px-4 min-[901px]:py-[14px] min-[901px]:transition-colors min-[901px]:group-hover:bg-[rgba(177,74,47,0.08)]";
  const rowLinkClassName =
    "block [overflow-wrap:anywhere] min-[901px]:-mx-2 min-[901px]:-my-[14px] min-[901px]:px-2 min-[901px]:py-[14px] min-[1400px]:-mx-4 min-[1400px]:px-4 focus-visible:bg-[rgba(177,74,47,0.08)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--accent)] focus-visible:ring-inset";
  const hasVersionHistory = document.versionHistory.length > 1;

  const selectVersion = (documentId: number) => {
    startVersionSelectionTransition(async () => {
      try {
        const result = await selectInvoiceVersion({ documentId, locale });

        if (result.errorKey) {
          setVersionSelectionError(versionHistoryLabels.selectionFailed);
          return;
        }

        setVersionSelectionError(null);
        router.refresh();
      } catch {
        setVersionSelectionError(versionHistoryLabels.selectionFailed);
      }
    });
  };

  return (
    <Fragment>
      <TableRow className="group grid min-w-0 grid-cols-2 gap-x-3 gap-y-3 p-3 text-sm min-[901px]:table-row min-[901px]:p-0 min-[901px]:text-base">
        <TableCell className={cn(rowCellClassName, "col-span-2 block")}>
          <div className="flex items-start gap-1">
            <Link className={`${rowLinkClassName} min-w-0 flex-1`} href={href} locale={locale}>
              <strong>{document.label}</strong>
              <span className="muted mt-1 block text-xs min-[901px]:hidden">
                {document.documentTypeName}
              </span>
              {document.supplierTaxId ? (
                <span className="muted block max-[901px]:text-xs">{document.supplierTaxId}</span>
              ) : null}
            </Link>
            {hasVersionHistory ? (
              <Button
                aria-expanded={isVersionHistoryOpen}
                aria-label={versionHistoryLabels.toggle}
                className="shrink-0 max-[901px]:size-11 min-[901px]:mt-1"
                onClick={() => setIsVersionHistoryOpen((open) => !open)}
                size="icon-xs"
                type="button"
                variant="ghost"
              >
                {isVersionHistoryOpen ? <Minus /> : <Plus />}
              </Button>
            ) : null}
          </div>
        </TableCell>
        <TableCell className={cn(rowCellClassName, "hidden min-[901px]:table-cell")}>
          <Link className={rowLinkClassName} href={href} locale={locale}>
            {document.documentTypeName}
          </Link>
        </TableCell>
        <TableCell className={cn(rowCellClassName, "block")}>
          <span className={mobileFieldLabelClassName}>{tableLabels.supplier}</span>
          <Link
            className={rowLinkClassName}
            href={
              document.partySelectionRequired && !document.supplierName ? `${href}/review` : href
            }
            locale={locale}
          >
            {document.supplierName ??
              (document.partySelectionRequired ? review("chooseSupplier") : pendingLabel)}
          </Link>
        </TableCell>
        <TableCell className={cn(rowCellClassName, "block")}>
          <span className={mobileFieldLabelClassName}>{tableLabels.recipient}</span>
          <Link
            className={rowLinkClassName}
            href={
              document.partySelectionRequired && !document.recipientName ? `${href}/review` : href
            }
            locale={locale}
          >
            {document.recipientName ??
              (document.partySelectionRequired ? review("chooseRecipient") : pendingLabel)}
          </Link>
        </TableCell>
        <TableCell className={cn(rowCellClassName, "block")}>
          <span className={mobileFieldLabelClassName}>{tableLabels.amount}</span>
          <Link
            className={cn(rowLinkClassName, "max-[901px]:font-semibold max-[901px]:tabular-nums")}
            href={href}
            locale={locale}
          >
            {document.totalAmount ?? pendingLabel}
          </Link>
        </TableCell>
        <TableCell className={cn(rowCellClassName, "block")}>
          <span className={mobileFieldLabelClassName}>{tableLabels.status}</span>
          <div className="flex items-center gap-1.5">
            <MappingStatusIcon
              className="shrink-0"
              label={mappingStatusLabels[document.mappingStatus]}
              status={document.mappingStatus}
            />
            <span aria-hidden="true" className="min-[901px]:hidden">
              {mappingStatusLabels[document.mappingStatus]}
            </span>
          </div>
          {document.reviewRequired ? (
            <Link
              href={`/dashboard/documents/${document.id}/review`}
              locale={locale}
              className="mt-1 block text-xs font-semibold text-[color:var(--accent-strong)] underline underline-offset-4 min-[901px]:mt-2"
            >
              {review(document.partySelectionRequired ? "partyReviewStatus" : "reviewStatus")}
            </Link>
          ) : null}
        </TableCell>
        <TableCell className={cn(rowCellClassName, "block")}>
          <span className={mobileFieldLabelClassName}>{tableLabels.rows}</span>
          {document.lineItemsCount}
        </TableCell>
        <TableCell className={cn(rowCellClassName, "block")}>
          <span className={mobileFieldLabelClassName}>{tableLabels.taxInvoice}</span>
          {document.hasTaxInvoice ? "✓" : "—"}
        </TableCell>
        <TableCell
          className={cn(
            rowCellClassName,
            "col-span-2 justify-end max-[901px]:[&_[data-slot=button]]:h-11",
            canDeleteDocuments ? "flex" : "hidden",
          )}
          data-row-action
        >
          {canDeleteDocuments ? (
            <DeleteDocumentButton documentId={document.id} locale={locale} />
          ) : null}
        </TableCell>
      </TableRow>
      {hasVersionHistory && isVersionHistoryOpen ? (
        <TableRow className="block bg-[color:var(--panel-strong)] min-[901px]:table-row">
          <TableCell
            className="block min-w-0 px-3 min-[901px]:table-cell min-[901px]:px-4"
            colSpan={9}
          >
            <div className="grid gap-3 p-1">
              <strong className="text-sm">{versionHistoryLabels.title}</strong>
              <div className="grid gap-2 lg:grid-cols-2">
                {document.versionHistory.map((version) => (
                  <section
                    className="grid gap-1 rounded-xl border border-[color:var(--line)] bg-[color:var(--panel)] p-3 text-sm"
                    key={version.id}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <strong className="min-w-0 [overflow-wrap:anywhere]">
                        {version.sourceFileName}
                      </strong>
                      {version.isCurrent ? (
                        <span className="shrink-0 text-xs font-semibold text-[color:var(--success)]">
                          {versionHistoryLabels.current}
                        </span>
                      ) : null}
                    </div>
                    <span className="muted [overflow-wrap:anywhere]">
                      {versionHistoryLabels.number.replace("{value}", version.documentNumber)}
                    </span>
                    <span className="muted">
                      {versionHistoryLabels.date.replace("{value}", version.documentDate)}
                    </span>
                    <span className="muted [overflow-wrap:anywhere]">
                      {versionHistoryLabels.supplier.replace("{value}", version.supplierName)}
                    </span>
                    <span className="muted [overflow-wrap:anywhere]">
                      {versionHistoryLabels.recipient.replace("{value}", version.recipientName)}
                    </span>
                    <span className="font-semibold tabular-nums">{version.totalAmount}</span>
                    {!version.isCurrent ? (
                      <div className="flex flex-wrap gap-2 pt-1 max-[901px]:[&_[data-slot=button]]:min-h-11">
                        <Button
                          className="max-[901px]:h-auto max-[901px]:min-h-11 max-[901px]:whitespace-normal"
                          disabled={isVersionSelectionPending}
                          onClick={() => selectVersion(version.id)}
                          size="sm"
                          type="button"
                          variant="outline"
                        >
                          {isVersionSelectionPending ? (
                            <LoaderCircle className="animate-spin" />
                          ) : null}
                          {versionHistoryLabels.makeCurrent}
                        </Button>
                        {canDeleteDocuments ? (
                          <DeleteDocumentButton documentId={version.id} locale={locale} />
                        ) : null}
                      </div>
                    ) : null}
                  </section>
                ))}
              </div>
              {versionSelectionError ? (
                <p className="text-sm text-[color:var(--destructive)]" role="alert">
                  {versionSelectionError}
                </p>
              ) : null}
            </div>
          </TableCell>
        </TableRow>
      ) : null}
    </Fragment>
  );
}

function RegistrySectionRow({
  title,
  colSpan,
  total,
}: {
  title: string;
  colSpan: number;
  total?: string;
}) {
  if (total) {
    return (
      <TableRow className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-start bg-[color:var(--panel-strong)] min-[901px]:table-row">
        <TableCell
          className="block px-3 py-3 text-xs font-semibold tracking-[0.08em] uppercase min-[901px]:table-cell min-[901px]:px-4"
          colSpan={4}
        >
          {title}
        </TableCell>
        <TableCell className="block min-w-0 px-3 py-3 text-right text-xs font-semibold normal-case tracking-normal tabular-nums [overflow-wrap:anywhere] min-[901px]:table-cell min-[901px]:px-4 min-[901px]:text-left min-[901px]:text-sm min-[901px]:whitespace-nowrap">
          {total}
        </TableCell>
        <TableCell className="hidden min-[901px]:table-cell" colSpan={colSpan - 5} />
      </TableRow>
    );
  }

  return (
    <TableRow className="block bg-[color:var(--panel-strong)] min-[901px]:table-row">
      <TableCell
        className="block px-3 py-3 text-xs font-semibold tracking-[0.08em] uppercase min-[901px]:table-cell min-[901px]:px-4"
        colSpan={colSpan}
      >
        {title}
      </TableCell>
    </TableRow>
  );
}

export function DocumentRegistry({
  locale,
  pendingLabel,
  emptyRegistryLabel,
  emptySearchLabel,
  searchPlaceholder,
  searchLabels,
  dateRangeLabels,
  supplierFilterPlaceholder,
  recipientFilterPlaceholder,
  supplierNames,
  recipientNames,
  typeFilterLabel,
  typeFilterPlaceholder,
  documentTypes,
  statusFilterLabel,
  statusFilterPlaceholder,
  sortAlphabet,
  sortLabels,
  actionableSectionTitle,
  completedSectionTitle,
  completedMonthToggleLabel,
  canDeleteDocuments,
  reconciliationLabel,
  tableLabels,
  mappingStatusLabels,
  versionHistoryLabels,
  actionableDocuments,
  completedGroups,
}: DocumentRegistryProps) {
  const dashboard = useTranslations("Dashboard");
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [reviewOnly, setReviewOnly] = useState(false);
  const [openMonthKey, setOpenMonthKey] = useState<string | null>(null);
  const [searchQueries, setSearchQueries] = useState<SearchQueries>({
    document: "",
    amount: "",
    rows: "",
  });
  const [supplierFilter, setSupplierFilter] = useState<string | null>(null);
  const [documentDateFrom, setDocumentDateFrom] = useState("");
  const [documentDateTo, setDocumentDateTo] = useState("");
  const [recipientFilter, setRecipientFilter] = useState<string | null>(null);
  const [typeFilter, setTypeFilter] = useState<number | null>(null);
  const [statusFilter, setStatusFilter] = useState<MappingStatusKey | null>(null);
  const [sortKey, setSortKey] = useState<SortKey | null>(null);
  const [sortDirection, setSortDirection] = useState<SortDirection>("ascending");
  const deferredSearchQueries = useDeferredValue(searchQueries);
  const normalizedSearchQueries: SearchQueries = {
    document: deferredSearchQueries.document.trim().toLocaleLowerCase(locale),
    amount: deferredSearchQueries.amount.trim().toLocaleLowerCase(locale),
    rows: deferredSearchQueries.rows.trim().toLocaleLowerCase(locale),
  };
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });

  const matchesSearch = (document: RegistryDocumentRow) =>
    (!normalizedSearchQueries.document ||
      document.documentSearchValue
        .toLocaleLowerCase(locale)
        .includes(normalizedSearchQueries.document)) &&
    (!documentDateFrom ||
      (document.documentDateIso !== null && document.documentDateIso >= documentDateFrom)) &&
    (!documentDateTo ||
      (document.documentDateIso !== null && document.documentDateIso <= documentDateTo)) &&
    (!typeFilter || document.documentTypeId === typeFilter) &&
    (!supplierFilter || document.supplierName === supplierFilter) &&
    (!recipientFilter || document.recipientName === recipientFilter) &&
    (!normalizedSearchQueries.amount ||
      document.totalAmount?.toLocaleLowerCase(locale).includes(normalizedSearchQueries.amount)) &&
    (!statusFilter || document.mappingStatus === statusFilter) &&
    (!reviewOnly || document.reviewRequired) &&
    (!normalizedSearchQueries.rows ||
      String(document.lineItemsCount)
        .toLocaleLowerCase(locale)
        .includes(normalizedSearchQueries.rows));

  const sortDocuments = (documents: RegistryDocumentRow[]) => {
    if (!sortKey) {
      return documents;
    }

    return [...documents].sort((left, right) => {
      if (sortKey === "totalAmountValue") {
        if (left.totalAmountValue === null) {
          return right.totalAmountValue === null ? 0 : 1;
        }

        if (right.totalAmountValue === null) {
          return -1;
        }

        const result = left.totalAmountValue - right.totalAmountValue;
        return sortDirection === "ascending" ? result : -result;
      }

      const result = collator.compare(left[sortKey] ?? "", right[sortKey] ?? "");
      return sortDirection === "ascending" ? result : -result;
    });
  };

  const filteredActionableDocuments = sortDocuments(actionableDocuments.filter(matchesSearch));
  const filteredCompletedGroups = completedGroups.flatMap((group) => {
    const documents = sortDocuments(group.documents.filter(matchesSearch));
    const total = formatRegistryMoneyTotals({ documents, locale });

    return documents.length > 0 ? [{ ...group, count: documents.length, documents, total }] : [];
  });
  const unallocatedTotal = formatRegistryMoneyTotals({
    documents: filteredActionableDocuments,
    locale,
  });
  const hasDocuments = filteredActionableDocuments.length > 0 || filteredCompletedGroups.length > 0;
  const hasActiveSearch =
    reviewOnly ||
    typeFilter !== null ||
    statusFilter !== null ||
    supplierFilter !== null ||
    recipientFilter !== null ||
    Boolean(documentDateFrom || documentDateTo) ||
    Object.values(searchQueries).some((query) => Boolean(query.trim()));
  const hasAdditionalFilters = Boolean(
    reviewOnly ||
      statusFilter ||
      typeFilter ||
      supplierFilter ||
      recipientFilter ||
      searchQueries.amount.trim() ||
      searchQueries.rows.trim() ||
      sortKey,
  );
  const sortOptions = [
    { key: "label", label: tableLabels.document },
    { key: "supplierName", label: tableLabels.supplier },
    { key: "recipientName", label: tableLabels.recipient },
    { key: "totalAmountValue", label: tableLabels.amount },
  ] as const satisfies readonly { key: SortKey; label: string }[];
  const mobileFilterCellClassName = cn(
    "min-w-0 p-0 normal-case tracking-normal min-[901px]:table-cell min-[901px]:p-2",
    mobileFiltersOpen ? "block" : "hidden",
  );

  const handleSearchChange = (key: SearchKey, value: string) => {
    setSearchQueries((queries) => ({ ...queries, [key]: value }));
  };

  const handleSort = (nextSortKey: SortKey) => {
    if (nextSortKey === sortKey) {
      setSortDirection((direction) => (direction === "ascending" ? "descending" : "ascending"));
      return;
    }

    setSortKey(nextSortKey);
    setSortDirection("ascending");
  };

  return (
    <div className="grid min-w-0">
      <TableShell>
        <Table className="registry-table block min-[901px]:table">
          <TableHeader className="block min-[901px]:table-header-group">
            <TableRow className="hidden min-[901px]:table-row">
              <SortableTableHead
                onSort={handleSort}
                sortDirection={sortKey === "label" ? sortDirection : null}
                sortKey="label"
                sortAlphabet={sortAlphabet}
                sortLabels={sortLabels}
              >
                {tableLabels.document}
              </SortableTableHead>
              <TableHead>{tableLabels.type}</TableHead>
              <SortableTableHead
                onSort={handleSort}
                sortDirection={sortKey === "supplierName" ? sortDirection : null}
                sortKey="supplierName"
                sortAlphabet={sortAlphabet}
                sortLabels={sortLabels}
              >
                {tableLabels.supplier}
              </SortableTableHead>
              <SortableTableHead
                onSort={handleSort}
                sortDirection={sortKey === "recipientName" ? sortDirection : null}
                sortKey="recipientName"
                sortAlphabet={sortAlphabet}
                sortLabels={sortLabels}
              >
                {tableLabels.recipient}
              </SortableTableHead>
              <SortableTableHead
                onSort={handleSort}
                sortDirection={sortKey === "totalAmountValue" ? sortDirection : null}
                sortKey="totalAmountValue"
                sortAlphabet={sortAlphabet}
                sortLabels={sortLabels}
              >
                {tableLabels.amount}
              </SortableTableHead>
              <TableHead>{tableLabels.status}</TableHead>
              <TableHead>{tableLabels.rows}</TableHead>
              <TableHead>{tableLabels.taxInvoice}</TableHead>
              <TableHead>{tableLabels.actions}</TableHead>
            </TableRow>
            <TableRow className="grid grid-cols-2 gap-2 bg-[color:var(--panel-strong)] p-3 min-[901px]:table-row min-[901px]:p-0">
              <TableHead className="col-span-2 block min-w-0 p-0 normal-case tracking-normal min-[901px]:table-cell min-[901px]:p-2">
                <div className="flex items-center gap-1">
                  <RegistrySearchInput
                    label={searchLabels.document}
                    onChange={(value) => handleSearchChange("document", value)}
                    placeholder={searchPlaceholder}
                    value={searchQueries.document}
                  />
                  <DocumentDateRangeFilter
                    from={documentDateFrom}
                    labels={dateRangeLabels}
                    onFromChange={setDocumentDateFrom}
                    onToChange={setDocumentDateTo}
                    to={documentDateTo}
                  />
                </div>
              </TableHead>
              <TableHead className="col-span-2 block p-0 normal-case tracking-normal min-[901px]:hidden">
                <Button
                  aria-expanded={mobileFiltersOpen}
                  className="min-h-11 w-full justify-between rounded-xl"
                  onClick={() => setMobileFiltersOpen((shown) => !shown)}
                  size="sm"
                  type="button"
                  variant={hasAdditionalFilters ? "secondary" : "outline"}
                >
                  <span className="flex items-center gap-2">
                    <SlidersHorizontal aria-hidden="true" className="size-4" />
                    {dashboard("registryFilters")}
                    {hasAdditionalFilters ? (
                      <span
                        aria-hidden="true"
                        className="size-1.5 rounded-full bg-[color:var(--accent)]"
                      />
                    ) : null}
                  </span>
                  <ChevronDown
                    aria-hidden="true"
                    className={cn("size-4", mobileFiltersOpen && "rotate-180")}
                  />
                </Button>
              </TableHead>
              <TableHead className={mobileFilterCellClassName}>
                <span className={mobileFieldLabelClassName}>{tableLabels.type}</span>
                <DocumentTypeFilter
                  documentTypes={documentTypes}
                  label={typeFilterLabel}
                  onChange={setTypeFilter}
                  placeholder={typeFilterPlaceholder}
                  value={typeFilter}
                />
              </TableHead>
              <TableHead className={mobileFilterCellClassName}>
                <span className={mobileFieldLabelClassName}>{tableLabels.supplier}</span>
                <PartyNameFilter
                  label={searchLabels.supplier}
                  names={supplierNames}
                  onChange={setSupplierFilter}
                  placeholder={supplierFilterPlaceholder}
                  value={supplierFilter}
                />
              </TableHead>
              <TableHead className={mobileFilterCellClassName}>
                <span className={mobileFieldLabelClassName}>{tableLabels.recipient}</span>
                <PartyNameFilter
                  label={searchLabels.recipient}
                  names={recipientNames}
                  onChange={setRecipientFilter}
                  placeholder={recipientFilterPlaceholder}
                  value={recipientFilter}
                />
              </TableHead>
              <TableHead className={mobileFilterCellClassName}>
                <span className={mobileFieldLabelClassName}>{tableLabels.amount}</span>
                <RegistrySearchInput
                  label={searchLabels.amount}
                  onChange={(value) => handleSearchChange("amount", value)}
                  placeholder={searchPlaceholder}
                  value={searchQueries.amount}
                />
              </TableHead>
              <TableHead className={mobileFilterCellClassName}>
                <span className={mobileFieldLabelClassName}>{tableLabels.status}</span>
                <StatusFilter
                  label={statusFilterLabel}
                  mappingStatusLabels={mappingStatusLabels}
                  onChange={setStatusFilter}
                  onReviewChange={setReviewOnly}
                  placeholder={statusFilterPlaceholder}
                  reviewOnly={reviewOnly}
                  value={statusFilter}
                />
              </TableHead>
              <TableHead className={mobileFilterCellClassName}>
                <span className={mobileFieldLabelClassName}>{tableLabels.rows}</span>
                <RegistrySearchInput
                  label={searchLabels.rows}
                  onChange={(value) => handleSearchChange("rows", value)}
                  placeholder={searchPlaceholder}
                  value={searchQueries.rows}
                />
              </TableHead>
              {mobileFiltersOpen ? (
                <TableHead className="col-span-2 block p-0 normal-case tracking-normal min-[901px]:hidden">
                  <div className="flex items-center gap-2">
                    <Select
                      onValueChange={(value) => {
                        setSortKey(sortOptions.find((option) => option.key === value)?.key ?? null);
                        setSortDirection("ascending");
                      }}
                      value={sortKey ?? ""}
                    >
                      <SelectTrigger
                        aria-label={dashboard("registrySortBy")}
                        className="h-11 min-w-0 rounded-xl px-3 text-xs"
                      >
                        <SelectValue placeholder={dashboard("registrySortBy")} />
                      </SelectTrigger>
                      <SelectContent>
                        {sortOptions.map((option) => (
                          <SelectItem key={option.key} value={option.key}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {sortKey ? (
                      <Button
                        aria-label={
                          sortDirection === "ascending"
                            ? sortLabels.descending
                            : sortLabels.ascending
                        }
                        className="size-11 shrink-0 rounded-xl"
                        onClick={() => handleSort(sortKey)}
                        size="icon"
                        type="button"
                        variant="outline"
                      >
                        <SortDirectionArrow direction={sortDirection} />
                      </Button>
                    ) : null}
                  </div>
                </TableHead>
              ) : null}
              <TableHead aria-hidden="true" className="hidden p-2 min-[901px]:table-cell" />
              <TableHead aria-hidden="true" className="hidden p-2 min-[901px]:table-cell" />
            </TableRow>
          </TableHeader>
          <TableBody className="block min-[901px]:table-row-group">
            {!hasDocuments ? (
              <TableRow className="block min-[901px]:table-row">
                <TableCell className="muted block min-[901px]:table-cell" colSpan={9}>
                  {hasActiveSearch ? emptySearchLabel : emptyRegistryLabel}
                </TableCell>
              </TableRow>
            ) : (
              <>
                {filteredActionableDocuments.length > 0 ? (
                  <>
                    <RegistrySectionRow
                      colSpan={9}
                      title={actionableSectionTitle}
                      total={unallocatedTotal.length > 0 ? unallocatedTotal.join(" · ") : "—"}
                    />
                    {filteredActionableDocuments.map((document) => (
                      <RegistryDocumentTableRow
                        canDeleteDocuments={canDeleteDocuments}
                        key={document.id}
                        document={document}
                        locale={locale}
                        mappingStatusLabels={mappingStatusLabels}
                        pendingLabel={pendingLabel}
                        tableLabels={tableLabels}
                        versionHistoryLabels={versionHistoryLabels}
                      />
                    ))}
                  </>
                ) : null}

                {filteredCompletedGroups.length > 0 ? (
                  <>
                    <RegistrySectionRow colSpan={9} title={completedSectionTitle} />
                    {filteredCompletedGroups.map((group) => {
                      const isOpen = hasActiveSearch || openMonthKey === group.key;
                      const reconciliationPath = getRegistryReconciliationPath(group.key);

                      return (
                        <Fragment key={group.key}>
                          <TableRow className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)] items-center bg-[color:var(--panel)] min-[901px]:table-row">
                            <TableCell
                              className="block min-w-0 p-0 min-[901px]:table-cell"
                              colSpan={4}
                            >
                              <div className="flex h-full items-stretch">
                                <Button
                                  aria-expanded={isOpen}
                                  className="h-auto min-h-11 min-w-0 flex-1 justify-between rounded-none px-3 py-3 text-left text-xs font-semibold tracking-[0.06em] whitespace-normal uppercase min-[901px]:min-h-0 min-[901px]:px-4 min-[901px]:text-sm"
                                  onClick={() =>
                                    setOpenMonthKey((currentKey) =>
                                      currentKey === group.key ? null : group.key,
                                    )
                                  }
                                  size="default"
                                  variant="ghost"
                                >
                                  <span>{group.title}</span>
                                  <span className="ml-auto inline-flex shrink-0 items-center gap-2 sm:gap-3">
                                    <span className="text-xs font-medium text-[color:var(--ink-soft)] normal-case tracking-normal">
                                      {group.count}
                                    </span>
                                    <ChevronDown
                                      aria-hidden="true"
                                      className={isOpen ? "size-4 rotate-180" : "size-4"}
                                    />
                                  </span>
                                  <span className="sr-only">{completedMonthToggleLabel}</span>
                                </Button>
                              </div>
                            </TableCell>
                            <TableCell className="block min-w-0 px-3 py-3 text-right text-xs font-semibold tabular-nums [overflow-wrap:anywhere] min-[901px]:table-cell min-[901px]:px-4 min-[901px]:text-left min-[901px]:text-sm min-[901px]:whitespace-nowrap">
                              {group.total.length > 0 ? group.total.join(" · ") : "—"}
                            </TableCell>
                            <TableCell
                              className={cn(
                                "col-span-2 p-0 min-[901px]:table-cell",
                                reconciliationPath ? "block" : "hidden",
                              )}
                              colSpan={4}
                            >
                              {reconciliationPath ? (
                                <div className="flex h-full items-center justify-end px-3 pb-2 min-[901px]:p-1">
                                  <Button
                                    asChild
                                    className="h-auto min-h-11 min-w-0 gap-2 rounded-xl px-3 text-xs font-semibold tracking-[0.05em] whitespace-normal uppercase min-[901px]:min-h-0 min-[901px]:shrink-0 min-[901px]:whitespace-nowrap"
                                    size="sm"
                                    variant="outline"
                                  >
                                    <Link href={reconciliationPath} locale={locale}>
                                      <ClipboardCheck aria-hidden="true" className="size-4" />
                                      {reconciliationLabel}
                                    </Link>
                                  </Button>
                                </div>
                              ) : null}
                            </TableCell>
                          </TableRow>
                          {isOpen
                            ? group.documents.map((document) => (
                                <RegistryDocumentTableRow
                                  canDeleteDocuments={canDeleteDocuments}
                                  key={document.id}
                                  document={document}
                                  locale={locale}
                                  mappingStatusLabels={mappingStatusLabels}
                                  pendingLabel={pendingLabel}
                                  tableLabels={tableLabels}
                                  versionHistoryLabels={versionHistoryLabels}
                                />
                              ))
                            : null}
                        </Fragment>
                      );
                    })}
                  </>
                ) : null}
              </>
            )}
          </TableBody>
        </Table>
      </TableShell>
    </div>
  );
}
