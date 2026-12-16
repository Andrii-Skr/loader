"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { LoaderCircle } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useId, useState } from "react";
import { Controller, useForm } from "react-hook-form";

import { previewRustOcr } from "@/app/actions/ocr-preview";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableShell,
} from "@/components/ui/table";
import { parseDocumentDate } from "@/lib/documents/date";
import {
  type OcrPreviewResult,
  ocrPreviewMaxBytes,
  ocrPreviewSchema,
} from "@/lib/documents/ocr-preview";
import type { ParsedParty } from "@/lib/pdf/types";
import { cn } from "@/lib/utils";

type Success = Extract<OcrPreviewResult, { errorKey: null }>;
type ParsedDocument = NonNullable<Success["documents"][number]["parsed"]>;

const rowColumns = [
  "lineNo",
  "description",
  "unitName",
  "quantity",
  "unitPrice",
  "lineBaseAmount",
  "lineVatAmount",
  "lineTotalAmount",
] as const;

function PreviewRows({
  parsed,
}: { parsed: Pick<ParsedDocument, "lineItems" | "incompleteLineItems"> }) {
  const t = useTranslations("OcrPreview");
  const rows = [
    ...parsed.lineItems.map((row) => ({ row, incomplete: false })),
    ...(parsed.incompleteLineItems ?? []).map((row) => ({ row, incomplete: true })),
  ].sort((left, right) => left.row.lineNo - right.row.lineNo);

  if (rows.length === 0) return <p className="muted text-sm">{t("emptyRows")}</p>;

  return (
    <TableShell className="min-w-0 rounded-2xl focus-visible:outline-2" tabIndex={0}>
      <Table aria-label={t("rowsTitle")} className="block text-sm lg:table lg:min-w-[44rem]">
        <TableHeader className="sr-only lg:not-sr-only lg:table-header-group">
          <TableRow>
            {rowColumns.map((column) => (
              <TableHead key={column} scope="col" className="p-3">
                {t(`rows.${column}`)}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody className="block lg:table-row-group">
          {rows.map(({ row, incomplete }) => (
            <TableRow
              key={`${incomplete}:${row.lineNo}`}
              className="grid grid-cols-2 gap-x-3 gap-y-2.5 p-3 lg:table-row lg:p-0"
            >
              {rowColumns.map((column) => (
                <TableCell
                  className={cn(
                    "min-w-0 p-0 wrap-anywhere lg:p-3",
                    column === "lineNo" && "col-span-2",
                    column === "description"
                      ? "col-span-2 font-medium lg:min-w-44 lg:font-normal"
                      : "tabular-nums",
                  )}
                  key={column}
                >
                  <span
                    aria-hidden="true"
                    className="muted mb-0.5 block text-xs font-medium lg:hidden"
                  >
                    {t(`rows.${column}`)}
                  </span>
                  {row[column] ?? t("unknown")}
                  {column === "description" && incomplete ? (
                    <span className="muted block text-xs">{t("incompleteRow")}</span>
                  ) : null}
                  {"inferredFields" in row &&
                  row.inferredFields?.some((field) => field === column) ? (
                    <span className="muted block text-xs">{t("calculated")}</span>
                  ) : null}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableShell>
  );
}

function PreviewParty({ label, party }: { label: string; party: ParsedParty }) {
  const t = useTranslations("OcrPreview");
  return (
    <div className="min-w-0">
      <dt className="muted">{label}</dt>
      <dd className="wrap-anywhere font-medium">{party.name || t("unknown")}</dd>
      {party.taxId ? <dd>{t("taxId", { value: party.taxId })}</dd> : null}
      {party.kpp ? <dd>{t("kpp", { value: party.kpp })}</dd> : null}
    </div>
  );
}

function PreviewDocuments({ documents }: { documents: Success["documents"] }) {
  const t = useTranslations("OcrPreview");
  const format = useFormatter();

  return (
    <section className="grid min-w-0 gap-3">
      <h3 className="font-semibold">{t("documentsTitle")}</h3>
      {documents.length === 0 ? <p className="muted text-sm">{t("parseFailed")}</p> : null}
      {documents.map(({ pages, parsed, observedRows }) => {
        const pageLabel = t("documentPages", {
          pages: format.list(pages.map((page) => format.number(page))),
        });
        const fields = parsed
          ? [
              { label: t("documentType"), value: parsed.documentType },
              { label: t("documentNumber"), value: parsed.documentNumber },
              {
                label: t("documentDate"),
                value: format.dateTime(parseDocumentDate(parsed.documentDate), {
                  dateStyle: "medium",
                  timeZone: "UTC",
                }),
              },
              { label: t("base"), value: parsed.baseAmount },
              { label: t("vat"), value: parsed.vatAmount },
              { label: t("total"), value: parsed.totalAmount },
            ]
          : [];
        return (
          <article
            className="grid min-w-0 gap-3 rounded-2xl border border-[color:var(--line)] p-3 sm:p-4"
            key={pages.join(",")}
          >
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="font-medium">{pageLabel}</h4>
              {parsed?.reviewRequired ? <Badge>{t("reviewRequired")}</Badge> : null}
            </div>
            {parsed ? (
              <>
                <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
                  {fields.map(({ label, value }) => (
                    <div className="min-w-0" key={label}>
                      <dt className="muted">{label}</dt>
                      <dd className="wrap-anywhere font-medium">{value || t("unknown")}</dd>
                    </div>
                  ))}
                </dl>
                <dl className="grid gap-3 text-sm sm:grid-cols-2">
                  <PreviewParty label={t("supplier")} party={parsed.supplier} />
                  <PreviewParty label={t("recipient")} party={parsed.recipient} />
                </dl>
                <PreviewRows parsed={parsed} />
              </>
            ) : (
              <>
                <p className="muted text-sm">{t("parseFailed")}</p>
                {observedRows?.length ? (
                  <PreviewRows parsed={{ lineItems: [], incompleteLineItems: observedRows }} />
                ) : null}
              </>
            )}
          </article>
        );
      })}
    </section>
  );
}

function PreviewPages({ pages }: { pages: Success["pages"] }) {
  const t = useTranslations("OcrPreview");
  return (
    <section className="grid min-w-0 gap-3">
      <h3 className="font-semibold">{t("textTitle")}</h3>
      {pages.map((page, index) => (
        <details
          className="min-w-0 rounded-2xl border border-[color:var(--line)] px-3 sm:px-4"
          key={page.pageNumber}
          open={index === 0}
        >
          <summary className="min-h-11 cursor-pointer py-3 font-medium">
            {t("page", { number: page.pageNumber })}
          </summary>
          {page.warnings.length > 0 ? (
            <p className="muted mb-3 text-sm">{t("pageWarning")}</p>
          ) : null}
          {page.text.trim() ? (
            <pre className="mb-3 max-h-80 overflow-auto rounded-lg bg-[color:var(--panel)] p-3 whitespace-pre-wrap wrap-anywhere text-sm">
              {page.text}
            </pre>
          ) : (
            <p className="muted mb-3 text-sm">{t("emptyText")}</p>
          )}
        </details>
      ))}
    </section>
  );
}

export function RustOcrPreview() {
  const t = useTranslations("OcrPreview");
  const inputId = useId();
  const [result, setResult] = useState<OcrPreviewResult | { errorKey: "requestFailed" } | null>(
    null,
  );
  const form = useForm<{ file: File }>({ resolver: zodResolver(ocrPreviewSchema) });
  const { errors, isSubmitting } = form.formState;
  const fileError = errors.file
    ? t(errors.file.message === "fileTooLarge" ? "errors.fileTooLarge" : "errors.missingFile")
    : null;
  const submit = async ({ file }: { file: File }) => {
    setResult(null);
    const formData = new FormData();
    formData.set("file", file);
    try {
      setResult(await previewRustOcr(formData));
    } catch {
      setResult({ errorKey: "requestFailed" });
    }
  };

  return (
    <details className="mt-4 min-w-0 border-t border-[color:var(--line)] sm:mt-5">
      <summary className="min-h-11 cursor-pointer py-3 font-semibold">{t("title")}</summary>
      <div className="mt-1 grid min-w-0 gap-4">
        <p className="muted text-sm">{t("description")}</p>
        <form
          aria-busy={isSubmitting}
          className="grid min-w-0 gap-3"
          onSubmit={form.handleSubmit(submit)}
        >
          <div className="grid min-w-0 gap-2">
            <Label htmlFor={inputId}>{t("fileLabel")}</Label>
            <Controller
              control={form.control}
              name="file"
              render={({ field }) => (
                <Input
                  accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
                  className="min-w-0 truncate px-3 sm:px-4"
                  aria-describedby={
                    fileError ? `${inputId}-hint ${inputId}-error` : `${inputId}-hint`
                  }
                  aria-invalid={fileError ? true : undefined}
                  disabled={isSubmitting}
                  id={inputId}
                  name={field.name}
                  onBlur={field.onBlur}
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    if (file) field.onChange(file);
                    else form.resetField("file");
                    setResult(null);
                  }}
                  ref={field.ref}
                  type="file"
                />
              )}
            />
            <p className="muted text-sm" id={`${inputId}-hint`}>
              {t("fileHint", { maxSize: ocrPreviewMaxBytes / 1024 ** 2 })}
            </p>
            {fileError ? (
              <p
                className="text-sm text-[color:var(--destructive)]"
                id={`${inputId}-error`}
                role="alert"
              >
                {fileError}
              </p>
            ) : null}
          </div>
          <Button
            className="h-auto min-h-11 w-full whitespace-normal sm:w-fit"
            disabled={isSubmitting}
            type="submit"
            variant="outline"
          >
            {isSubmitting ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : null}
            {isSubmitting ? t("pending") : t("submit")}
          </Button>
        </form>
        <output aria-live="polite" className="sr-only">
          {isSubmitting ? t("pending") : result?.errorKey === null ? t("complete") : null}
        </output>
        {result?.errorKey ? (
          <p className="text-sm text-[color:var(--destructive)]" role="alert">
            {t(`errors.${result.errorKey}`)}
          </p>
        ) : null}
        {result?.errorKey === null ? (
          <>
            <PreviewDocuments documents={result.documents} />
            <PreviewPages pages={result.pages} />
          </>
        ) : null}
      </div>
    </details>
  );
}
