import { beforeEach, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  ocrEnabled: false,
  files: [] as File[],
  uploading: false,
  versions: [] as unknown[],
  parties: [] as unknown[],
  selectVersion: vi.fn(),
  setVersionError: vi.fn(),
  hookIndex: 0,
  pending: null as Promise<unknown> | null,
  upload: vi.fn(),
  refresh: vi.fn(),
  setFiles: vi.fn(),
  setResult: vi.fn(),
  setVersions: vi.fn(),
  setParties: vi.fn(),
  setPartyError: vi.fn(),
  reset: vi.fn(),
  setValue: vi.fn(),
}));
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  useState: (initial: unknown) => {
    const index = state.hookIndex++;
    if (index === 1) return [state.files, state.setFiles];
    if (index === 2) return [initial, state.setResult];
    if (index === 3) return [state.versions, state.setVersions];
    if (index === 4) return [state.parties, state.setParties];
    if (index === 5) return [initial, state.setPartyError];
    if (index === 6) return [state.uploading, vi.fn()];
    if (index === 8) return [initial, state.setVersionError];
    return [initial, vi.fn()];
  },
  useRef: () => ({ current: null }),
  useTransition: () => [
    false,
    (callback: () => Promise<unknown>) => {
      state.pending = callback();
    },
  ],
}));
vi.mock("react-hook-form", async () => ({
  ...(await vi.importActual<typeof import("react-hook-form")>("react-hook-form")),
  useForm: () => ({ control: {}, reset: state.reset, setValue: state.setValue }),
}));
vi.mock("next-intl", () => ({
  useLocale: () => "ru",
  useTranslations: () => (key: string, values?: { count: number }) =>
    key === "messages.reviewSummary" ? `${key}:${values?.count}` : key,
}));
vi.mock("@/i18n/navigation", () => ({ useRouter: () => ({ refresh: state.refresh }) }));
vi.mock("@/lib/pdf/ocr-config", () => ({
  get invoiceOcrEnabled() {
    return state.ocrEnabled;
  },
}));
vi.mock("@/app/actions/documents", () => ({
  uploadDocuments: state.upload,
  selectInvoiceVersion: state.selectVersion,
}));
import { UploadDocumentForm } from "./UploadInvoiceForm";
beforeEach(() => {
  state.ocrEnabled = false;
  vi.clearAllMocks();
  state.upload.mockReset();
  state.selectVersion.mockReset();
  state.uploading = false;
  state.versions = [];
  state.parties = [];
  state.hookIndex = 0;
  state.pending = null;
  state.files = ["one.pdf", "two.pdf"].map((name) => new File(["pdf"], name));
});
it("shows previous successes, opens version choices and refreshes the registry after a partial request failure", async () => {
  const version = {
    id: 1,
    sourceFileName: "one.pdf",
    documentNumber: "1",
    documentDate: null,
    supplierName: null,
    recipientName: null,
    totalAmount: "1",
    currency: "UAH",
    revision: 1,
  };
  const selection = { previous: version, uploaded: { ...version, id: 2, revision: 2 } };
  state.upload
    .mockResolvedValueOnce({
      errorKey: null,
      successCount: 1,
      failedCount: 0,
      duplicateCount: 0,
      replacementCount: 1,
      results: [{ fileName: "one.pdf", errorKey: null, versionSelection: selection }],
    })
    .mockRejectedValueOnce(new Error("Lost response"));
  const tree = UploadDocumentForm();
  await tree.props.children[0].props.onSubmit({ preventDefault: vi.fn() });
  expect(state.setResult).toHaveBeenCalledWith({
    error: "two.pdf: messages.requestFailed",
    success: "messages.batchSummary",
  });
  expect(state.setVersions).toHaveBeenCalledWith([selection]);
  expect(state.refresh).toHaveBeenCalledTimes(1);
  expect(state.setFiles).toHaveBeenCalledWith([state.files[1]]);
  expect(state.setValue).toHaveBeenCalledWith("document", [state.files[1]]);
});

