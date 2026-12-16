import type { UploadInvoiceActionResult } from "@/app/actions/documents";
import { maxPartyRetryGroups } from "@/lib/counterparties/schema";
import { expect, it, vi } from "vitest";
import {
  getPartyRetrySourcePages,
  getPendingPartySelections,
  reconcilePartyRetry,
  retryOtherPendingInvoices,
  uploadDocumentBatch,
} from "./upload-batch";

const files = ["one.pdf", "two.pdf", "three.pdf"].map((name) => new File(["pdf"], name));
const version = {
  id: 1,
  sourceFileName: "one.pdf",
  documentNumber: "1",
  documentDate: "2026-01-01",
  supplierName: null,
  recipientName: null,
  totalAmount: "1",
  currency: "UAH",
  revision: 1,
};
const success: UploadInvoiceActionResult = {
  errorKey: null,
  successCount: 1,
  failedCount: 0,
  duplicateCount: 0,
  replacementCount: 1,
  results: [
    {
      fileName: "one.pdf",
      errorKey: null,
      versionSelection: { previous: version, uploaded: { ...version, id: 2, revision: 2 } },
    },
  ],
};

it("reports the current file before waiting for its response and preserves completed results", async () => {
  let resolveFirst: (value: UploadInvoiceActionResult) => void = () => {};
  const firstResponse = new Promise<UploadInvoiceActionResult>((resolve) => {
    resolveFirst = resolve;
  });
  const progress = vi.fn();
  const upload = vi.fn().mockReturnValueOnce(firstResponse).mockResolvedValueOnce(success);
  const pending = uploadDocumentBatch(files.slice(0, 2), upload, progress);
  expect(progress).toHaveBeenCalledWith(
    expect.objectContaining({ current: 1, total: 2, fileName: "one.pdf" }),
  );
  expect(progress.mock.calls[0][0].completed.results).toEqual([]);
  expect(upload).toHaveBeenCalledTimes(1);
  resolveFirst(success);
  await pending;
  expect(progress.mock.calls[1][0]).toMatchObject({
    current: 2,
    total: 2,
    fileName: "two.pdf",
    completed: success,
  });
});
it("keeps previous successes and version choices when the next request fails", async () => {
  const upload = vi
    .fn()
    .mockResolvedValueOnce(success)
    .mockRejectedValueOnce(new Error("Lost response"));
  const result = await uploadDocumentBatch(files, upload);
  expect(result.actionResult.successCount).toBe(1);
  expect(result.actionResult.results[0]?.versionSelection).toEqual(
    success.results[0]?.versionSelection,
  );
  expect(result.requestFailedFile).toBe("two.pdf");
  expect(result.remainingFiles).toEqual(files.slice(1));
  expect(upload).toHaveBeenCalledTimes(2);
});
it("preserves results when a later request returns a session error", async () => {
  const upload = vi
    .fn()
    .mockResolvedValueOnce(success)
    .mockResolvedValueOnce({
      ...success,
      errorKey: "missingSession",
      successCount: 0,
      replacementCount: 0,
      results: [],
    });
  const result = await uploadDocumentBatch(files, upload);
  expect(result.actionResult.errorKey).toBe("missingSession");
  expect(result.actionResult.successCount).toBe(1);
  expect(result.actionResult.results).toEqual(success.results);
  expect(result.remainingFiles).toEqual(files.slice(1));
});
it("leaves all files available for retry if the first request fails", async () => {
  const result = await uploadDocumentBatch(
    files,
    vi.fn().mockRejectedValue(new Error("Unavailable")),
  );
  expect(result.actionResult.results).toEqual([]);
  expect(result.remainingFiles).toEqual(files);
});
it("combines responses and empties the retry list after all uploads finish", async () => {
  const upload = vi.fn().mockResolvedValue(success);
  const result = await uploadDocumentBatch(files, upload);
  expect(result.actionResult.successCount).toBe(3);
  expect(result.actionResult.results).toHaveLength(3);
  expect(result.remainingFiles).toEqual([]);
  expect(result.requestFailedFile).toBeNull();
});

it("matches multiple split-file counterparty questions to their original PDF", () => {
  const file = new File(["pdf"], "batch.pdf");
  const selection = { questions: [] };
  const pending = getPendingPartySelections(file, [
    {
      fileName: "batch [1,2].pdf",
      sourceFileName: "batch.pdf",
      sourcePages: [1, 2],
      errorKey: "partySelectionRequired",
      partySelection: selection,
    },
    {
      fileName: "batch [3].pdf",
      sourceFileName: "batch.pdf",
      sourcePages: [3],
      errorKey: "partySelectionRequired",
      partySelection: selection,
    },
  ]);
  expect(pending.map((item) => item.file)).toEqual([file, file]);
  expect(pending.map((item) => item.sourcePages)).toEqual([[1, 2], [3]]);
});

