import { beforeEach, describe, expect, it, vi } from "vitest";

import { DocumentStatus, Prisma } from "@/generated/prisma/client";
import { PartySelectionRequired } from "@/lib/counterparties/service";
import { InvalidDocumentDateError } from "@/lib/documents/date";
import { readOcrDraft } from "@/lib/documents/ocr-draft";
import { InvoiceDetectionError } from "@/lib/pdf/parser";

const prepareInvoiceFilesMock = vi.hoisted(() => vi.fn());
const resolvePartiesMock = vi.hoisted(() => vi.fn());
const authMock = vi.hoisted(() => vi.fn());
const saveUploadedFileMock = vi.hoisted(() => vi.fn());
const extractVisiblePdfTextMock = vi.hoisted(() => vi.fn());
const detectAndParseDocumentMock = vi.hoisted(() => vi.fn());
const ingestInvoiceDocumentMock = vi.hoisted(() => vi.fn());
const ingestVatInvoiceMock = vi.hoisted(() => vi.fn());
const revalidatePathMock = vi.hoisted(() => vi.fn());
const unlinkMock = vi.hoisted(() => vi.fn());
const readFileMock = vi.hoisted(() => vi.fn());
const retireDocumentForNewVersionMock = vi.hoisted(() => vi.fn());
const autoMatchTaxInvoiceMock = vi.hoisted(() => vi.fn());
const deleteDocumentWithCoverageRefreshMock = vi.hoisted(() => vi.fn());
const rematchUncoveredTaxInvoicesForInvoiceMock = vi.hoisted(() => vi.fn());
const copyDocumentIssueMappingsMock = vi.hoisted(() => vi.fn());
const selectInvoiceDocumentVersionMock = vi.hoisted(() => vi.fn());

const prismaState = vi.hoisted(() => ({
  transaction: vi.fn(),
  supplierFindUnique: vi.fn(),
  supplierFindFirst: vi.fn(),
  supplierFindMany: vi.fn(),
  documentFindFirst: vi.fn(),
  documentFindMany: vi.fn(),
  documentCreate: vi.fn(),
  documentUpdate: vi.fn(),
  documentDelete: vi.fn(),
  documentFindUnique: vi.fn(),
  userFindUnique: vi.fn(),
}));

vi.mock("next/cache", () => ({
  revalidatePath: revalidatePathMock,
}));

vi.mock("node:fs/promises", () => ({
  readFile: readFileMock,
  unlink: unlinkMock,
}));

vi.mock("@/auth", () => ({
  auth: authMock,
}));

vi.mock("@/lib/files/save-upload", () => ({
  saveUploadedFile: saveUploadedFileMock,
}));

vi.mock("@/lib/pdf/extract-pdf-text", () => ({
  PdfExtractionError: class PdfExtractionError extends Error {
    constructor(
      public readonly code: string,
      public readonly detail?: string,
    ) {
      super(detail ?? code);
    }
  },
  extractVisiblePdfText: extractVisiblePdfTextMock,
}));

vi.mock("@/lib/pdf/parser", async () => {
  const actual = await vi.importActual<typeof import("@/lib/pdf/parser")>("@/lib/pdf/parser");

  return {
    ...actual,
    detectAndParseDocument: detectAndParseDocumentMock,
  };
});

vi.mock("@/lib/pdf/split-invoices", () => ({ prepareInvoiceFiles: prepareInvoiceFilesMock }));

vi.mock("@/lib/pdf/persist", () => ({
  ingestInvoiceDocument: ingestInvoiceDocumentMock,
  ingestVatInvoice: ingestVatInvoiceMock,
}));

vi.mock("@/lib/documents/revisions", () => ({
  copyDocumentIssueMappings: copyDocumentIssueMappingsMock,
  selectInvoiceDocumentVersion: selectInvoiceDocumentVersionMock,
}));

vi.mock("@/lib/documents/tax-coverage", () => ({
  autoMatchTaxInvoice: autoMatchTaxInvoiceMock,
  deleteDocumentWithCoverageRefresh: deleteDocumentWithCoverageRefreshMock,
  rematchUncoveredTaxInvoicesForInvoice: rematchUncoveredTaxInvoicesForInvoiceMock,
  retireDocumentForNewVersion: retireDocumentForNewVersionMock,
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: prismaState.transaction,
    user: {
      findUnique: prismaState.userFindUnique,
    },
    supplier: {
      findUnique: prismaState.supplierFindUnique,
      findFirst: prismaState.supplierFindFirst,
      findMany: prismaState.supplierFindMany,
    },
    document: {
      findFirst: prismaState.documentFindFirst,
      findMany: prismaState.documentFindMany,
      create: prismaState.documentCreate,
      update: prismaState.documentUpdate,
      delete: prismaState.documentDelete,
      findUnique: prismaState.documentFindUnique,
    },
  },
}));

vi.mock("@/lib/counterparties/service", async () => ({
  ...(await vi.importActual<typeof import("@/lib/counterparties/service")>(
    "@/lib/counterparties/service",
  )),
  resolveCounterparties: resolvePartiesMock,
}));

import { deleteDocument, selectInvoiceVersion, uploadInvoice } from "@/app/actions/documents";