it("clears both the file state and RHF when an unsupported replacement is selected", () => {
  const tree = UploadDocumentForm();
  const field = tree.props.children[0].props.children[0];
  const dropzone = field.props.render().props.children[1].props.children;
  dropzone.props.onFileSelect([new File(["text"], "unsupported.txt", { type: "text/plain" })]);
  expect(state.setFiles).toHaveBeenCalledWith([]);
  expect(state.setValue).toHaveBeenCalledWith("document", [], { shouldValidate: true });
  expect(state.upload).not.toHaveBeenCalled();
});

it.each(["Счёт.PDF", "Счёт.XLS"])(
  "accepts %s when the operating system provides no MIME type",
  (name) => {
    const tree = UploadDocumentForm();
    const field = tree.props.children[0].props.children[0];
    const dropzone = field.props.render().props.children[1].props.children;
    const file = new File(["scan"], name);
    expect(dropzone.props.accept.split(",")).toContain(
      name.slice(name.lastIndexOf(".")).toLowerCase(),
    );
    dropzone.props.onFileSelect([file]);
    expect(state.setFiles).toHaveBeenCalledWith([file]);
    expect(state.setValue).toHaveBeenCalledWith("document", [file], { shouldValidate: true });
  },
);

it.each(["Скан.PNG", "Скан.JPG", "Скан.JPEG"])("asks for a supported document for %s", (name) => {
  const tree = UploadDocumentForm();
  const field = tree.props.children[0].props.children[0];
  const dropzone = field.props.render().props.children[1].props.children;
  const extension = name.slice(name.lastIndexOf(".")).toLowerCase();
  expect(dropzone.props.accept.split(",")).not.toContain(extension);
  dropzone.props.onFileSelect([new File(["scan"], name)]);
  expect(state.setResult).toHaveBeenCalledWith({ error: "messages.missingPdf", success: null });
  expect(state.upload).not.toHaveBeenCalled();
});

it("accepts images in the upload form when OCR is enabled", () => {
  state.ocrEnabled = true;
  const tree = UploadDocumentForm();
  const field = tree.props.children[0].props.children[0];
  const dropzone = field.props.render().props.children[1].props.children;
  const image = new File(["scan"], "Скан.PNG");

  expect(dropzone.props.accept.split(",")).toContain(".png");
  dropzone.props.onFileSelect([image]);
  expect(state.setFiles).toHaveBeenCalledWith([image]);
  expect(state.upload).not.toHaveBeenCalled();
});

it("reports only successful uploads sent to manual review", async () => {
  state.files = [new File(["pdf"], "batch.pdf")];
  state.upload.mockResolvedValueOnce({
    errorKey: null,
    successCount: 2,
    failedCount: 1,
    duplicateCount: 0,
    replacementCount: 0,
    results: [
      { fileName: "first.pdf", errorKey: null, reviewRequired: true },
      { fileName: "second.pdf", errorKey: null, reviewRequired: true },
      { fileName: "third.pdf", errorKey: "pdfOcrFailed", reviewRequired: true },
    ],
  });
  const tree = UploadDocumentForm();
  await tree.props.children[0].props.onSubmit({ preventDefault: vi.fn() });
  expect(state.setResult).toHaveBeenLastCalledWith({
    error: "third.pdf: messages.pdfOcrFailed",
    success: "messages.batchSummary messages.reviewSummary:2",
  });
});

it("reports manual review when counterparty confirmation completes an upload", async () => {
  const file = new File(["image"], "scan.png");
  state.parties = [
    {
      file,
      fileName: file.name,
      sourcePages: [1],
      selection: { questions: [{ role: "supplier" }] },
      choices: {},
    },
  ];
  state.upload.mockResolvedValueOnce({
    errorKey: null,
    successCount: 1,
    failedCount: 0,
    duplicateCount: 0,
    replacementCount: 0,
    results: [{ fileName: file.name, errorKey: null, reviewRequired: true }],
  });
  const tree = UploadDocumentForm();
  tree.props.children[1].props.onConfirm({});
  await state.pending;
  expect(state.setResult).toHaveBeenLastCalledWith({
    error: null,
    success: "messages.batchSummary messages.reviewSummary:1",
  });
  const payload = state.upload.mock.calls[0]?.[0] as FormData;
  expect(payload.get("document")).toBe(file);
  expect(payload.get("sourcePages")).toBe("[1]");
  expect(payload.has("retrySourcePages")).toBe(false);
});

