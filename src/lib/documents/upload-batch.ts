import type { UploadInvoiceActionResult } from "@/app/actions/documents";
import {
  type PartyChoices,
  type PartySelection,
  maxPartyRetryGroups,
} from "@/lib/counterparties/schema";

export type UploadBatchProgress = {
  fileName: string;
  current: number;
  total: number;
  completed: UploadInvoiceActionResult;
};

export type PendingPartySelection = {
  file: File;
  fileName: string;
  sourcePages?: number[];
  selection: PartySelection;
  choices: PartyChoices;
};

export const combineUploadResults = (
  results: UploadInvoiceActionResult[],
): UploadInvoiceActionResult => ({
  errorKey: results.find((result) => result.errorKey)?.errorKey ?? null,
  successCount: results.reduce((total, result) => total + result.successCount, 0),
  failedCount: results.reduce((total, result) => total + result.failedCount, 0),
  duplicateCount: results.reduce((total, result) => total + result.duplicateCount, 0),
  replacementCount: results.reduce((total, result) => total + result.replacementCount, 0),
  results: results.flatMap((result) => result.results),
});

export const uploadDocumentBatch = async (
  files: File[],
  upload: (data: FormData) => Promise<UploadInvoiceActionResult>,
  onProgress?: (progress: UploadBatchProgress) => void,
) => {
  const results: UploadInvoiceActionResult[] = [];
  const partySelections: PendingPartySelection[] = [];
  for (const [index, file] of files.entries()) {
    onProgress?.({
      fileName: file.name,
      current: index + 1,
      total: files.length,
      completed: combineUploadResults(results),
    });
    const formData = new FormData();
    formData.append("document", file);
    try {
      const result = await upload(formData);
      results.push(result);
      partySelections.push(...getPendingPartySelections(file, result.results));
      if (result.errorKey)
        return {
          actionResult: combineUploadResults(results),
          partySelections,
          requestFailedFile: null,
          remainingFiles: files.slice(index),
        };
    } catch {
      // The response may have been lost after the server wrote the file. Keep it for a retry,
      // while preserving every earlier response and pending version choice.
      return {
        actionResult: combineUploadResults(results),
        partySelections,
        requestFailedFile: file.name,
        remainingFiles: files.slice(index),
      };
    }
  }
  return {
    actionResult: combineUploadResults(results),
    partySelections,
    requestFailedFile: null,
    remainingFiles: [] as File[],
  };
};

/** Each request uploads one file; bind every split result to that exact source object. */
export const getPendingPartySelections = (
  file: File,
  results: UploadInvoiceActionResult["results"],
): PendingPartySelection[] =>
  results.flatMap((item) =>
    item.partySelection
      ? [
          {
            file,
            fileName: item.fileName,
            sourcePages: item.sourcePages,
            selection: item.partySelection,
            choices: {},
          },
        ]
      : [],
  );

const pagesKey = (pages?: number[]) => pages?.join(",") ?? "";

export const getPartyRetrySourcePages = (queue: PendingPartySelection[]): number[][] => {
  const anchor = queue[0];
  if (!anchor?.sourcePages?.length) return [];

  const seen = new Set([pagesKey(anchor.sourcePages)]);
  const retry: number[][] = [];
  for (const item of queue.slice(1)) {
    if (item.file !== anchor.file || !item.sourcePages?.length) continue;
    const key = pagesKey(item.sourcePages);
    if (seen.has(key)) continue;
    seen.add(key);
    retry.push(item.sourcePages);
    if (retry.length === maxPartyRetryGroups) break;
  }
  return retry;
};

export const reconcilePartyRetry = (
  queue: PendingPartySelection[],
  anchor: PendingPartySelection,
  retrySourcePages: number[][],
  siblingResults: UploadInvoiceActionResult["results"],
): PendingPartySelection[] => {
  const requested = new Set(retrySourcePages.map(pagesKey));
  const resultsByPages = new Map(
    siblingResults.map((item) => [pagesKey(item.sourcePages), item] as const),
  );

  return queue.flatMap((item) => {
    if (item === anchor) return [];
    const key = pagesKey(item.sourcePages);
    const result = item.file === anchor.file && requested.has(key) ? resultsByPages.get(key) : null;
    return result ? getPendingPartySelections(item.file, [result]) : [item];
  });
};

/** Recheck other files after a confirmation changed the counterparty directory. */
export const retryOtherPendingInvoices = async (
  queue: PendingPartySelection[],
  confirmedFile: File,
  upload: (data: FormData) => Promise<UploadInvoiceActionResult>,
) => {
  const results: UploadInvoiceActionResult[] = [];
  const partySelections: PendingPartySelection[] = [];
  let requestFailedFile: string | null = null;

  for (const [index, item] of queue.entries()) {
    if (item.file === confirmedFile) {
      partySelections.push(item);
      continue;
    }

    const data = new FormData();
    data.append("document", item.file);
    if (item.sourcePages) data.append("sourcePages", JSON.stringify(item.sourcePages));

    try {
      const result = await upload(data);
      results.push(result);
      if (result.errorKey || result.results.length === 0) {
        if (!result.errorKey) requestFailedFile = item.fileName;
        partySelections.push(...queue.slice(index));
        break;
      }
      for (const pending of getPendingPartySelections(item.file, result.results)) {
        partySelections.push({ ...pending, choices: item.choices });
      }
    } catch {
      requestFailedFile = item.fileName;
      partySelections.push(...queue.slice(index));
      break;
    }
  }

  return { actionResult: combineUploadResults(results), partySelections, requestFailedFile };
};