describe("uploadInvoice", () => {
  beforeEach(() => {
    resolvePartiesMock.mockReset();
    resolvePartiesMock.mockImplementation(async (parsed, contour) => ({
      supplier: {
        id: 101,
        name: parsed.supplier.name,
        taxId: parsed.supplier.taxId
          ? `${parsed.supplier.taxId}${contour === "RU" && parsed.supplier.kpp ? `/${parsed.supplier.kpp}` : ""}`
          : ((await prismaState.supplierFindMany())[0]?.taxId ?? "name:unknown"),
      },
      recipient: {
        id: 102,
        name: parsed.recipient.name,
        taxId: parsed.recipient.taxId ?? "name:recipient",
      },
    }));
    authMock.mockReset();
    saveUploadedFileMock.mockReset();
    extractVisiblePdfTextMock.mockReset();
    detectAndParseDocumentMock.mockReset();
    ingestInvoiceDocumentMock.mockReset();
    ingestVatInvoiceMock.mockReset();
    revalidatePathMock.mockReset();
    unlinkMock.mockReset();
    readFileMock.mockReset();
    retireDocumentForNewVersionMock.mockReset();
    autoMatchTaxInvoiceMock.mockReset();
    deleteDocumentWithCoverageRefreshMock.mockReset();
    rematchUncoveredTaxInvoicesForInvoiceMock.mockReset();
    copyDocumentIssueMappingsMock.mockReset();
    selectInvoiceDocumentVersionMock.mockReset();
    prismaState.transaction.mockReset().mockImplementation(async (operation) =>
      operation({
        document: {
          findFirst: prismaState.documentFindFirst,
          create: prismaState.documentCreate,
        },
      }),
    );
    prismaState.supplierFindUnique.mockReset();
    prismaState.supplierFindFirst.mockReset();
    prismaState.supplierFindMany.mockReset();
    prismaState.documentFindFirst.mockReset();
    prismaState.documentFindMany.mockReset();
    prismaState.documentCreate.mockReset();
    prismaState.documentUpdate.mockReset();
    prismaState.documentDelete.mockReset();
    prismaState.documentFindUnique.mockReset();
    prismaState.userFindUnique.mockReset();

    prepareInvoiceFilesMock.mockReset().mockResolvedValue(null);
    authMock.mockResolvedValue({
      user: { id: 7 },
    });
    prismaState.userFindUnique.mockResolvedValue({ id: 7 });
    saveUploadedFileMock.mockResolvedValue("/tmp/doc.pdf");
    readFileMock.mockResolvedValue(Buffer.from("pdf"));
    extractVisiblePdfTextMock.mockResolvedValue("pdf text");
    prismaState.supplierFindUnique.mockResolvedValue({ id: 101 });
    prismaState.supplierFindFirst.mockResolvedValue(null);
    prismaState.supplierFindMany.mockResolvedValue([]);
    prismaState.documentFindFirst.mockResolvedValue(null);
    prismaState.documentFindMany.mockResolvedValue([]);
    prismaState.documentCreate.mockResolvedValue({ id: 501 });
    prismaState.documentUpdate.mockResolvedValue({ id: 501 });
    ingestVatInvoiceMock.mockResolvedValue({ id: 501, extractionStatus: DocumentStatus.PROCESSED });
    ingestInvoiceDocumentMock.mockResolvedValue({
      id: 501,
      extractionStatus: DocumentStatus.PROCESSED,
    });
    unlinkMock.mockResolvedValue(undefined);
    retireDocumentForNewVersionMock.mockResolvedValue([]);
    autoMatchTaxInvoiceMock.mockResolvedValue(undefined);
    deleteDocumentWithCoverageRefreshMock.mockResolvedValue([]);
    rematchUncoveredTaxInvoicesForInvoiceMock.mockResolvedValue(undefined);
    copyDocumentIssueMappingsMock.mockResolvedValue(0);
    selectInvoiceDocumentVersionMock.mockResolvedValue({ taxInvoiceDocumentIds: [] });
  });

  const detectedForPartyReview = () => ({
    contour: "UA",
    documentTypeId: 2,
    parserVersion: "invoice-ua-v1",
    parsed: {
      documentType: "Рахунок",
      documentNumber: "1",
      documentDate: "01.01.2026",
      supplier: { name: "Supplier", taxId: "12345678", kpp: null },
      recipient: { name: "Unknown", taxId: null, kpp: null },
      baseAmount: "10.00",
      vatAmount: "2.00",
      totalAmount: "12.00",
      lineItems: [],
      rawText: "pdf text",
      reviewRequired: false,
    },
  });
  it("uploads separate invoices while preserving their source page ranges for confirmation", async () => {
    const file = new File(["pdf"], "batch.pdf");
    prepareInvoiceFilesMock.mockResolvedValue([
      {
        file: new File(["first"], "batch [1,2].pdf"),
        extractedText: "first invoice",
        sourcePages: [1, 2],
        ocrEngine: "legacy",
      },
      {
        file: new File(["second"], "batch [3].pdf"),
        extractedText: "second invoice",
        sourcePages: [3],
        ocrEngine: "legacy",
      },
    ]);
    detectAndParseDocumentMock.mockReturnValue({
      ...detectedForPartyReview(),
      contour: "RU",
      parserVersion: "invoice-ru-pdf-v1",
    });
    const data = new FormData();
    data.append("document", file);
    const result = await uploadInvoice(data);
    expect(result.successCount).toBe(2);
    expect(result.results.map((item) => [item.sourceFileName, item.sourcePages])).toEqual([
      ["batch.pdf", [1, 2]],
      ["batch.pdf", [3]],
    ]);
    expect(ingestInvoiceDocumentMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ contour: "RU", rawText: "first invoice" }),
    );
    expect(ingestInvoiceDocumentMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ contour: "RU", rawText: "second invoice" }),
    );
    data.append("sourcePages", JSON.stringify([3]));
    await uploadInvoice(data);
    expect(prepareInvoiceFilesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: "batch.pdf" }),
      [3],
    );
  });

  it("rejects unordered or repeated source pages before processing a PDF", async () => {
    const data = new FormData();
    data.append("document", new File(["pdf"], "batch.pdf"));
    data.append("sourcePages", JSON.stringify([2, 1]));
    expect((await uploadInvoice(data)).errorKey).toBe("invalidInput");
    expect(prepareInvoiceFilesMock).not.toHaveBeenCalled();
  });

  it("asks for a text PDF without storing a scan", async () => {
    const { PdfExtractionError } = await import("@/lib/pdf/extract-pdf-text");
    prepareInvoiceFilesMock.mockRejectedValue(
      new PdfExtractionError("pdfHasNoTextLayer", "Text required"),
    );
    const data = new FormData();
    data.append("document", new File(["%PDF-1.7"], "scan.pdf"));

    const result = await uploadInvoice(data);

    expect(result).toMatchObject({ failedCount: 1, results: [{ errorKey: "pdfHasNoTextLayer" }] });
    expect(saveUploadedFileMock).not.toHaveBeenCalled();
    expect(prismaState.documentCreate).not.toHaveBeenCalled();
  });

  it.each([1, 2] as const)(
    "keeps extraction disagreement in review when persisting document type %s",
    async (documentTypeId) => {
      const original = detectedForPartyReview();
      detectAndParseDocumentMock.mockReturnValue({ ...original, documentTypeId });
      prepareInvoiceFilesMock.mockResolvedValue([
        {
          file: new File(["pdf"], "uncertain.pdf"),
          extractedText: "unaltered OCR text",
          reviewRequired: true,
          ocrEngine: "legacy",
        },
      ]);
      const data = new FormData();
      data.append("document", new File(["pdf"], "uncertain.pdf"));
      // A client field cannot suppress server-derived extraction diagnostics.
      data.append("forceReview", "false");
      const result = await uploadInvoice(data);
      expect(result.successCount).toBe(1);
      expect(resolvePartiesMock).toHaveBeenCalledWith(
        expect.objectContaining({ reviewRequired: true }),
        "UA",
        undefined,
      );
      if (documentTypeId === 1) {
        expect(ingestVatInvoiceMock).toHaveBeenCalledWith(
          expect.objectContaining({ rawText: "unaltered OCR text", forceReview: true }),
        );
      } else {
        expect(ingestInvoiceDocumentMock).toHaveBeenCalledWith(
          expect.objectContaining({
            rawText: "unaltered OCR text",
            parsed: expect.objectContaining({ reviewRequired: true }),
          }),
        );
      }
      expect(original.parsed.reviewRequired).toBe(false);
    },
  );

  it.each([1, 2] as const)(
    "keeps a parsed Rust result under review for document type %s",
    async (documentTypeId) => {
      const original = detectedForPartyReview();
      detectAndParseDocumentMock.mockReturnValue({ ...original, documentTypeId });
      const file = new File(["pdf"], "rust.pdf", { type: "application/pdf" });
      prepareInvoiceFilesMock.mockResolvedValue([
        { file, extractedText: "Rust OCR text", ocrEngine: "rust", reviewRequired: true },
      ]);
      ingestVatInvoiceMock.mockResolvedValue({
        id: 501,
        extractionStatus: DocumentStatus.NEEDS_REVIEW,
        reviewRequired: true,
      });
      ingestInvoiceDocumentMock.mockResolvedValue({
        id: 501,
        extractionStatus: DocumentStatus.NEEDS_REVIEW,
        reviewRequired: true,
      });
      const data = new FormData();
      data.append("document", file);

      const result = await uploadInvoice(data);

      expect(result.successCount).toBe(1);
      expect(result.results[0]).toMatchObject({ errorKey: null, reviewRequired: true });
      expect(extractVisiblePdfTextMock).not.toHaveBeenCalled();
      expect(detectAndParseDocumentMock).toHaveBeenCalledWith("Rust OCR text");
      if (documentTypeId === 1) {
        expect(ingestVatInvoiceMock).toHaveBeenCalledWith(
          expect.objectContaining({ rawText: "Rust OCR text", forceReview: true }),
        );
      } else {
        expect(ingestInvoiceDocumentMock).toHaveBeenCalledWith(
          expect.objectContaining({
            rawText: "Rust OCR text",
            parsed: expect.objectContaining({ reviewRequired: true }),
          }),
        );
      }
      expect(autoMatchTaxInvoiceMock).not.toHaveBeenCalled();
      expect(rematchUncoveredTaxInvoicesForInvoiceMock).not.toHaveBeenCalled();
      expect(original.parsed.reviewRequired).toBe(false);
    },
  );

  it("requests a counterparty choice without storing a document or counting a failure", async () => {
    detectAndParseDocumentMock.mockReturnValue(detectedForPartyReview());
    const question = {
      role: "recipient" as const,
      sourceName: "Unknown",
      sourceTaxId: null,
      suggestedName: "Unknown",
      options: [],
    };
    resolvePartiesMock.mockRejectedValue(new PartySelectionRequired([question]));
    const data = new FormData();
    data.append("document", new File(["pdf"], "unknown.pdf"));
    const result = await uploadInvoice(data);
    expect(result.successCount).toBe(0);
    expect(result.failedCount).toBe(0);
    expect(result.results[0]).toMatchObject({
      errorKey: "partySelectionRequired",
      partySelection: { questions: [question] },
    });
    expect(prismaState.documentCreate).not.toHaveBeenCalled();
    expect(ingestInvoiceDocumentMock).not.toHaveBeenCalled();
    expect(unlinkMock).toHaveBeenCalledWith("/tmp/doc.pdf");
  });
  it("validates and forwards explicit choices while reparsing the uploaded file", async () => {
    detectAndParseDocumentMock.mockReturnValue(detectedForPartyReview());
    const choices = { recipient: { mode: "existing", id: 5 } };
    const data = new FormData();
    data.append("document", new File(["pdf"], "confirmed.pdf"));
    data.append("partyChoices", JSON.stringify(choices));
    const result = await uploadInvoice(data);
    expect(result.successCount).toBe(1);
    expect(resolvePartiesMock).toHaveBeenCalledWith(detectedForPartyReview().parsed, "UA", choices);
    expect(detectAndParseDocumentMock).toHaveBeenCalledWith("pdf text");
  });
  it("rejects malformed or multi-file counterparty confirmations before saving files", async () => {
    const data = new FormData();
    data.append("document", new File(["pdf"], "one.pdf"));
    data.append("partyChoices", '{"recipient":{"mode":"existing","id":-1}}');
    expect((await uploadInvoice(data)).errorKey).toBe("invalidInput");
    data.set("partyChoices", '{"recipient":{"mode":"existing","id":5}}');
    data.append("document", new File(["pdf"], "two.pdf"));
    expect((await uploadInvoice(data)).errorKey).toBe("invalidInput");
    expect(saveUploadedFileMock).not.toHaveBeenCalled();
  });

  const packetConfirmation = () => {
    const parts = [1, 2, 3].map((page) => ({
      file: new File([`invoice ${page}`], `batch [${page}].pdf`),
      extractedText: `invoice ${page}`,
      sourcePages: [page],
      ocrEngine: "rust",
    }));
    prepareInvoiceFilesMock.mockResolvedValue(parts);
    detectAndParseDocumentMock.mockImplementation((text: string) => {
      const document = detectedForPartyReview();
      return { ...document, parsed: { ...document.parsed, documentNumber: text.at(-1) } };
    });
    const choices = { supplier: { mode: "existing", id: 101 } };
    const data = new FormData();
    data.set("document", new File(["packet"], "batch.pdf"));
    data.set("sourcePages", "[2]");
    data.set("partyChoices", JSON.stringify(choices));
    data.set("retrySourcePages", "[[1],[3]]");
    return { data, choices };
  };

  it("confirms the selected invoice first and independently rematches the remaining packet", async () => {
    const { data, choices } = packetConfirmation();
    const question = {
      role: "supplier" as const,
      sourceName: "Different supplier",
      sourceTaxId: null,
      suggestedName: "Different supplier",
      options: [],
    };
    resolvePartiesMock.mockImplementation(async (parsed) => {
      if (parsed.documentNumber === "3") throw new PartySelectionRequired([question]);
      return {
        supplier: { id: 101, name: "Supplier", taxId: "12345678" },
        recipient: { id: 102, name: "Recipient", taxId: "name:recipient" },
      };
    });

    const result = await uploadInvoice(data);

    expect(result.successCount).toBe(2);
    expect(result.failedCount).toBe(0);
    expect(result.results.map((item) => [item.sourcePages, item.errorKey])).toEqual([
      [[2], null],
      [[1], null],
      [[3], "partySelectionRequired"],
    ]);
    expect(
      resolvePartiesMock.mock.calls.map(([parsed, _, options]) => [parsed.documentNumber, options]),
    ).toEqual([
      ["2", choices],
      ["1", undefined],
      ["3", undefined],
    ]);
    expect(ingestInvoiceDocumentMock).toHaveBeenCalledTimes(2);
  });

  it("leaves sibling invoices untouched while the selected invoice needs more input", async () => {
    const { data } = packetConfirmation();
    resolvePartiesMock.mockRejectedValueOnce(new PartySelectionRequired([]));
    const result = await uploadInvoice(data);
    expect(result.results.map((item) => [item.sourcePages, item.errorKey])).toEqual([
      [[2], "partySelectionRequired"],
    ]);
    expect(resolvePartiesMock).toHaveBeenCalledTimes(1);
    expect(ingestInvoiceDocumentMock).not.toHaveBeenCalled();
  });

  it("does not retry an invoice omitted from the packet confirmation", async () => {
    const { data } = packetConfirmation();
    data.set("retrySourcePages", "[[3]]");
    const result = await uploadInvoice(data);
    expect(result.results.map((item) => item.sourcePages)).toEqual([[2], [3]]);
    expect(ingestInvoiceDocumentMock).toHaveBeenCalledTimes(2);
  });

  it("rejects overlapping or unknown retry page groups before saving any document", async () => {
    const { data } = packetConfirmation();
    data.set("retrySourcePages", "[[1,2]]");
    expect((await uploadInvoice(data)).errorKey).toBe("invalidInput");
    expect(prepareInvoiceFilesMock).not.toHaveBeenCalled();

    data.set("retrySourcePages", "[[1,3]]");
    expect((await uploadInvoice(data)).results[0]?.errorKey).toBe("pdfReadFailed");
    expect(saveUploadedFileMock).not.toHaveBeenCalled();
  });

  it("allows the same supplier/date/number across different contours", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "RU",
      parserVersion: "vat-invoice-ru-v1",
      documentTypeId: 1,
      parsed: {
        documentType: "Счет-фактура",
        documentNumber: "45",
        documentDate: "11.04.2026",
        supplier: { name: 'ООО "Демо-принт"', taxId: "7701234567", kpp: "770101001" },
        recipient: { name: 'ООО "Демо"', taxId: "7712345678", kpp: "771201001" },
        totalAmount: "1.00",
        vatAmount: "0.20",
        baseAmount: "0.80",
        lineItems: [],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "ru.pdf", { type: "application/pdf" }));

    const result = await uploadInvoice(formData);

    expect(result.errorKey).toBeNull();
    expect(result.successCount).toBe(1);
    expect(prismaState.documentFindFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          documentContour: "RU",
          documentNumber: "45",
          supplierId: 101,
          documentTypeId: 1,
        }),
      }),
    );
    expect(prismaState.supplierFindUnique).toHaveBeenCalledWith({
      where: { taxId: "7701234567/770101001" },
      select: { id: true },
    });
    expect(ingestVatInvoiceMock).toHaveBeenCalledWith({
      resolvedParties: expect.objectContaining({
        supplier: expect.objectContaining({ id: 101 }),
        recipient: expect.objectContaining({ id: 102 }),
      }),
      documentId: 501,
      contour: "RU",
      rawText: "pdf text",
    });
  });

  it("reports when a newly uploaded invoice replaces its current version", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "RU",
      parserVersion: "vat-invoice-ru-v1",
      documentTypeId: 1,
      parsed: {
        documentType: "Счет-фактура",
        documentNumber: "101",
        documentDate: "02.04.2026",
        supplier: { name: 'ООО "Демо-принт"', taxId: "7701234567", kpp: "770101001" },
        recipient: { name: 'ООО "Демо"', taxId: "7712345678", kpp: "771201001" },
        totalAmount: "1.00",
        vatAmount: "0.20",
        baseAmount: "0.80",
        lineItems: [],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });
    prismaState.documentFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 500,
      revision: 1,
      sourceFileName: "previous.pdf",
      isCurrent: true,
    });

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "replacement.pdf", { type: "application/pdf" }));

    const result = await uploadInvoice(formData);

    expect(result.replacementCount).toBe(1);
    expect(result.results[0]).toMatchObject({
      replacedDocumentId: 500,
      replacedDocumentName: "previous.pdf",
      replacedRevision: 1,
      revision: 2,
    });
    expect(retireDocumentForNewVersionMock).toHaveBeenCalledWith({
      documentId: 500,
      documentTypeId: 1,
      newDocumentId: 501,
    });
    expect(prismaState.documentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ isCurrent: false }),
    });
    expect(ingestVatInvoiceMock.mock.invocationCallOrder[0]).toBeLessThan(
      retireDocumentForNewVersionMock.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("stages a Rust tax invoice revision without retiring or rematching the active version", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      ...detectedForPartyReview(),
      documentTypeId: 1,
      parserVersion: "vat-invoice-ua-v1",
    });
    const file = new File(["pdf"], "replacement.pdf", { type: "application/pdf" });
    prepareInvoiceFilesMock.mockResolvedValue([
      { file, extractedText: "Rust tax invoice", ocrEngine: "rust", reviewRequired: true },
    ]);
    prismaState.documentFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 500,
      sourceFileName: "current.pdf",
      documentNumber: "1",
      documentDate: new Date("2026-01-01"),
      totalAmount: "12.00",
      currency: "UAH",
      documentContour: "UA",
      revision: 1,
      isCurrent: true,
      supplier: { name: "Supplier" },
      recipient: { name: "Recipient" },
    });
    const data = new FormData();
    data.append("document", file);

    const result = await uploadInvoice(data);

    expect(result).toMatchObject({
      successCount: 1,
      replacementCount: 0,
      results: [
        {
          errorKey: null,
          reviewRequired: true,
          replacedDocumentId: null,
          versionSelection: { previous: { id: 500 }, uploaded: { id: 501 } },
        },
      ],
    });
    expect(prismaState.documentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        documentTypeId: 1,
        isCurrent: false,
        revision: 2,
        supersedesId: 500,
      }),
    });
    expect(ingestVatInvoiceMock).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: 501, forceReview: true }),
    );
    expect(retireDocumentForNewVersionMock).not.toHaveBeenCalled();
    expect(autoMatchTaxInvoiceMock).not.toHaveBeenCalled();
  });

  it("keeps the current tax invoice active when its replacement fails to ingest", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "UA",
      parserVersion: "vat-invoice-ua-v1",
      documentTypeId: 1,
      parsed: {
        documentType: "Податкова накладна",
        documentNumber: "101",
        documentDate: "02.04.2026",
        supplier: { name: "Постачальник", taxId: "12345678", kpp: null },
        recipient: { name: "Покупець", taxId: "87654321", kpp: null },
        totalAmount: "1.00",
        vatAmount: "0.20",
        baseAmount: "0.80",
        lineItems: [],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });
    prismaState.documentFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 500,
      revision: 1,
      sourceFileName: "current.pdf",
      isCurrent: true,
    });
    ingestVatInvoiceMock.mockRejectedValue(new Error("ingestion failed"));

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "replacement.pdf", { type: "application/pdf" }));
    const result = await uploadInvoice(formData);

    expect(result.failedCount).toBe(1);
    expect(retireDocumentForNewVersionMock).not.toHaveBeenCalled();
    expect(prismaState.documentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ isCurrent: false }),
    });
  });

  it("does not leave a failed first upload as the current document", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "UA",
      parserVersion: "invoice-ua-v1",
      documentTypeId: 2,
      parsed: {
        documentType: "Рахунок",
        documentNumber: "101",
        documentDate: "02.04.2026",
        supplier: { name: "Постачальник", taxId: "12345678", kpp: null },
        recipient: { name: "Покупець", taxId: "87654321", kpp: null },
        totalAmount: "1.00",
        vatAmount: "0.20",
        baseAmount: "0.80",
        lineItems: [],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });
    ingestInvoiceDocumentMock.mockRejectedValue(new Error("ingestion failed"));

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "new-invoice.pdf", { type: "application/pdf" }));
    const result = await uploadInvoice(formData);

    expect(result.failedCount).toBe(1);
    expect(prismaState.documentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ isCurrent: true }),
    });
    expect(prismaState.documentUpdate).toHaveBeenCalledWith({
      where: { id: 501 },
      data: expect.objectContaining({
        extractionStatus: DocumentStatus.FAILED,
        isCurrent: false,
      }),
    });
  });

  it("uses the stored supplier identity to version invoices without a parsed tax ID", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "UA",
      parserVersion: "invoice-ua-v1",
      documentTypeId: 2,
      parsed: {
        documentType: "Рахунок",
        documentNumber: "101",
        documentDate: "02.04.2026",
        supplier: { name: "Постачальник", taxId: null, kpp: null },
        recipient: { name: "Покупець", taxId: null, kpp: null },
        totalAmount: "2.00",
        vatAmount: "0.00",
        baseAmount: "2.00",
        lineItems: [],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });
    prismaState.supplierFindMany.mockResolvedValue([{ taxId: "name:stored-supplier" }]);
    prismaState.documentFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 500,
      revision: 1,
      sourceFileName: "current.pdf",
      isCurrent: true,
      documentNumber: "101",
      documentDate: new Date("2026-04-02T00:00:00.000Z"),
      totalAmount: { toString: () => "1.00" },
      currency: "UAH",
      documentContour: "UA",
      supplier: { name: "Постачальник" },
      recipient: { name: "Покупець" },
    });

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "replacement.pdf", { type: "application/pdf" }));
    const result = await uploadInvoice(formData);

    expect(result.successCount).toBe(1);
    expect(result.results[0].versionSelection?.previous.id).toBe(500);
    expect(resolvePartiesMock).toHaveBeenCalledWith(
      expect.objectContaining({ supplier: expect.objectContaining({ name: "Постачальник" }) }),
      "UA",
      undefined,
    );
    expect(prismaState.supplierFindUnique).toHaveBeenCalledWith({
      where: { taxId: "name:stored-supplier" },
      select: { id: true },
    });
  });

  it("rechecks uncovered tax invoices when a new invoice arrives", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "UA",
      parserVersion: "invoice-ua-v1",
      documentTypeId: 2,
      parsed: {
        documentType: "Рахунок",
        documentNumber: "101",
        documentDate: "02.04.2026",
        supplier: { name: "Постачальник", taxId: "12345678", kpp: null },
        recipient: { name: "Покупець", taxId: "87654321", kpp: null },
        totalAmount: "1.00",
        vatAmount: "0.20",
        baseAmount: "0.80",
        lineItems: [],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "new-invoice.pdf", { type: "application/pdf" }));
    const result = await uploadInvoice(formData);

    expect(result.successCount).toBe(1);
    expect(rematchUncoveredTaxInvoicesForInvoiceMock).toHaveBeenCalledWith(501);
    expect(ingestInvoiceDocumentMock.mock.invocationCallOrder[0]).toBeLessThan(
      rematchUncoveredTaxInvoicesForInvoiceMock.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("does not let an old file replace its newer active version", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "RU",
      parserVersion: "vat-invoice-ru-v1",
      documentTypeId: 1,
      parsed: {
        documentType: "Счет-фактура",
        documentNumber: "101",
        documentDate: "02.04.2026",
        supplier: { name: 'ООО "Демо-принт"', taxId: "7701234567", kpp: "770101001" },
        recipient: { name: 'ООО "Демо"', taxId: "7712345678", kpp: "771201001" },
        totalAmount: "1.00",
        vatAmount: "0.20",
        baseAmount: "0.80",
        lineItems: [],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });
    prismaState.documentFindFirst
      .mockResolvedValueOnce({ id: 499, isCurrent: false })
      .mockResolvedValueOnce({
        id: 500,
        revision: 2,
        sourceFileName: "current.pdf",
        isCurrent: true,
      });

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "old-copy.pdf", { type: "application/pdf" }));

    const result = await uploadInvoice(formData);

    expect(result.duplicateCount).toBe(1);
    expect(prismaState.documentCreate).not.toHaveBeenCalled();
    expect(retireDocumentForNewVersionMock).not.toHaveBeenCalled();
  });

  it("requires an operator to choose the current replacement invoice", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "UA",
      parserVersion: "invoice-ua-v1",
      documentTypeId: 2,
      parsed: {
        documentType: "Рахунок на оплату",
        documentNumber: "101",
        documentDate: "02.04.2026",
        supplier: { name: 'ТОВ "Демо-прінт"', taxId: "12345678" },
        recipient: { name: 'ТОВ "Демо"', taxId: "87654321" },
        totalAmount: "1.00",
        vatAmount: "0.20",
        baseAmount: "0.80",
        lineItems: [],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });
    prismaState.documentFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 500,
      revision: 1,
      sourceFileName: "previous.pdf",
      isCurrent: true,
      documentNumber: "101",
      documentDate: new Date("2026-04-02T00:00:00.000Z"),
      totalAmount: { toString: () => "1.00" },
      currency: "UAH",
      documentContour: "UA",
      supplier: { name: 'ТОВ "Демо-прінт"' },
      recipient: { name: 'ТОВ "Демо"' },
    });

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "replacement.pdf", { type: "application/pdf" }));

    const result = await uploadInvoice(formData);

    expect(ingestInvoiceDocumentMock).toHaveBeenCalledWith({
      contour: "UA",
      resolvedParties: expect.objectContaining({
        supplier: expect.objectContaining({ id: 101 }),
        recipient: expect.objectContaining({ id: 102 }),
      }),
      documentId: 501,
      rawText: "pdf text",
      parsed: expect.objectContaining({ documentNumber: "101" }),
      parserVersion: "invoice-ua-v1",
    });
    expect(copyDocumentIssueMappingsMock).toHaveBeenCalledWith({
      sourceDocumentId: 500,
      targetDocumentId: 501,
    });
    expect(retireDocumentForNewVersionMock).not.toHaveBeenCalled();
    expect(prismaState.documentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ isCurrent: false }),
    });
    expect(result.results[0].versionSelection).toMatchObject({
      previous: { id: 500, sourceFileName: "previous.pdf" },
      uploaded: { id: 501, sourceFileName: "replacement.pdf" },
    });
  });

  it("rejects an invoice whose parsed business content already exists", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "UA",
      parserVersion: "invoice-ua-v1",
      documentTypeId: 2,
      parsed: {
        documentType: "Рахунок на оплату",
        documentNumber: "101",
        documentDate: "02.04.2026",
        supplier: { name: 'ТОВ "Демо-прінт"', taxId: "12345678" },
        recipient: { name: 'ТОВ "Демо"', taxId: "87654321" },
        totalAmount: "1.00",
        vatAmount: "0.20",
        baseAmount: "0.80",
        lineItems: [
          {
            lineNo: 1,
            description: "Послуга",
            sourceRowCode: null,
            serviceCode: null,
            itemTypeCode: null,
            unitName: null,
            unitCode: null,
            quantity: "1",
            unitPrice: "1.00",
            vatRate: "20%",
            benefitCode: null,
            lineBaseAmount: "0.80",
            lineVatAmount: "0.20",
            exciseAmount: null,
            lineTotalAmount: "1.00",
            countryCode: null,
            countryName: null,
            customsDeclarationNumber: null,
            rawRowText: "Послуга",
          },
        ],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });
    prismaState.documentFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 500,
      revision: 1,
      sourceFileName: "current.pdf",
      isCurrent: true,
    });
    prismaState.documentFindMany.mockResolvedValue([
      {
        totalAmount: { toString: () => "1.00" },
        recipient: { name: 'ТОВ "Демо"', taxId: "87654321" },
        lineItems: [
          {
            description: "Послуга",
            quantity: { toString: () => "1" },
            unitPrice: { toString: () => "1.00" },
            vatRate: "20%",
            lineBaseAmount: { toString: () => "0.80" },
            lineVatAmount: { toString: () => "0.20" },
            lineTotalAmount: { toString: () => "1.00" },
          },
        ],
      },
    ]);

    const formData = new FormData();
    formData.append("pdf", new File(["another PDF"], "duplicate-by-content.pdf"));

    const result = await uploadInvoice(formData);

    expect(result.duplicateCount).toBe(1);
    expect(prismaState.documentFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          extractionStatus: { not: DocumentStatus.FAILED },
        }),
      }),
    );
    expect(prismaState.documentCreate).not.toHaveBeenCalled();
    expect(unlinkMock).toHaveBeenCalledWith("/tmp/doc.pdf");
  });

  it("restores equivalent invoice content when no version is current", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "UA",
      parserVersion: "invoice-ua-v1",
      documentTypeId: 2,
      parsed: {
        documentType: "Рахунок",
        documentNumber: "101",
        documentDate: "02.04.2026",
        supplier: { name: "Постачальник", taxId: "12345678", kpp: null },
        recipient: { name: "Покупець", taxId: "87654321", kpp: null },
        totalAmount: "1.00",
        vatAmount: "0.20",
        baseAmount: "0.80",
        lineItems: [],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });
    prismaState.documentFindFirst
      .mockResolvedValueOnce({ id: 500, isCurrent: false })
      .mockResolvedValueOnce({
        id: 500,
        revision: 1,
        sourceFileName: "historical.pdf",
        isCurrent: false,
      })
      .mockResolvedValueOnce(null);

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "restored.pdf", { type: "application/pdf" }));
    const result = await uploadInvoice(formData);

    expect(result.successCount).toBe(1);
    expect(prismaState.documentFindMany).not.toHaveBeenCalled();
    expect(prismaState.documentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ isCurrent: true, revision: 2, supersedesId: 500 }),
    });
  });

  it("makes a selected invoice version current and rematches affected tax invoices", async () => {
    selectInvoiceDocumentVersionMock.mockResolvedValue({ taxInvoiceDocumentIds: [41, 42] });

    await expect(selectInvoiceVersion({ documentId: 501, locale: "ru" })).resolves.toEqual({
      errorKey: null,
    });

    expect(selectInvoiceDocumentVersionMock).toHaveBeenCalledWith({ documentId: 501 });
    expect(autoMatchTaxInvoiceMock.mock.calls.map(([documentId]) => documentId)).toEqual([41, 42]);
    expect(revalidatePathMock).toHaveBeenCalledWith("/ru/dashboard");
  });

  it("reports a committed version selection as successful when one rematch fails", async () => {
    selectInvoiceDocumentVersionMock.mockResolvedValue({ taxInvoiceDocumentIds: [41, 42] });
    autoMatchTaxInvoiceMock.mockRejectedValueOnce(new Error("database unavailable"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(selectInvoiceVersion({ documentId: 501, locale: "ru" })).resolves.toEqual({
        errorKey: null,
      });
      expect(autoMatchTaxInvoiceMock.mock.calls.map(([documentId]) => documentId)).toEqual([
        41, 42,
      ]);
      expect(consoleError).toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("restores the version chain when the current invoice was deleted", async () => {
    detectAndParseDocumentMock.mockReturnValue({
      contour: "RU",
      parserVersion: "vat-invoice-ru-v1",
      documentTypeId: 1,
      parsed: {
        documentType: "Счет-фактура",
        documentNumber: "101",
        documentDate: "02.04.2026",
        supplier: { name: 'ООО "Демо-принт"', taxId: "7701234567", kpp: "770101001" },
        recipient: { name: 'ООО "Демо"', taxId: "7712345678", kpp: "771201001" },
        totalAmount: "1.00",
        vatAmount: "0.20",
        baseAmount: "0.80",
        lineItems: [],
        rawText: "pdf text",
        reviewRequired: false,
      },
    });
    prismaState.documentFindFirst
      .mockResolvedValueOnce({ id: 500, isCurrent: false })
      .mockResolvedValueOnce({
        id: 500,
        revision: 1,
        sourceFileName: "superseded.pdf",
        isCurrent: false,
      });

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "restored.pdf", { type: "application/pdf" }));

    const result = await uploadInvoice(formData);

    expect(result.successCount).toBe(1);
    expect(result.replacementCount).toBe(1);
    expect(prismaState.documentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ revision: 2, supersedesId: 500 }),
    });
    expect(retireDocumentForNewVersionMock).not.toHaveBeenCalled();
  });

  it("stores unknown contour documents for review", async () => {
    detectAndParseDocumentMock.mockImplementation(() => {
      throw new InvoiceDetectionError(
        "documentContourUnknown",
        "The document does not match any supported invoice contour.",
      );
    });

    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "unknown.pdf", { type: "application/pdf" }));

    const result = await uploadInvoice(formData);

    expect(result.results[0]).toMatchObject({
      fileName: "unknown.pdf",
      errorKey: "documentContourUnknown",
    });
    expect(prismaState.documentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        extractionStatus: DocumentStatus.NEEDS_REVIEW,
        parserVersion: "invoice-detector-v1",
        rawText: "pdf text",
        reviewRequired: true,
        sourceFileName: "unknown.pdf",
      }),
    });
  });

  it("saves unparsed Rust text for review and deduplicates a repeated upload by content hash", async () => {
    const file = new File(["pdf"], "unparsed-rust.pdf", { type: "application/pdf" });
    prepareInvoiceFilesMock.mockResolvedValue([
      { file, extractedText: "Recognized Rust text", ocrEngine: "rust", reviewRequired: true },
    ]);
    detectAndParseDocumentMock.mockImplementation(() => {
      throw new InvoiceDetectionError("documentContourUnknown", "Unknown document");
    });
    let savedHash: string | null = null;
    prismaState.documentFindFirst.mockImplementation(async ({ where }) =>
      savedHash !== null && where.contentHash === savedHash ? { id: 501, isCurrent: true } : null,
    );
    prismaState.documentCreate.mockImplementation(async ({ data }) => {
      savedHash = data.contentHash;
      return { id: 501 };
    });
    const data = new FormData();
    data.append("document", file);

    const first = await uploadInvoice(data);
    const repeated = await uploadInvoice(data);

    expect(first.successCount).toBe(1);
    expect(first.results[0]).toMatchObject({ errorKey: null, reviewRequired: true });
    expect(prismaState.transaction).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ isolationLevel: "Serializable" }),
    );
    expect(prismaState.documentCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        sourceFileName: "unparsed-rust.pdf",
        rawText: "Recognized Rust text",
        contentHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
        extractionStatus: DocumentStatus.NEEDS_REVIEW,
        reviewRequired: true,
      }),
    });
    expect(repeated).toMatchObject({ successCount: 0, duplicateCount: 1 });
    expect(repeated.results[0]?.errorKey).toBe("duplicateDocument");
    expect(unlinkMock).toHaveBeenCalledExactlyOnceWith("/tmp/doc.pdf");
    expect(resolvePartiesMock).not.toHaveBeenCalled();
    expect(ingestInvoiceDocumentMock).not.toHaveBeenCalled();
    expect(ingestVatInvoiceMock).not.toHaveBeenCalled();
  });

  it("retries a serialization conflict before saving an unparsed Rust document", async () => {
    const file = new File(["pdf"], "retry.pdf", { type: "application/pdf" });
    prepareInvoiceFilesMock.mockResolvedValue([
      { file, extractedText: "Recognized text", ocrEngine: "rust", reviewRequired: true },
    ]);
    detectAndParseDocumentMock.mockImplementation(() => {
      throw new InvoiceDetectionError("documentContourUnknown", "Unknown document");
    });
    prismaState.transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Serialization conflict", {
        code: "P2034",
        clientVersion: "test",
      }),
    );
    const data = new FormData();
    data.append("document", file);

    const result = await uploadInvoice(data);

    expect(result).toMatchObject({
      successCount: 1,
      results: [{ errorKey: null, reviewRequired: true }],
    });
    expect(prismaState.transaction).toHaveBeenCalledTimes(2);
    expect(prismaState.documentCreate).toHaveBeenCalledTimes(1);
    expect(unlinkMock).not.toHaveBeenCalled();
  });

  it("imports table rows even if the Rust invoice header cannot be parsed", async () => {
    const file = new File(["test"], "table.pdf", { type: "application/pdf" });
    const extractedText = [
      "Поставщик: неизвестно",
      "\tЖурнал №1\tшт\t12\t\t60,00",
      "2\tЖурнал №2\tшт\t\t5,00\t60,00",
    ].join("\n");
    prepareInvoiceFilesMock.mockResolvedValue([{ file, extractedText, ocrEngine: "rust" }]);
    detectAndParseDocumentMock.mockImplementation(() => {
      throw new InvoiceDetectionError("documentContourUnknown", "Unknown document");
    });
    const data = new FormData();
    data.append("document", file);

    expect(await uploadInvoice(data)).toMatchObject({ successCount: 1, failedCount: 0 });
    const saved = prismaState.documentCreate.mock.calls[0]?.[0].data;
    expect(readOcrDraft(saved.ocrDraft)?.rows).toMatchObject([
      { sourceLineNo: null, values: { quantity: "12", unitPrice: null, lineBaseAmount: "60.00" } },
      { sourceLineNo: 2, values: { quantity: null, unitPrice: "5.00", lineBaseAmount: "60.00" } },
    ]);
  });

  it("saves a scanned draft with all rows when only one counterparty could be identified", async () => {
    const file = new File(["test"], "unknown-recipient.pdf", { type: "application/pdf" });
    prepareInvoiceFilesMock.mockResolvedValue([{ file, extractedText: "raw", ocrEngine: "rust" }]);
    const detected = detectedForPartyReview();
    detectAndParseDocumentMock.mockReturnValue({
      ...detected,
      parsed: {
        ...detected.parsed,
        incompleteLineItems: [
          {
            lineNo: 1,
            description: "first row",
            unitName: null,
            quantity: "10",
            unitPrice: null,
            vatRate: null,
            lineBaseAmount: "10.00",
            lineVatAmount: "2.00",
            lineTotalAmount: "12.00",
            rawRowText: "first row raw",
          },
        ],
      },
    });
    resolvePartiesMock.mockRejectedValue(
      new PartySelectionRequired([], { supplier: { id: 10, name: "Supplier", taxId: "12345678" } }),
    );
    const data = new FormData();
    data.append("document", file);

    expect(await uploadInvoice(data)).toMatchObject({ successCount: 1, failedCount: 0 });
    const saved = prismaState.documentCreate.mock.calls[0]?.[0].data;
    expect(saved).toMatchObject({ documentNumber: "1", extractionStatus: "NEEDS_REVIEW" });
    expect(readOcrDraft(saved.ocrDraft)).toMatchObject({
      suggestedParties: { supplierId: 10 },
      rows: [{ rawRowText: "first row raw", values: { unitPrice: null } }],
    });
    expect(unlinkMock).not.toHaveBeenCalled();
  });

  it("returns a translated error key for an invalid calendar date", async () => {
    detectAndParseDocumentMock.mockImplementation(() => {
      throw new InvalidDocumentDateError();
    });
    const formData = new FormData();
    formData.append("pdf", new File(["pdf"], "invalid-date.pdf", { type: "application/pdf" }));
    const result = await uploadInvoice(formData);
    expect(result.results[0]).toMatchObject({ errorKey: "invalidDocumentDate", detail: null });
    expect(result.failedCount).toBe(1);
    expect(ingestVatInvoiceMock).not.toHaveBeenCalled();
    expect(ingestInvoiceDocumentMock).not.toHaveBeenCalled();
  });

  it("keeps an unsupported XLS upload for troubleshooting and a later retry", async () => {
    const formData = new FormData();
    formData.append("document", new File(["not an XLS workbook"], "failure.xls"));

    const result = await uploadInvoice(formData);

    expect(result.results[0]).toMatchObject({
      fileName: "failure.xls",
      errorKey: "parseFailed",
    });
    expect(prismaState.documentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        documentTypeId: 2,
        extractionStatus: DocumentStatus.FAILED,
        reviewRequired: true,
        sourceFileName: "failure.xls",
      }),
    });
  });

  it("allows operators to delete documents", async () => {
    authMock.mockResolvedValue({ user: { id: 7, role: "OPERATOR" } });
    prismaState.documentFindUnique.mockResolvedValue({
      id: 501,
      documentTypeId: 2,
      sourceFilePath: null,
    });

    await expect(deleteDocument({ documentId: 501, locale: "ru" })).resolves.toEqual({
      errorKey: null,
      success: true,
    });

    expect(deleteDocumentWithCoverageRefreshMock).toHaveBeenCalledWith({
      documentId: 501,
      documentTypeId: 2,
    });
  });

  it("allows administrators to delete documents", async () => {
    authMock.mockResolvedValue({ user: { id: 1, role: "ADMIN" } });
    prismaState.documentFindUnique.mockResolvedValue({
      id: 501,
      documentTypeId: 1,
      sourceFilePath: null,
    });

    await expect(deleteDocument({ documentId: 501, locale: "ru" })).resolves.toEqual({
      errorKey: null,
      success: true,
    });

    expect(deleteDocumentWithCoverageRefreshMock).toHaveBeenCalledWith({
      documentId: 501,
      documentTypeId: 1,
    });
  });

  it("removes files for every deleted invoice version", async () => {
    prismaState.documentFindUnique.mockResolvedValue({ id: 501, documentTypeId: 2 });
    deleteDocumentWithCoverageRefreshMock.mockResolvedValue([
      "/tmp/current.pdf",
      "/tmp/previous.pdf",
    ]);

    await expect(deleteDocument({ documentId: 501, locale: "ru" })).resolves.toEqual({
      errorKey: null,
      success: true,
    });

    expect(unlinkMock).toHaveBeenCalledWith("/tmp/current.pdf");
    expect(unlinkMock).toHaveBeenCalledWith("/tmp/previous.pdf");
  });
});