const pendingParty = (file: File, page: number) => ({
  file,
  fileName: `batch [${page}].pdf`,
  sourcePages: [page],
  selection: { questions: [{ role: "supplier" }] },
  choices: {},
});

it("retries pending pages in the confirmation request and rechecks other files separately", async () => {
  const file = new File(["first"], "batch.pdf");
  const sameName = new File(["second"], "batch.pdf");
  const anchor = pendingParty(file, 1);
  const differentFile = pendingParty(sameName, 2);
  const resolved = pendingParty(file, 2);
  const stillPending = pendingParty(file, 3);
  state.parties = [anchor, differentFile, resolved, stillPending];

  const selection = {
    questions: [{ role: "recipient", options: [{ id: 31, name: "New option" }] }],
  };
  const firstVersion = { previous: { id: 5 }, uploaded: { id: 6 } };
  const secondVersion = { previous: { id: 7 }, uploaded: { id: 8 } };
  state.upload.mockResolvedValueOnce({
    errorKey: null,
    successCount: 2,
    failedCount: 0,
    duplicateCount: 0,
    replacementCount: 2,
    results: [
      {
        fileName: anchor.fileName,
        sourcePages: [1],
        errorKey: null,
        versionSelection: firstVersion,
      },
      {
        fileName: resolved.fileName,
        sourcePages: [2],
        errorKey: null,
        reviewRequired: true,
        versionSelection: secondVersion,
      },
      {
        fileName: stillPending.fileName,
        sourcePages: [3],
        errorKey: "partySelectionRequired",
        partySelection: selection,
      },
    ],
  });
  state.upload.mockResolvedValueOnce({
    errorKey: null,
    successCount: 1,
    failedCount: 0,
    duplicateCount: 0,
    replacementCount: 0,
    results: [{ fileName: differentFile.fileName, sourcePages: [2], errorKey: null }],
  });

  const dialog = UploadDocumentForm().props.children[1];
  expect(dialog.props.retryRelated).toBe(true);
  dialog.props.onConfirm({ supplier: { mode: "existing", id: 8 } });
  await state.pending;
  const payload = state.upload.mock.calls[0]?.[0] as FormData;
  expect(payload.get("document")).toBe(file);
  expect(payload.get("sourcePages")).toBe("[1]");
  expect(payload.get("retrySourcePages")).toBe("[[2],[3]]");
  expect(payload.get("partyChoices")).toBe('{"supplier":{"mode":"existing","id":8}}');
  const other = state.upload.mock.calls[1]?.[0] as FormData;
  expect(other.get("document")).toBe(sameName);
  expect(other.get("sourcePages")).toBe("[2]");
  expect(other.has("partyChoices")).toBe(false);
  expect(state.upload).toHaveBeenCalledTimes(2);
  expect(state.setResult).toHaveBeenLastCalledWith({
    error: null,
    success: "messages.batchSummary messages.reviewSummary:1",
  });
  expect(state.setVersions.mock.calls[0]?.[0]([])).toEqual([firstVersion, secondVersion]);
  expect(state.setParties).toHaveBeenLastCalledWith([{ ...stillPending, selection, choices: {} }]);
});

