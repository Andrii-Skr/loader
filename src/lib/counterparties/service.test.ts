import { Prisma } from "@/generated/prisma/client";
import type { ParsedVatInvoice } from "@/lib/pdf/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  db: {
    supplier: { findMany: vi.fn(), findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    recipient: { findMany: vi.fn(), findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    supplierAlias: { findUnique: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    recipientAlias: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      findMany: vi.fn(),
      delete: vi.fn(),
    },
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { $transaction: vi.fn(async (fn: (db: typeof state.db) => unknown) => fn(state.db)) },
}));
import { PartyResolutionError, PartySelectionRequired, resolveCounterparties } from "./service";
const supplier = { id: 1, name: "Тестова друкарня", taxId: "333333333333", kpp: null };
const recipient = { id: 5, name: "Демо", taxId: "222222222222", kpp: null };
const invoice = (
  supplierName = supplier.name,
  recipientName = recipient.name,
): ParsedVatInvoice => ({
  documentType: "Рахунок",
  documentNumber: "1",
  documentDate: "01.01.2026",
  supplier: { name: supplierName, taxId: supplier.taxId, kpp: null },
  recipient: { name: recipientName, taxId: null, kpp: null },
  totalAmount: "0",
  vatAmount: "0",
  baseAmount: "0",
  lineItems: [],
  rawText: "",
  reviewRequired: false,
});
beforeEach(() => {
  vi.resetAllMocks();
  state.db.supplier.findMany.mockResolvedValue([supplier]);
  state.db.recipient.findMany.mockResolvedValue([recipient]);
  state.db.recipientAlias.findMany.mockResolvedValue([]);
  state.db.recipient.update.mockImplementation(async ({ data, where }) => ({
    ...recipient,
    ...data,
    id: where.id,
  }));
  state.db.supplier.update.mockImplementation(async ({ data, where }) => ({
    ...supplier,
    ...data,
    id: where.id,
  }));
  state.db.supplierAlias.upsert.mockImplementation(async ({ create }) => create);
  state.db.recipientAlias.upsert.mockImplementation(async ({ create }) => create);
  state.db.supplierAlias.findUnique.mockResolvedValue(null);
  state.db.recipientAlias.findUnique.mockResolvedValue(null);
  state.db.supplier.findUnique.mockResolvedValue(supplier);
  state.db.recipient.findUnique.mockResolvedValue(recipient);
  state.db.supplier.upsert.mockImplementation(async ({ create }) => ({ id: 10, ...create }));
  state.db.recipient.upsert.mockImplementation(async ({ create }) => ({ id: 20, ...create }));
});
describe("counterparty resolution", () => {
  it("reuses canonical cards without modifying their names", async () => {
    expect(await resolveCounterparties(invoice('ПП "Тестова друкарня"', '"Демо"'), "UA")).toEqual({
      supplier,
      recipient,
    });
    expect(state.db.supplier.upsert).not.toHaveBeenCalled();
    expect(state.db.recipient.upsert).not.toHaveBeenCalled();
  });
  it("asks for unknown names and creates no cards or aliases", async () => {
    await expect(
      resolveCounterparties(invoice(supplier.name, "Демоа"), "UA"),
    ).rejects.toBeInstanceOf(PartySelectionRequired);
    expect(state.db.recipient.upsert).not.toHaveBeenCalled();
    expect(state.db.recipientAlias.upsert).not.toHaveBeenCalled();
  });
  it("remembers a confirmed name for the particular supplier", async () => {
    const result = await resolveCounterparties(invoice(supplier.name, "Демоа"), "UA", {
      recipient: { mode: "existing", id: 5 },
    });
    expect(result.recipient).toEqual(recipient);
    expect(state.db.recipientAlias.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: {
          contour: "UA",
          normalizedName: "демоа",
          rawName: "Демоа",
          sourceSupplierTaxId: supplier.taxId,
          recipientId: 5,
        },
      }),
    );
    expect(state.db.recipient.upsert).not.toHaveBeenCalled();
  });
  it("prefers a supplier-specific alias over the global alias", async () => {
    state.db.recipientAlias.findUnique.mockImplementation(async ({ where }) =>
      where.contour_normalizedName_sourceSupplierTaxId.sourceSupplierTaxId === supplier.taxId
        ? { recipient }
        : { recipient: { id: 8, name: "Other", taxId: "8" } },
    );
    expect((await resolveCounterparties(invoice(supplier.name, "Alias"), "UA")).recipient.id).toBe(
      5,
    );
  });
  it("does not reuse an alias from another supplier", async () => {
    state.db.recipientAlias.findUnique.mockImplementation(async ({ where }) =>
      where.contour_normalizedName_sourceSupplierTaxId.sourceSupplierTaxId === "another"
        ? { recipient }
        : null,
    );
    await expect(
      resolveCounterparties(invoice(supplier.name, "Alias"), "UA"),
    ).rejects.toBeInstanceOf(PartySelectionRequired);
  });
  it("creates a card only after explicit confirmation", async () => {
    const result = await resolveCounterparties(invoice(supplier.name, "New company"), "UA", {
      recipient: { mode: "create", name: "Our new company" },
    });
    expect(result.recipient.name).toBe("Our new company");
    expect(result.recipient.taxId).toMatch(/^name:/u);
    expect(state.db.recipient.upsert).toHaveBeenCalledOnce();
    expect(state.db.recipientAlias.upsert).toHaveBeenCalledOnce();
  });
  it("never overwrites an alias belonging to another card", async () => {
    state.db.recipientAlias.findUnique.mockResolvedValue({
      recipientId: 9,
      recipient: { id: 9, name: "Other", taxId: "other" },
    });
    const parsed = invoice(supplier.name, "Alias");
    parsed.recipient.taxId = "222222222222";
    // Direct alias management rejects collisions as well as the import path.
    const { rememberPartyAlias } = await import("./service");
    await expect(
      rememberPartyAlias(state.db as never, {
        role: "recipient",
        id: 5,
        contour: "UA",
        name: "Alias",
        sourceSupplierTaxId: supplier.taxId,
      }),
    ).rejects.toBeInstanceOf(PartyResolutionError);
    expect(state.db.recipientAlias.upsert).not.toHaveBeenCalled();
  });
  it("rejects an existing-card choice with conflicting tax details", async () => {
    const parsed = invoice(supplier.name, "Unknown");
    parsed.recipient.taxId = "000000000000";
    await expect(
      resolveCounterparties(parsed, "UA", { recipient: { mode: "existing", id: 5 } }),
    ).rejects.toThrow("taxConflict");
    expect(state.db.recipientAlias.upsert).not.toHaveBeenCalled();
  });
  it("checks both roles before applying either choice", async () => {
    const parsed = invoice("New supplier", "New recipient");
    parsed.supplier.taxId = null;
    await expect(
      resolveCounterparties(parsed, "UA", { supplier: { mode: "create", name: "New supplier" } }),
    ).rejects.toBeInstanceOf(PartySelectionRequired);
    expect(state.db.supplier.upsert).not.toHaveBeenCalled();
  });
  it("requires confirmation before attaching a newly observed tax ID to a name-only card", async () => {
    const synthetic = { ...recipient, taxId: "name:legacy" };
    state.db.recipient.findMany.mockResolvedValue([synthetic]);
    state.db.recipient.findUnique.mockResolvedValue(synthetic);
    state.db.recipientAlias.findUnique.mockResolvedValue({
      recipientId: synthetic.id,
      recipient: synthetic,
    });
    const parsed = invoice(supplier.name, "Alias");
    parsed.recipient.taxId = recipient.taxId;
    await expect(resolveCounterparties(parsed, "UA")).rejects.toBeInstanceOf(
      PartySelectionRequired,
    );
    const result = await resolveCounterparties(parsed, "UA", {
      recipient: { mode: "existing", id: 5 },
    });
    expect(result.recipient.taxId).toBe(recipient.taxId);
    expect(state.db.recipient.update).toHaveBeenCalledWith({
      where: { id: 5, taxId: "name:legacy", kpp: null },
      data: { taxId: recipient.taxId, kpp: null },
    });
  });
  it("rejects creating another name-only card under an existing canonical name", async () => {
    await expect(
      resolveCounterparties(invoice(supplier.name, "Typo"), "UA", {
        recipient: { mode: "create", name: "Демо" },
      }),
    ).rejects.toThrow("duplicateName");
    expect(state.db.recipient.upsert).not.toHaveBeenCalled();
  });
  it("detects a conflicting alias created concurrently during confirmation", async () => {
    state.db.recipientAlias.upsert.mockResolvedValue({ recipientId: 9 });
    await expect(
      resolveCounterparties(invoice(supplier.name, "Typo"), "UA", {
        recipient: { mode: "existing", id: 5 },
      }),
    ).rejects.toThrow("aliasConflict");
  });
});

