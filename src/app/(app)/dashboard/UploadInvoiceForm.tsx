"use client";

import { LoaderCircle } from "lucide-react";
import { useLocale, useTranslations } from "next-intl";
import { useRef, useState, useTransition } from "react";
import { useForm } from "react-hook-form";

import {
  type InvoiceVersionSummary,
  selectInvoiceVersion,
  uploadDocuments,
} from "@/app/actions/documents";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { FileDropzone } from "@/components/ui/file-dropzone";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { useRouter } from "@/i18n/navigation";
import type { PartyChoices } from "@/lib/counterparties/schema";
import {
  type PendingPartySelection,
  type UploadBatchProgress,
  combineUploadResults,
  getPartyRetrySourcePages,
  reconcilePartyRetry,
  retryOtherPendingInvoices,
  uploadDocumentBatch,
} from "@/lib/documents/upload-batch";
import { invoiceOcrEnabled } from "@/lib/pdf/ocr-config";
import { PartyChoiceDialog } from "./PartyChoiceDialog";

type UploadDocumentValues = {
  document: File[];
};

const acceptedDocuments = [".pdf", ".xls", "application/pdf", "application/vnd.ms-excel"];
const acceptedImages = [".png", ".jpg", ".jpeg", "image/png", "image/jpeg"];

const parseVersionDate = (value: string) => {
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const localMatch = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(value);
  const parts = isoMatch
    ? { year: Number(isoMatch[1]), month: Number(isoMatch[2]), day: Number(isoMatch[3]) }
    : localMatch
      ? { year: Number(localMatch[3]), month: Number(localMatch[2]), day: Number(localMatch[1]) }
      : null;

  if (!parts) {
    return null;
  }

  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));

  return Number.isNaN(date.getTime()) ? null : date;
};

