import type { ParsedVatInvoice } from "@/lib/pdf/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  supplier: vi.fn(),
  recipient: vi.fn(),
  documents: vi.fn(),
  transaction: vi.fn(),
  parse: vi.fn(),
  merge: vi.fn(),
  remember: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    supplier: { findMany: mocks.supplier },
    recipient: { findMany: mocks.recipient },
    document: { findMany: mocks.documents },
    $transaction: mocks.transaction,
  },
}));
vi.mock("@/lib/pdf/parser", () => ({ detectAndParseDocument: mocks.parse }));
vi.mock("./manage", () => ({ mergeCanonicalParties: mocks.merge }));
vi.mock("./service", () => ({
  rememberPartyAlias: mocks.remember,
  PartyResolutionError: class PartyResolutionError extends Error {},
}));

import { backfillCounterpartyAliases } from "./backfill";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.supplier.mockResolvedValue([]);
  mocks.recipient.mockResolvedValue([]);
  mocks.transaction.mockImplementation(async (callback) => callback({}));
  mocks.documents.mockResolvedValue([
    {
      documentContour: "RU",
      rawText: "Legacy OCR text",
      supplier: { id: 1, taxId: "2630034789" },
      recipient: null,
    },
  ]);
  mocks.parse.mockReturnValue({
    parsed: {
      supplier: { name: "OCR supplier", taxId: "2630034788", kpp: null },
      recipient: { name: "Recipient", taxId: null, kpp: null },
    } as ParsedVatInvoice,
  });
});

describe("counterparty alias backfill", () => {
  it.each([false, true])(
    "skips checksum-invalid source identities during apply=%s",
    async (apply) => {
      expect(await backfillCounterpartyAliases(apply)).toEqual({
        merged: [],
        skipped: ["supplier:1:invalidTaxId"],
        aliases: 0,
      });
      expect(mocks.transaction).not.toHaveBeenCalled();
      expect(mocks.remember).not.toHaveBeenCalled();
    },
  );

  it("still backfills a valid confirmed Russian identity", async () => {
    mocks.parse.mockReturnValue({
      parsed: {
        supplier: { name: "Source supplier", taxId: "2630034789", kpp: null },
        recipient: { name: "Recipient", taxId: null, kpp: null },
      } as ParsedVatInvoice,
    });
    const report = await backfillCounterpartyAliases(true);
    expect(report.aliases).toBe(1);
    expect(report.skipped).toEqual([]);
    expect(mocks.remember).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ role: "supplier", id: 1 }),
    );
  });
});