it("can confirm a scanned seller with a tax ID but no printed name without creating an empty alias", async () => {
  const parsed = invoice("", recipient.name);
  parsed.supplier.taxId = null;
  const result = await resolveCounterparties(parsed, "UA", {
    supplier: { mode: "existing", id: 1 },
  });
  expect(result.supplier).toEqual(supplier);
  expect(state.db.supplierAlias.upsert).not.toHaveBeenCalled();
});

describe("corrupted Russian tax identifiers", () => {
  const validSupplier = { ...supplier, taxId: "2630034789" };
  const scannedInvoice = () => {
    const parsed = invoice("OCR supplier", recipient.name);
    parsed.supplier.taxId = "2630034788";
    parsed.reviewRequired = true;
    return parsed;
  };

  beforeEach(() => {
    state.db.supplier.findMany.mockResolvedValue([validSupplier]);
    state.db.supplier.findUnique.mockResolvedValue(validSupplier);
  });

  it("offers the correct existing card instead of filtering it as a tax conflict", async () => {
    const error = await resolveCounterparties(scannedInvoice(), "RU").catch((failure) => failure);
    expect(error).toBeInstanceOf(PartySelectionRequired);
    expect(error.questions).toEqual([
      expect.objectContaining({
        role: "supplier",
        sourceTaxId: null,
        options: [validSupplier],
      }),
    ]);
    expect(state.db.supplier.upsert).not.toHaveBeenCalled();
    expect(state.db.supplier.update).not.toHaveBeenCalled();
  });

  it("accepts an explicit correct card without changing its tax identity", async () => {
    const result = await resolveCounterparties(scannedInvoice(), "RU", {
      supplier: { mode: "existing", id: validSupplier.id },
    });
    expect(result.supplier).toEqual(validSupplier);
    expect(state.db.supplier.update).not.toHaveBeenCalled();
    expect(state.db.supplier.upsert).not.toHaveBeenCalled();
    expect(state.db.supplierAlias.upsert).toHaveBeenCalledOnce();
  });

  it("creates a name-only card after confirmation instead of persisting the OCR-corrupted INN", async () => {
    const result = await resolveCounterparties(scannedInvoice(), "RU", {
      supplier: { mode: "create", name: "New canonical supplier" },
    });
    expect(result.supplier.taxId).toMatch(/^name:[0-9a-f]{24}$/u);
    expect(state.db.supplier.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { taxId: result.supplier.taxId },
        create: expect.objectContaining({ taxId: result.supplier.taxId }),
      }),
    );
  });

  it("never upgrades a selected name-only recipient with a corrupted INN", async () => {
    const parsed = scannedInvoice();
    parsed.supplier = { name: validSupplier.name, taxId: validSupplier.taxId, kpp: null };
    parsed.recipient = { name: "OCR recipient", taxId: "2630034788", kpp: null };
    const synthetic = { ...recipient, taxId: "name:recipient" };
    state.db.recipient.findMany.mockResolvedValue([synthetic]);
    state.db.recipient.findUnique.mockResolvedValue(synthetic);
    const result = await resolveCounterparties(parsed, "RU", {
      recipient: { mode: "existing", id: synthetic.id },
    });
    expect(result.recipient.taxId).toBe("name:recipient");
    expect(state.db.recipient.update).not.toHaveBeenCalled();
  });

  it("continues rejecting a conflicting valid Russian identity", async () => {
    const parsed = scannedInvoice();
    parsed.supplier.taxId = "7707083893";
    await expect(
      resolveCounterparties(parsed, "RU", {
        supplier: { mode: "existing", id: validSupplier.id },
      }),
    ).rejects.toThrow("taxConflict");
    expect(state.db.supplierAlias.upsert).not.toHaveBeenCalled();
  });
});