export function UploadDocumentForm() {
  const router = useRouter();
  const locale = useLocale();
  const t = useTranslations("UploadForm");
  const counterpartiesT = useTranslations("Counterparties");
  const acceptedFormats = invoiceOcrEnabled
    ? [...acceptedDocuments, ...acceptedImages]
    : acceptedDocuments;
  const missingFileMessage = invoiceOcrEnabled
    ? "messages.missingOcrDocument"
    : "messages.missingPdf";
  const [isPending, startTransition] = useTransition();
  const [isDragging, setIsDragging] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [result, setResult] = useState<{ error: string | null; success: string | null }>({
    error: null,
    success: null,
  });
  const [versionSelections, setVersionSelections] = useState<
    Array<{ previous: InvoiceVersionSummary; uploaded: InvoiceVersionSummary }>
  >([]);
  const [partySelections, setPartySelections] = useState<PendingPartySelection[]>([]);
  const [partyError, setPartyError] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<UploadBatchProgress | null>(null);
  const [versionError, setVersionError] = useState<string | null>(null);
  const [partyDialogVersion, setPartyDialogVersion] = useState(0);
  const busy = isPending || isUploading;
  const currentPartySelection = partySelections[0];
  const retrySourcePages = getPartyRetrySourcePages(partySelections);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const form = useForm<UploadDocumentValues>({
    defaultValues: {
      document: [],
    },
  });

  const selectFiles = (files: File[]) => {
    if (busy || files.length === 0) {
      return;
    }

    const supportedFiles = files.filter((file) => {
      const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
      return acceptedFormats.includes(file.type) || acceptedFormats.includes(extension);
    });

    if (supportedFiles.length === 0) {
      setSelectedFiles([]);
      setResult({ error: t(missingFileMessage), success: null });
      form.setValue("document", [], { shouldValidate: true });
      return;
    }

    setSelectedFiles(supportedFiles);
    form.setValue("document", supportedFiles, { shouldValidate: true });
    setResult((current) => ({ ...current, error: null }));
  };

  const formatActionResult = (actionResult: Awaited<ReturnType<typeof uploadDocuments>>) => {
    const globalError = actionResult.errorKey ? t(`messages.${actionResult.errorKey}`) : null;
    const failedItems = actionResult.results.filter(
      (item) => item.errorKey && item.errorKey !== "partySelectionRequired",
    );
    const summary = t("messages.batchSummary", {
      success: actionResult.successCount,
      duplicates: actionResult.duplicateCount,
      failed: actionResult.failedCount,
      replacements: actionResult.replacementCount,
    });
    const reviewCount = actionResult.results.filter(
      (item) => !item.errorKey && item.reviewRequired,
    ).length;
    const reviewSummary =
      reviewCount > 0 ? t("messages.reviewSummary", { count: reviewCount }) : null;
    const replacementEntries = actionResult.results
      .filter((item) => Number.isInteger(item.replacedDocumentId))
      .map((item) =>
        t("messages.replacementEntry", {
          previous: item.replacedDocumentName ?? item.fileName,
          previousRevision: item.replacedRevision ?? 0,
          current: item.fileName,
          currentRevision: item.revision ?? 0,
        }),
      );
    const replacementDetails =
      replacementEntries.length > 0
        ? t("messages.replacementDetails", { replacements: replacementEntries.join(", ") })
        : null;
    const successMessage =
      actionResult.results.length > 0
        ? [summary, reviewSummary, replacementDetails].filter(Boolean).join(" ")
        : null;

    if (failedItems.length === 0) {
      return { error: globalError, success: successMessage };
    }

    const details = failedItems
      .map((item) => {
        if (!item.errorKey) {
          return null;
        }

        const translatedMessage =
          item.errorKey === "parseFailed"
            ? `${t("messages.parseFailedPrefix")}: ${item.detail ?? ""}`
            : item.errorKey === "documentContourUnknown"
              ? `${t("messages.documentContourUnknown")}${item.detail ? `: ${item.detail}` : ""}`
              : item.errorKey === "documentContourAmbiguous"
                ? `${t("messages.documentContourAmbiguous")}${item.detail ? `: ${item.detail}` : ""}`
                : item.errorKey === "pdfReadFailed"
                  ? `${t("messages.pdfReadFailed")}${item.detail ? `: ${item.detail}` : ""}`
                  : item.errorKey === "pdfOcrFailed"
                    ? `${t("messages.pdfOcrFailed")}${item.detail ? `: ${item.detail}` : ""}`
                    : item.errorKey === "pdfOcrUnavailable"
                      ? `${t("messages.pdfOcrUnavailable")}${item.detail ? `: ${item.detail}` : ""}`
                      : item.errorKey === "pdfHasNoTextLayer"
                        ? t("messages.pdfHasNoTextLayer")
                        : t(`messages.${item.errorKey}`);

        return `${item.fileName}: ${translatedMessage}`;
      })
      .filter(Boolean)
      .join("\n");

    return {
      error: [globalError, details].filter(Boolean).join("\n") || null,
      success: successMessage,
    };
  };

  const onSubmit = async () => {
    if (busy || currentPartySelection) return;
    const files = selectedFiles;

    if (files.length === 0) {
      setResult({ error: t(missingFileMessage), success: null });
      return;
    }

    setIsUploading(true);
    setResult({ error: null, success: null });
    try {
      const {
        actionResult,
        requestFailedFile,
        remainingFiles,
        partySelections: unknownParties,
      } = await uploadDocumentBatch(files, uploadDocuments, (progress) => {
        setUploadProgress(progress);
        if (progress.completed.results.length > 0)
          setResult(formatActionResult(progress.completed));
      });
      const formatted = formatActionResult(actionResult);
      const requestError = requestFailedFile
        ? `${requestFailedFile}: ${t("messages.requestFailed")}`
        : null;
      setResult({
        error: [formatted.error, requestError].filter(Boolean).join("\n") || null,
        success: formatted.success,
      });
      const pendingSelections = actionResult.results.flatMap((item) =>
        item.versionSelection ? [item.versionSelection] : [],
      );
      if (pendingSelections.length > 0) setVersionSelections(pendingSelections);
      if (unknownParties.length) setPartySelections((current) => [...current, ...unknownParties]);
      setSelectedFiles(remainingFiles);
      if (remainingFiles.length === 0) form.reset();
      else form.setValue("document", remainingFiles);
      if (fileInputRef.current) fileInputRef.current.value = "";
      if (actionResult.results.length > 0) startTransition(() => router.refresh());
    } catch {
      setResult({ error: t("messages.requestFailed"), success: null });
    } finally {
      setUploadProgress(null);
      setIsUploading(false);
    }
  };

  const confirmParties = (choices: PartyChoices) => {
    const current = currentPartySelection;
    if (!current || busy) return;
    setPartyError(null);
    startTransition(async () => {
      const data = new FormData();
      data.append("document", current.file);
      const combined = { ...current.choices, ...choices };
      data.append("partyChoices", JSON.stringify(combined));
      if (current.sourcePages) data.append("sourcePages", JSON.stringify(current.sourcePages));
      if (retrySourcePages.length > 0)
        data.append("retrySourcePages", JSON.stringify(retrySourcePages));
      try {
        const actionResult = await uploadDocuments(data);
        const item = actionResult.results[0];
        if (actionResult.errorKey || !item) {
          setPartyError(
            actionResult.errorKey
              ? t(`messages.${actionResult.errorKey}`)
              : t("messages.requestFailed"),
          );
          return;
        }
        if (item.partySelection) {
          const selection = item.partySelection;
          setPartySelections((queue) => [
            { ...current, selection, choices: combined },
            ...queue.slice(1),
          ]);
          setPartyDialogVersion((version) => version + 1);
          return;
        }
        if (item.errorKey && item.errorKey !== "duplicateDocument") {
          setPartyError(
            item.errorKey === "partyResolutionFailed" && item.detail
              ? counterpartiesT(`errors.${item.detail}`)
              : t("messages.partyResolutionFailed"),
          );
          return;
        }
        const pending = reconcilePartyRetry(
          partySelections,
          current,
          retrySourcePages,
          actionResult.results.slice(1),
        );
        const retried = await retryOtherPendingInvoices(pending, current.file, uploadDocuments);
        const completed = combineUploadResults([actionResult, retried.actionResult]);
        const nextVersions = completed.results.flatMap((result) =>
          result.versionSelection ? [result.versionSelection] : [],
        );
        if (nextVersions.length > 0) setVersionSelections((queue) => [...queue, ...nextVersions]);
        const formatted = formatActionResult(completed);
        const requestError = retried.requestFailedFile
          ? `${retried.requestFailedFile}: ${t("messages.requestFailed")}`
          : null;
        setResult({
          ...formatted,
          error: [formatted.error, requestError].filter(Boolean).join("\n") || null,
        });
        setPartySelections(retried.partySelections);
        setPartyDialogVersion((version) => version + 1);
        router.refresh();
      } catch {
        setPartyError(t("messages.requestFailed"));
      }
    });
  };

  const currentVersionSelection = versionSelections[0] ?? null;
  const formatVersionSummary = (version: InvoiceVersionSummary) => {
    const parsedDocumentDate = version.documentDate ? parseVersionDate(version.documentDate) : null;
    const documentDate = parsedDocumentDate
      ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(
          parsedDocumentDate,
        )
      : t("versionSelection.unknownValue");
    const amount = version.totalAmount
      ? new Intl.NumberFormat(locale, { style: "currency", currency: version.currency }).format(
          Number(version.totalAmount),
        )
      : t("versionSelection.unknownValue");

    return {
      amount,
      documentDate,
      documentNumber: version.documentNumber ?? t("versionSelection.unknownValue"),
      sourceFileName: version.sourceFileName,
      recipientName: version.recipientName
        ? version.recipientName
        : t("versionSelection.unknownValue"),
      supplierName: version.supplierName
        ? version.supplierName
        : t("versionSelection.unknownValue"),
    };
  };

  const selectVersion = (documentId: number) => {
    setVersionError(null);
    startTransition(async () => {
      try {
        const actionResult = await selectInvoiceVersion({ documentId, locale });
        if (actionResult.errorKey) {
          setVersionError(t(`messages.${actionResult.errorKey}`));
          return;
        }
        setVersionSelections((selections) => selections.slice(1));
        if (versionSelections.length <= 1) router.refresh();
      } catch {
        setVersionError(t("messages.requestFailed"));
      }
    });
  };

  return (
    <Form {...form}>
      <form
        className="grid min-w-0 gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          return onSubmit();
        }}
      >
        <FormField
          control={form.control}
          name="document"
          render={() => (
            <FormItem className="min-w-0">
              <FormLabel>{t("pdfLabel")}</FormLabel>
              <FormControl>
                <FileDropzone
                  ref={fileInputRef}
                  accept={acceptedFormats.join(",")}
                  active={isDragging}
                  disabled={busy}
                  multiple
                  description={t("dropzoneBody")}
                  hint={
                    selectedFiles.length > 0
                      ? t("selectedFilesHint", { count: selectedFiles.length })
                      : t(invoiceOcrEnabled ? "dropzoneOcrHint" : "dropzoneHint")
                  }
                  id="document"
                  title={t("dropzoneTitle")}
                  onDragEnter={(event) => {
                    event.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragOver={(event) => {
                    event.preventDefault();
                    setIsDragging(true);
                  }}
                  onDragLeave={(event) => {
                    event.preventDefault();
                    const nextTarget = event.relatedTarget;

                    if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) {
                      return;
                    }

                    setIsDragging(false);
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    setIsDragging(false);
                  }}
                  onFileSelect={(files) => {
                    selectFiles(files);
                  }}
                />
              </FormControl>
              <FormDescription className="sr-only">{t("dropzoneBody")}</FormDescription>
              <FormMessage role="alert" className="whitespace-pre-line wrap-anywhere">
                {result.error}
              </FormMessage>
            </FormItem>
          )}
        />

        {result.success ? (
          <output className="whitespace-pre-line wrap-anywhere text-sm text-[color:var(--success)]">
            {result.success}
          </output>
        ) : null}

        {uploadProgress ? (
          <output aria-live="polite" className="grid gap-1 text-sm">
            <span className="wrap-anywhere">
              {t("processingFile", {
                current: uploadProgress.current,
                total: uploadProgress.total,
                fileName: uploadProgress.fileName,
              })}
            </span>
            {invoiceOcrEnabled ? <span className="muted">{t("scannedFilesHint")}</span> : null}
          </output>
        ) : null}
        <Button
          className="h-auto min-h-11 whitespace-normal"
          disabled={busy || partySelections.length > 0}
          type="submit"
        >
          {busy ? <LoaderCircle className="animate-spin" /> : null}
          {busy ? t("pending") : t("submit")}
        </Button>
      </form>
      {currentPartySelection ? (
        <PartyChoiceDialog
          key={partyDialogVersion}
          selection={currentPartySelection.selection}
          fileName={currentPartySelection.fileName}
          pending={busy}
          error={partyError}
          retryRelated={partySelections.length > 1}
          onConfirm={confirmParties}
          onCancel={() => {
            setPartySelections((queue) => queue.slice(1));
            setPartyDialogVersion((version) => version + 1);
            setPartyError(null);
          }}
        />
      ) : null}
      <AlertDialog open={currentVersionSelection !== null && partySelections.length === 0}>
        <AlertDialogContent className="rounded-3xl border-[color:var(--line)] bg-[color:var(--panel-strong)] shadow-[var(--shadow)] sm:rounded-[28px] data-[size=default]:sm:max-w-3xl">
          <AlertDialogHeader className="place-items-start text-left">
            <AlertDialogTitle className="font-[var(--font-display)] text-[1.7rem] leading-tight tracking-[-0.03em] text-[color:var(--ink)]">
              {t("versionSelection.title")}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-[color:var(--ink-soft)]">
              {t("versionSelection.description")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {currentVersionSelection ? (
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
              {[
                { key: "previous", version: currentVersionSelection.previous },
                { key: "uploaded", version: currentVersionSelection.uploaded },
              ].map(({ key, version }) => {
                const summary = formatVersionSummary(version);

                return (
                  <section
                    className="flex min-w-0 flex-col rounded-2xl border border-[color:var(--line)] bg-[color:var(--panel)] p-3 wrap-anywhere sm:p-4"
                    key={key}
                  >
                    <strong>{t(`versionSelection.${key}Title`)}</strong>
                    <div
                      className="mt-1 text-xs text-[color:var(--ink-soft)] sm:mt-2"
                      title={summary.sourceFileName}
                    >
                      {t("versionSelection.fileName", { value: summary.sourceFileName })}
                    </div>
                    <div className="grid gap-1 pt-3 text-sm text-[color:var(--ink-soft)] sm:gap-2">
                      <div>{t("versionSelection.number", { value: summary.documentNumber })}</div>
                      <div>{t("versionSelection.date", { value: summary.documentDate })}</div>
                      <div>{t("versionSelection.supplier", { value: summary.supplierName })}</div>
                      <div>{t("versionSelection.recipient", { value: summary.recipientName })}</div>
                    </div>
                    <div className="mt-3 mb-3 font-semibold tabular-nums sm:mt-4">
                      {summary.amount}
                    </div>
                    <Button
                      className="mt-auto h-auto min-h-11 whitespace-normal"
                      disabled={isPending}
                      onClick={() => selectVersion(version.id)}
                      type="button"
                    >
                      {t("versionSelection.select")}
                    </Button>
                  </section>
                );
              })}
            </div>
          ) : null}
          {versionError ? (
            <p role="alert" className="text-sm text-[color:var(--destructive)]">
              {versionError}
            </p>
          ) : null}
          <AlertDialogFooter>
            <p className="mr-auto text-xs text-[color:var(--ink-soft)]">
              {t("versionSelection.historyHint")}
            </p>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Form>
  );
}

export const UploadInvoiceForm = UploadDocumentForm;