it("leaves pending invoices in place if they have no retry result", () => {
  const file = new File(["pdf"], "batch.pdf");
  const queue = getPendingPartySelections(
    file,
    [1, 2, 3].map((page) => ({
      fileName: `batch [${page}].pdf`,
      sourcePages: [page],
      errorKey: "partySelectionRequired",
      partySelection: { questions: [] },
    })),
  );
  const pages = getPartyRetrySourcePages(queue);
  expect(pages).toEqual([[2], [3]]);
  expect(
    reconcilePartyRetry(queue, queue[0], pages, [
      { fileName: queue[1].fileName, sourcePages: [2], errorKey: "duplicateDocument" },
    ]),
  ).toEqual([queue[2]]);
});

it("caps the retry request while leaving additional pending groups in the queue", () => {
  const file = new File(["pdf"], "batch.pdf");
  const queue = getPendingPartySelections(
    file,
    Array.from({ length: maxPartyRetryGroups + 2 }, (_, index) => ({
      fileName: "batch.pdf",
      sourcePages: [index + 1],
      errorKey: "partySelectionRequired",
      partySelection: { questions: [] },
    })),
  );
  const pages = getPartyRetrySourcePages(queue);
  expect(pages).toHaveLength(maxPartyRetryGroups);
  expect(pages.at(-1)).toEqual([maxPartyRetryGroups + 1]);
  const results = pages.map((sourcePages) => ({
    fileName: "batch.pdf",
    sourcePages,
    errorKey: null,
  }));
  expect(reconcilePartyRetry(queue, queue[0], pages, results)).toEqual([queue.at(-1)]);
});

it("keeps same-name files distinct across split results and counterparty retries", async () => {
  const sources = [new File(["first"], "invoice.pdf"), new File(["second"], "invoice.pdf")];
  const selection = { questions: [] };
  const upload = vi.fn(async () => ({
    ...success,
    successCount: 0,
    results: [1, 2].map((page) => ({
      fileName: `invoice [${page}].pdf`,
      sourceFileName: "invoice.pdf",
      sourcePages: [page],
      errorKey: "partySelectionRequired" as const,
      partySelection: selection,
    })),
  }));
  const result = await uploadDocumentBatch(sources, upload);
  expect(result.partySelections).toHaveLength(4);
  for (const [index, pending] of result.partySelections.entries()) {
    expect(pending.file).toBe(sources[Math.floor(index / 2)]);
    const retry = new FormData();
    retry.append("document", pending.file);
    expect(await (retry.get("document") as File).text()).toBe(index < 2 ? "first" : "second");
    expect(pending.sourcePages).toEqual([(index % 2) + 1]);
  }
});

it.each(["throw", "session"])(
  "preserves exact pending sources when a later upload fails: %s",
  async (failure) => {
    const source = new File(["first"], "invoice.pdf");
    const upload = vi.fn().mockResolvedValueOnce({
      ...success,
      results: [
        {
          fileName: "invoice.pdf",
          errorKey: "partySelectionRequired",
          partySelection: { questions: [] },
        },
      ],
    });
    if (failure === "throw") upload.mockRejectedValueOnce(new Error("Lost response"));
    else upload.mockResolvedValueOnce({ ...success, errorKey: "missingSession", results: [] });
    const result = await uploadDocumentBatch([source, new File(["second"], "invoice.pdf")], upload);
    expect(result.partySelections).toHaveLength(1);
    expect(result.partySelections[0].file).toBe(source);
    expect(result.remainingFiles).toHaveLength(1);
  },
);

it("preserves refreshed questions and unconfirmed files when a later retry loses its response", async () => {
  const [confirmed, ...others] = [...files, new File(["four"], "four.pdf")];
  const waiting = [2, 3, 4].map((page, index) => ({
    file: others[index],
    fileName: others[index].name,
    sourcePages: [page],
    selection: { questions: [] },
    choices: {},
  }));
  const selection = {
    questions: [
      {
        role: "supplier" as const,
        sourceTaxId: null,
        sourceName: "Other",
        suggestedName: "Other",
        options: [],
      },
    ],
  };
  const upload = vi
    .fn()
    .mockResolvedValueOnce({
      ...success,
      successCount: 0,
      replacementCount: 0,
      results: [
        {
          fileName: waiting[0].fileName,
          sourcePages: [2],
          errorKey: "partySelectionRequired",
          partySelection: selection,
        },
      ],
    })
    .mockRejectedValueOnce(new Error("Lost response"));

  const result = await retryOtherPendingInvoices(waiting, confirmed, upload);

  expect(upload).toHaveBeenCalledTimes(2);
  expect(result.partySelections).toEqual([{ ...waiting[0], selection }, ...waiting.slice(1)]);
  expect(result.requestFailedFile).toBe(waiting[1].fileName);
});