describe("legacy Russian cards without a branch", () => {
  const inn = "1111111117";
  const kpp = "111101001";
  const branch = `${inn}/${kpp}`;
  const legacy = { ...supplier, taxId: inn, kpp: null };
  const printed = (printedKpp: string | null = kpp) => {
    const parsed = invoice("Название из OCR", recipient.name);
    parsed.supplier = { name: parsed.supplier.name, taxId: inn, kpp: printedKpp };
    return parsed;
  };

  beforeEach(() => {
    state.db.supplier.findMany.mockResolvedValue([legacy]);
    state.db.supplier.findUnique.mockResolvedValue(legacy);
  });

  it("offers the same-INN card for confirmation and excludes conflicting identities", async () => {
    const synthetic = { ...legacy, id: 4, taxId: "name:legacy", name: "Название из OCR" };
    state.db.supplier.findMany.mockResolvedValue([
      synthetic,
      legacy,
      { ...legacy, id: 2, taxId: `${inn}/111102001` },
      { ...legacy, id: 3, taxId: "2222222223" },
    ]);
    const error = await resolveCounterparties(printed(), "RU").catch((failure) => failure);
    expect(error).toBeInstanceOf(PartySelectionRequired);
    expect(error.questions).toEqual([
      expect.objectContaining({
        role: "supplier",
        sourceTaxId: branch,
        options: [legacy, synthetic],
      }),
    ]);
    expect(state.db.supplier.update).not.toHaveBeenCalled();
  });

  it("upgrades the explicitly selected card in place and moves its recipient alias scopes", async () => {
    state.db.recipientAlias.findMany.mockResolvedValue([
      { id: 15, contour: "RU", rawName: "Отделение демо", recipientId: recipient.id },
    ]);
    const result = await resolveCounterparties(printed(), "RU", {
      supplier: { mode: "existing", id: legacy.id },
    });
    expect(result.supplier).toEqual({ ...legacy, taxId: branch, kpp });
    expect(state.db.supplier.update).toHaveBeenCalledWith({
      where: { id: legacy.id, taxId: inn, kpp: null },
      data: { taxId: branch, kpp },
    });
    expect(state.db.supplier.upsert).not.toHaveBeenCalled();
    expect(state.db.recipientAlias.findMany).toHaveBeenCalledWith({
      where: { sourceSupplierTaxId: inn },
    });
    expect(state.db.recipientAlias.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({ sourceSupplierTaxId: branch, recipientId: recipient.id }),
      }),
    );
    expect(state.db.recipientAlias.delete).toHaveBeenCalledWith({ where: { id: 15 } });
  });

  it("allows a bare printed INN to select a stored branch without altering it", async () => {
    const stored = { ...legacy, taxId: branch, kpp };
    const other = { ...legacy, id: 2, taxId: `${inn}/111102001`, kpp: "111102001" };
    state.db.supplier.findMany.mockResolvedValue([stored, other]);
    state.db.supplier.findUnique.mockResolvedValue(other);
    const error = await resolveCounterparties(printed(null), "RU").catch((failure) => failure);
    expect(error).toBeInstanceOf(PartySelectionRequired);
    expect(error.questions[0].options).toEqual([stored, other]);
    expect(
      (
        await resolveCounterparties(printed(null), "RU", {
          supplier: { mode: "existing", id: other.id },
        })
      ).supplier,
    ).toEqual(other);
    expect(state.db.supplier.update).not.toHaveBeenCalled();
  });

  it("promotes a confirmed bare key with the same separately stored KPP", async () => {
    const stored = { ...legacy, kpp };
    state.db.supplier.findMany.mockResolvedValue([stored]);
    state.db.supplier.findUnique.mockResolvedValue(stored);
    const result = await resolveCounterparties(printed(), "RU", {
      supplier: { mode: "existing", id: stored.id },
    });
    expect(result.supplier).toEqual({ ...stored, taxId: branch });
    expect(state.db.supplier.update).toHaveBeenCalledWith({
      where: { id: stored.id, taxId: inn, kpp },
      data: { taxId: branch, kpp },
    });
  });

  it.each([
    { taxId: "2222222223", kpp: null },
    { taxId: `${inn}/111102001`, kpp: null },
    { taxId: inn, kpp: "111102001" },
  ])(
    "rejects conflicting explicit selection even if the card changed after listing",
    async (identity) => {
      state.db.supplier.findUnique.mockResolvedValue({ ...legacy, ...identity });
      await expect(
        resolveCounterparties(printed(), "RU", {
          supplier: { mode: "existing", id: legacy.id },
        }),
      ).rejects.toThrow("taxConflict");
      expect(state.db.supplier.update).not.toHaveBeenCalled();
      expect(state.db.supplierAlias.upsert).not.toHaveBeenCalled();
    },
  );

  it("rejects a branch upgrade if the prior identity changed before the write", async () => {
    state.db.supplier.update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("No row matching prior identity", {
        code: "P2025",
        clientVersion: "test",
      }),
    );
    await expect(
      resolveCounterparties(printed(), "RU", {
        supplier: { mode: "existing", id: legacy.id },
      }),
    ).rejects.toThrow("taxConflict");
    expect(state.db.recipientAlias.findMany).not.toHaveBeenCalled();
    expect(state.db.supplierAlias.upsert).not.toHaveBeenCalled();
  });
});
