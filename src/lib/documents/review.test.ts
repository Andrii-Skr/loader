import { Prisma } from "@/generated/prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readOcrDraft } from "./ocr-draft";
import type { ValidatedDocumentReview } from "./review-schema";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  invalidate: vi.fn(),
  tx: {
    document: {
      findUnique: vi.fn(),
      findFirst: vi.fn(),
      update: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    supplier: { findUnique: vi.fn() },
    recipient: { findUnique: vi.fn() },
    specialDocument: {
      deleteMany: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      create: vi.fn(),
      findMany: vi.fn(),
    },
    specialDocumentExternalMatch: { deleteMany: vi.fn() },
    expectedPublicationIssue: { deleteMany: vi.fn() },
  },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: mocks.transaction } }));
vi.mock("./tax-coverage", () => ({ invalidateDocumentCoverage: mocks.invalidate }));
vi.mock("@/lib/pdf/publication-issue", () => ({ ensurePublicationIssue: vi.fn() }));
import { saveDocumentReview } from "./review";

const timestamp = "2026-10-30T00:00:00.000Z";
const input = (): ValidatedDocumentReview => ({
  documentId: 1,
  expectedUpdatedAt: timestamp,
  intent: "confirm",
  documentTypeId: 2,
  contour: "RU",
  documentType: "Счёт",
  documentNumber: "123",
  documentDate: "2026-05-01",
  supplierId: 1,
  recipientId: 2,
  baseAmount: "100",
  vatAmount: "20",
  totalAmount: "120",
  lineItems: [
    {
      id: 10,
      description: "Поставка",
      unitName: "шт",
      quantity: "2",
      unitPrice: "50",
      vatRate: "20",
      lineBaseAmount: "100",
      lineVatAmount: "20",
      lineTotalAmount: "120",
    },
  ],
});
const document = () => ({
  id: 1,
  isCurrent: true,
  updatedAt: new Date(timestamp),
  documentContour: "RU",
  documentTypeId: 2,
  documentNumber: "123",
  documentDate: new Date("2026-05-01"),
  supplierId: 1,
  recipientId: 2,
  rawText: "original OCR",
  sourceFilePath: "/original.pdf",
  lineItems: [
    {
      ...input().lineItems[0],
      lineNo: 1,
      publicationIssueId: 5,
      rawRowText: "original row",
      quantity: new Prisma.Decimal(2),
      unitPrice: new Prisma.Decimal(50),
      lineBaseAmount: new Prisma.Decimal(100),
      lineVatAmount: new Prisma.Decimal(20),
      lineTotalAmount: new Prisma.Decimal(120),
    },
  ],
});

