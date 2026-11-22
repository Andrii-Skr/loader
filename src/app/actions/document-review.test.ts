import { Prisma } from "@/generated/prisma/client";
import type { DocumentReviewValues } from "@/lib/documents/review-schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  user: vi.fn(),
  document: vi.fn(),
  save: vi.fn(),
  match: vi.fn(),
  rematch: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: { user: { findUnique: mocks.user }, document: { findUnique: mocks.document } },
}));
vi.mock("@/lib/documents/review", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/documents/review")>()),
  saveDocumentReview: mocks.save,
}));
vi.mock("@/lib/documents/tax-coverage", () => ({
  autoMatchTaxInvoice: mocks.match,
  rematchUncoveredTaxInvoicesForInvoice: mocks.rematch,
}));
import { DocumentReviewError } from "@/lib/documents/review";
import { updateDocumentReview } from "./document-review";

const savedAt = "2026-10-30T10:00:00.000Z";
const values = (): DocumentReviewValues => ({
  documentId: 1,
  expectedUpdatedAt: "2026-10-30T09:00:00.000Z",
  intent: "confirm",
  documentTypeId: 1,
  contour: "RU",
  documentType: "",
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

describe("document review action", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.auth.mockResolvedValue({ user: { id: 1, role: "OPERATOR" } });
    mocks.user.mockResolvedValue({ id: 1, role: "OPERATOR" });
    mocks.save.mockResolvedValue({ updatedAt: savedAt, lineIds: [10], taxIds: [1] });
  });

  afterEach(() => vi.restoreAllMocks());

  it("requires a session before accessing accounts or saving changes", async () => {
    mocks.auth.mockResolvedValue(null);
    expect(await updateDocumentReview({ locale: "ru", values: values() })).toEqual({
      errorKey: "missingSession",
    });
    expect(mocks.user).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("rejects a deleted account even when the session still contains a user", async () => {
    mocks.user.mockResolvedValue(null);
    expect(await updateDocumentReview({ locale: "ru", values: values() })).toEqual({
      errorKey: "missingSession",
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("checks the current account role before trusting the session role", async () => {
    mocks.user.mockResolvedValue({ id: 1, role: "VIEWER" });
    expect(await updateDocumentReview({ locale: "ru", values: values() })).toEqual({
      errorKey: "forbidden",
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("rejects an unsupported locale before accessing accounts or saving changes", async () => {
    expect(await updateDocumentReview({ locale: "fr", values: values() })).toEqual({
      errorKey: "invalidInput",
    });
    expect(mocks.user).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("validates confirmation totals on the server before saving", async () => {
    const result = await updateDocumentReview({
      locale: "ru",
      values: { ...values(), totalAmount: "999" },
    });
    expect(result).toMatchObject({
      errorKey: "invalidInput",
      fieldErrors: { totalAmount: expect.any(String) },
    });
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.match).not.toHaveBeenCalled();
  });

  it("saves inconsistent draft totals without rematching coverage", async () => {
    const result = await updateDocumentReview({
      locale: "ru",
      values: { ...values(), intent: "draft", totalAmount: "999" },
    });
    expect(result).toEqual({ errorKey: null, updatedAt: savedAt, lineIds: [10] });
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ intent: "draft", totalAmount: "999" }),
    );
    expect(mocks.match).not.toHaveBeenCalled();
    expect(mocks.rematch).not.toHaveBeenCalled();
  });

  it("returns nullable row IDs and stable draft keys without coercing an unresolved price", async () => {
    const input = values();
    input.intent = "draft";
    input.lineItems[0].id = null;
    input.lineItems[0].draftKey = "source:9";
    input.lineItems[0].unitPrice = "";
    mocks.save.mockResolvedValue({
      updatedAt: savedAt,
      lineIds: [null],
      draftKeys: ["source:9"],
      taxIds: [1],
    });
    expect(await updateDocumentReview({ locale: "ru", values: input })).toEqual({
      errorKey: null,
      updatedAt: savedAt,
      lineIds: [null],
      draftKeys: ["source:9"],
    });
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({
        lineItems: [expect.objectContaining({ unitPrice: "", draftKey: "source:9" })],
      }),
    );
    expect(mocks.match).not.toHaveBeenCalled();
  });

  it("rejects unresolved confirmation even if client-supplied missing-field metadata claims it is complete", async () => {
    const input = values();
    input.lineItems[0].unitPrice = "";
    Object.assign(input.lineItems[0], { missingFields: [] });
    const result = await updateDocumentReview({ locale: "ru", values: input });
    expect(result).toMatchObject({
      errorKey: "invalidInput",
      fieldErrors: { "lineItems.0.unitPrice": "required" },
    });
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.match).not.toHaveBeenCalled();
  });

  it("returns committed changes and the lock token even when coverage rematching fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.match.mockRejectedValue(new Error("Tax matcher unavailable"));
    mocks.rematch.mockRejectedValue(new Error("Invoice matcher unavailable"));
    const result = await updateDocumentReview({
      locale: "ru",
      values: { ...values(), documentTypeId: 2 },
    });
    expect(result).toEqual({ errorKey: null, updatedAt: savedAt, lineIds: [10] });
    expect(mocks.save).toHaveBeenCalledOnce();
    expect(mocks.match).toHaveBeenCalledWith(1);
    expect(mocks.rematch).toHaveBeenCalledWith(1);
  });

  it("returns stale-document errors without rematching or a fresh token", async () => {
    mocks.save.mockRejectedValue(new DocumentReviewError("staleDocument"));
    expect(await updateDocumentReview({ locale: "ru", values: values() })).toEqual({
      errorKey: "staleDocument",
    });
    expect(mocks.match).not.toHaveBeenCalled();
    expect(mocks.rematch).not.toHaveBeenCalled();
  });

  it.each([
    ["P2034", "staleDocument"],
    ["P2025", "staleDocument"],
    ["P2002", "duplicateIdentity"],
  ])("maps database failure %s to %s", async (code, errorKey) => {
    mocks.save.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("Write rejected", { code, clientVersion: "7" }),
    );
    expect(await updateDocumentReview({ locale: "ru", values: values() })).toEqual({ errorKey });
    expect(mocks.match).not.toHaveBeenCalled();
  });

  it("reports an unexpected save failure without claiming the document was saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.save.mockRejectedValue(new Error("Connection unavailable"));
    expect(await updateDocumentReview({ locale: "ru", values: values() })).toEqual({
      errorKey: "saveFailed",
    });
    expect(mocks.match).not.toHaveBeenCalled();
  });

  it("rematches a confirmed tax invoice returned by the review transaction", async () => {
    const result = await updateDocumentReview({ locale: "ru", values: values() });
    expect(result.errorKey).toBeNull();
    expect(mocks.match).toHaveBeenCalledWith(1);
    expect(mocks.rematch).not.toHaveBeenCalled();
  });

  it.each(["draft", "confirm"] as const)(
    "returns its own transaction token when another operator saves during %s processing",
    async (intent) => {
      mocks.document.mockResolvedValue({ updatedAt: new Date("2026-10-30T10:01:00.000Z") });
      const result = await updateDocumentReview({ locale: "ru", values: { ...values(), intent } });
      expect(result.updatedAt).toBe(savedAt);
      expect(result.lineIds).toEqual([10]);
      expect(mocks.document).not.toHaveBeenCalled();
      if (intent === "draft") expect(mocks.match).not.toHaveBeenCalled();
    },
  );
});