it("uploads the remaining files after creating their shared supplier once", async () => {
  const files = ["one.pdf", "two.pdf", "three.pdf", "four.pdf"].map(
    (fileName) => new File([fileName], fileName),
  );
  state.parties = files.map((file) => ({ ...pendingParty(file, 1), sourcePages: undefined }));
  state.upload.mockImplementation(async (data: FormData) => ({
    errorKey: null,
    successCount: 1,
    failedCount: 0,
    duplicateCount: 0,
    replacementCount: 0,
    results: [{ fileName: (data.get("document") as File).name, errorKey: null }],
  }));

  UploadDocumentForm().props.children[1].props.onConfirm({
    supplier: { mode: "create", name: "Example publisher" },
  });
  await state.pending;

  const requests = state.upload.mock.calls.map(([data]) => data as FormData);
  expect(requests.map((data) => data.get("document"))).toEqual(files);
  expect(requests.filter((data) => data.has("partyChoices"))).toEqual(requests.slice(0, 1));
  expect(state.setParties).toHaveBeenLastCalledWith([]);
  expect(state.refresh).toHaveBeenCalledTimes(1);
});

it("updates the current question without changing pending siblings when confirmation is incomplete", async () => {
  const file = new File(["pdf"], "batch.pdf");
  const anchor = pendingParty(file, 1);
  const sibling = pendingParty(file, 2);
  state.parties = [anchor, sibling];
  const selection = { questions: [{ role: "recipient" }] };
  state.upload.mockResolvedValueOnce({
    errorKey: null,
    results: [{ errorKey: "partySelectionRequired", partySelection: selection }],
  });
  const dialog = UploadDocumentForm().props.children[1];
  const choices = { supplier: { mode: "existing", id: 8 } };
  dialog.props.onConfirm(choices);
  await state.pending;
  const updated = state.setParties.mock.calls[0]?.[0](state.parties);
  expect(updated).toEqual([{ ...anchor, selection, choices }, sibling]);
  expect(updated[1]).toBe(sibling);
  expect(state.setResult).not.toHaveBeenCalled();
  expect(state.refresh).not.toHaveBeenCalled();
});

it("keeps the same pending queue when the anchor confirmation fails", async () => {
  const file = new File(["pdf"], "batch.pdf");
  state.parties = [pendingParty(file, 1), pendingParty(file, 2)];
  state.upload.mockResolvedValueOnce({
    errorKey: null,
    results: [{ errorKey: "partyResolutionFailed", detail: "aliasConflict" }],
  });
  UploadDocumentForm().props.children[1].props.onConfirm({});
  await state.pending;
  expect(state.setParties).not.toHaveBeenCalled();
  expect(state.setPartyError).toHaveBeenLastCalledWith("errors.aliasConflict");
});

it("keeps the in-flight OCR batch selection and prevents a second submission", async () => {
  state.uploading = true;
  const tree = UploadDocumentForm();
  const field = tree.props.children[0].props.children[0];
  const dropzone = field.props.render().props.children[1].props.children;
  expect(dropzone.props.disabled).toBe(true);
  dropzone.props.onFileSelect([new File(["pdf"], "replacement.pdf")]);
  await tree.props.children[0].props.onSubmit({ preventDefault: vi.fn() });
  expect(state.setFiles).not.toHaveBeenCalled();
  expect(state.upload).not.toHaveBeenCalled();
});

it("keeps the version choice open and reports a lost response inside the dialog", async () => {
  const version = {
    id: 1,
    sourceFileName: "one.pdf",
    documentDate: null,
    documentNumber: "1",
    totalAmount: "1",
    currency: "UAH",
    revision: 1,
  };
  state.versions = [{ previous: version, uploaded: { ...version, id: 2 } }];
  state.selectVersion.mockRejectedValueOnce(new Error("Lost response"));
  const tree = UploadDocumentForm();
  const dialogContent = tree.props.children[2].props.children;
  const choices = dialogContent.props.children[1].props.children;
  choices[0].props.children[4].props.onClick();
  await state.pending;
  expect(state.setVersionError).toHaveBeenLastCalledWith("messages.requestFailed");
  expect(state.setVersions).not.toHaveBeenCalled();
  expect(state.refresh).not.toHaveBeenCalled();
});