describe("save document review", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.transaction.mockImplementation((callback) => callback(mocks.tx));
    mocks.tx.document.findUnique.mockResolvedValue(document());
    mocks.tx.document.findUniqueOrThrow.mockResolvedValue({ updatedAt: new Date(timestamp) });
    mocks.tx.supplier.findUnique.mockResolvedValue({ id: 1 });
    mocks.tx.recipient.findUnique.mockResolvedValue({ id: 2 });
    mocks.tx.specialDocument.findMany.mockResolvedValue([{ id: 10 }]);
    mocks.invalidate.mockResolvedValue([8]);
  });
  it("preserves source and unchanged row mappings on confirmation", async () => {
    expect(await saveDocumentReview(input())).toEqual({
      updatedAt: timestamp,
      taxIds: [],
      lineIds: [10],
    });
    expect(mocks.invalidate).not.toHaveBeenCalled();
    expect(mocks.tx.specialDocumentExternalMatch.deleteMany).not.toHaveBeenCalled();
    const update = mocks.tx.specialDocument.update.mock.calls.at(-1)?.[0].data;
    expect(update.publicationIssueId).toBe(5);
    expect(update).not.toHaveProperty("matchedExternalEditionId");
    expect(update).not.toHaveProperty("rawRowText");
    const header = mocks.tx.document.update.mock.calls[0][0].data;
    expect(header.reviewRequired).toBe(false);
    expect(header.extractionStatus).toBe("PROCESSED");
    expect(header).not.toHaveProperty("rawText");
    expect(header).not.toHaveProperty("sourceFilePath");
  });
  it("preserves mappings and absent gross row totals on an unchanged footer-only UA invoice", async () => {
    const values = input();
    values.contour = "UA";
    values.lineItems[0].lineVatAmount = "0";
    values.lineItems[0].lineTotalAmount = "100";
    const original = document();
    mocks.tx.document.findUnique.mockResolvedValue({
      ...original,
      documentContour: "UA",
      lineItems: [
        { ...original.lineItems[0], lineVatAmount: new Prisma.Decimal(0), lineTotalAmount: null },
      ],
    });
    await saveDocumentReview(values);
    expect(mocks.tx.specialDocumentExternalMatch.deleteMany).not.toHaveBeenCalled();
    expect(mocks.tx.specialDocument.update.mock.calls.at(-1)?.[0].data).toMatchObject({
      lineTotalAmount: null,
    });
    expect(mocks.tx.document.update.mock.calls[0][0].data.vatAmount.toString()).toBe("20");
  });
  it("clears obsolete row matches and tax coverage when quantity changes", async () => {
    const values = input();
    values.lineItems[0].quantity = "3";
    expect((await saveDocumentReview(values)).taxIds).toEqual([8]);
    expect(mocks.invalidate).toHaveBeenCalledWith(mocks.tx, 1);
    expect(mocks.tx.specialDocumentExternalMatch.deleteMany).toHaveBeenCalledWith({
      where: { specialDocumentId: 10 },
    });
    expect(mocks.tx.specialDocument.update.mock.calls.at(-1)?.[0].data).toMatchObject({
      matchedExternalEditionId: null,
      externalMatchCount: 0,
    });
  });
  it("keeps drafts in review and invalidates coverage", async () => {
    await saveDocumentReview({ ...input(), intent: "draft" });
    expect(mocks.tx.document.update.mock.calls[0][0].data).toMatchObject({
      reviewRequired: true,
      extractionStatus: "NEEDS_REVIEW",
    });
    expect(mocks.invalidate).toHaveBeenCalled();
  });
  it("rematches a tax invoice confirmed without edits after a draft", async () => {
    const taxInvoice = { ...document(), documentTypeId: 1, reviewRequired: true };
    mocks.tx.document.findUnique.mockResolvedValue(taxInvoice);
    mocks.invalidate.mockResolvedValue([1]);
    const result = await saveDocumentReview({ ...input(), documentTypeId: 1 });
    expect(result.taxIds).toEqual([1]);
    expect(mocks.invalidate).toHaveBeenCalledWith(mocks.tx, 1);
    expect(mocks.tx.document.update.mock.calls[0][0].data.reviewRequired).toBe(false);
  });
  it("preserves coverage when an already confirmed tax invoice is saved unchanged", async () => {
    mocks.tx.document.findUnique.mockResolvedValue({
      ...document(),
      documentTypeId: 1,
      reviewRequired: false,
    });
    expect((await saveDocumentReview({ ...input(), documentTypeId: 1 })).taxIds).toEqual([]);
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });
  it("deletes removed rows and creates new ones without reusing foreign IDs", async () => {
    const values = input();
    values.lineItems[0].id = null;
    await saveDocumentReview(values);
    expect(mocks.tx.specialDocument.deleteMany).toHaveBeenCalledWith({
      where: { documentId: 1, id: { notIn: [] } },
    });
    expect(mocks.tx.specialDocument.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ documentId: 1, lineNo: 1 }) }),
    );
  });
  it.each([
    ["notFound", null],
    ["historicalVersion", { ...document(), isCurrent: false }],
    ["staleDocument", { ...document(), updatedAt: new Date("2026-10-31") }],
  ])("rejects %s before writing", async (code, value) => {
    mocks.tx.document.findUnique.mockResolvedValue(value);
    await expect(saveDocumentReview(input())).rejects.toMatchObject({ code });
    expect(mocks.tx.document.update).not.toHaveBeenCalled();
  });
  it("rejects rows owned by another document", async () => {
    const values = input();
    values.lineItems[0].id = 999;
    await expect(saveDocumentReview(values)).rejects.toMatchObject({ code: "invalidRows" });
  });
  it("rejects duplicate active identity regardless of type display name", async () => {
    mocks.tx.document.findFirst.mockResolvedValue({ id: 8 });
    await expect(saveDocumentReview(input())).rejects.toMatchObject({ code: "duplicateIdentity" });
    expect(mocks.tx.document.findFirst.mock.calls[0][0].where).not.toHaveProperty("documentType");
  });

  const partial = () => ({
    version: 1 as const,
    rows: [
      {
        rowKey: "source:9",
        id: null,
        sourceLineNo: 9,
        rawRowText: "9 Печать По крупному 6600 шт 1671 110286-00",
        values: {
          ...input().lineItems[0],
          description: "Печать По крупному",
          quantity: "6600",
          unitPrice: null,
        },
      },
    ],
  });
  const partialInput = (): ValidatedDocumentReview => ({
    ...input(),
    intent: "draft",
    lineItems: [
      {
        ...input().lineItems[0],
        id: null,
        draftKey: "source:9",
        description: "Печать По крупному",
        quantity: "6600",
        unitPrice: "",
      },
    ],
  });

  it("persists an unresolved cell as JSON null, preserves its source, and returns aligned nullable IDs", async () => {
    mocks.tx.document.findUnique.mockResolvedValue({
      ...document(),
      lineItems: [],
      ocrDraft: partial(),
    });
    const result = await saveDocumentReview(partialInput());
    const saved = readOcrDraft(mocks.tx.document.update.mock.calls[0][0].data.ocrDraft);
    expect(saved?.rows).toHaveLength(1);
    expect(saved?.rows[0]).toMatchObject({
      rowKey: "source:9",
      sourceLineNo: 9,
      rawRowText: partial().rows[0].rawRowText,
      values: { unitPrice: null, quantity: "6600" },
    });
    expect(result.lineIds).toEqual([null]);
    expect(result).toHaveProperty("draftKeys", ["source:9"]);
    expect(mocks.tx.specialDocument.create).not.toHaveBeenCalled();
    expect(mocks.tx.specialDocument.update).not.toHaveBeenCalled();
    expect(mocks.tx.document.update.mock.calls[0][0].data.extractionStatus).toBe("NEEDS_REVIEW");
    expect(mocks.invalidate).toHaveBeenCalledWith(mocks.tx, 1);
  });

  it("clears stale external allocations without overwriting canonical numeric rows in a partial draft", async () => {
    const values = partialInput();
    values.lineItems[0].id = 10;
    values.lineItems[0].draftKey = undefined;
    await saveDocumentReview(values);
    expect(mocks.tx.specialDocumentExternalMatch.deleteMany).toHaveBeenCalledWith({
      where: { specialDocument: { documentId: 1 } },
    });
    expect(mocks.tx.specialDocument.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ publicationIssueConfirmedAt: null, externalMatchCount: 0 }),
      }),
    );
    expect(mocks.tx.specialDocument.update).not.toHaveBeenCalled();
    expect(mocks.tx.specialDocument.deleteMany).not.toHaveBeenCalled();
  });

  it("keeps a fully corrected draft authoritative until explicit confirmation, then clears metadata", async () => {
    mocks.tx.document.findUnique.mockResolvedValue({
      ...document(),
      lineItems: [],
      ocrDraft: partial(),
    });
    const values = partialInput();
    values.lineItems[0].unitPrice = "16.71";
    values.lineItems[0].lineBaseAmount = "110286";
    values.lineItems[0].lineVatAmount = "0";
    values.lineItems[0].lineTotalAmount = "110286";
    values.baseAmount = "110286";
    values.vatAmount = "0";
    values.totalAmount = "110286";
    await saveDocumentReview(values);
    expect(mocks.tx.specialDocument.create).not.toHaveBeenCalled();
    const savedDraft = mocks.tx.document.update.mock.calls[0][0].data.ocrDraft;
    expect(readOcrDraft(savedDraft)?.rows[0].values.unitPrice).toBe("16.71");
    mocks.tx.document.findUnique.mockResolvedValue({
      ...document(),
      lineItems: [],
      ocrDraft: savedDraft,
    });
    mocks.tx.document.update.mockClear();
    await saveDocumentReview({ ...values, intent: "confirm" });
    expect(mocks.tx.specialDocument.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          rawRowText: partial().rows[0].rawRowText,
          unitPrice: new Prisma.Decimal("16.71"),
        }),
      }),
    );
    expect(mocks.tx.document.update.mock.calls[0][0].data.ocrDraft).toBe(Prisma.DbNull);
    expect(mocks.tx.document.update.mock.calls[0][0].data.extractionStatus).toBe("PROCESSED");
  });

  it("rejects an unresolved confirmation before any persistence even if called below the action", async () => {
    await expect(
      saveDocumentReview({ ...partialInput(), intent: "confirm" }),
    ).rejects.toMatchObject({ code: "invalidRows" });
    expect(mocks.tx.document.update).not.toHaveBeenCalled();
    expect(mocks.tx.specialDocument.create).not.toHaveBeenCalled();
  });
  it("requires a stable key for unmaterialized rows in an active draft instead of discarding source evidence", async () => {
    mocks.tx.document.findUnique.mockResolvedValue({
      ...document(),
      lineItems: [],
      ocrDraft: partial(),
    });
    const values = partialInput();
    values.lineItems[0].draftKey = undefined;
    await expect(saveDocumentReview(values)).rejects.toMatchObject({ code: "invalidRows" });
    expect(mocks.tx.document.update).not.toHaveBeenCalled();
    expect(mocks.tx.specialDocument.create).not.toHaveBeenCalled();
  });
});
