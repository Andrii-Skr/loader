import { beforeEach, describe, expect, it, vi } from "vitest";

import { Prisma } from "@/generated/prisma/client";

const authMock = vi.hoisted(() => vi.fn());
const revalidatePathMock = vi.hoisted(() => vi.fn());
const specialDocumentFindManyMock = vi.hoisted(() => vi.fn());
const deleteManyMock = vi.hoisted(() => vi.fn());
const createManyMock = vi.hoisted(() => vi.fn());
const updateMock = vi.hoisted(() => vi.fn());
const updateManyMock = vi.hoisted(() => vi.fn());
const transactionMock = vi.hoisted(() => vi.fn());
const applyPublicationMappingReplacementsMock = vi.hoisted(() => vi.fn());
const preparePublicationMappingReplacementMock = vi.hoisted(() => vi.fn());
const getExternalIssuePairsByIdsMock = vi.hoisted(() => vi.fn());
const documentFindUniqueMock = vi.hoisted(() => vi.fn());
const publicationIssueFindUniqueMock = vi.hoisted(() => vi.fn());
const getEditionReceiptIssuesMock = vi.hoisted(() => vi.fn());
const getExternalEditionsByIdsMock = vi.hoisted(() => vi.fn());
const upsertExpectationMock = vi.hoisted(() => vi.fn());
const deleteExpectationsMock = vi.hoisted(() => vi.fn());
const createMatchMock = vi.hoisted(() => vi.fn());

vi.mock("@/auth", () => ({ auth: authMock }));
vi.mock("next/cache", () => ({ revalidatePath: revalidatePathMock }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    specialDocument: { findMany: specialDocumentFindManyMock },
    $transaction: transactionMock,
  },
}));
vi.mock("@/lib/publication-mappings/external-repository", () => ({
  getEditionReceiptIssues: getEditionReceiptIssuesMock,
  getExternalEditionsByIds: getExternalEditionsByIdsMock,
  getExternalIssuePairsByIds: getExternalIssuePairsByIdsMock,
  searchExternalEditions: vi.fn(),
  searchExternalIssueNumbersByEdition: vi.fn(),
}));
vi.mock("@/lib/publication-mappings/queries", () => ({
  getPublicationIssueOccurrences: vi.fn(),
}));
vi.mock("@/lib/publication-mappings/service", () => ({
  applyPublicationMappingReplacements: applyPublicationMappingReplacementsMock,
  preparePublicationMappingReplacement: preparePublicationMappingReplacementMock,
  searchIssueNumberCandidates: vi.fn(),
  searchPublicationCandidates: vi.fn(),
}));

import {
  saveDocumentLineAllocations,
  savePublicationIssueMappingRegistry,
} from "@/app/actions/publication-issue-mappings";

const mappingTx = {
  document: { findUnique: documentFindUniqueMock },
  publicationIssue: { findUnique: publicationIssueFindUniqueMock },
  expectedPublicationIssue: { upsert: upsertExpectationMock, deleteMany: deleteExpectationsMock },
  specialDocumentExternalMatch: {
    deleteMany: deleteManyMock,
    createMany: createManyMock,
    create: createMatchMock,
  },
  specialDocument: {
    findMany: specialDocumentFindManyMock,
    update: updateMock,
    updateMany: updateManyMock,
  },
};

describe("saving a provisional issue", () => {
  const input = {
    locale: "ru",
    documentId: 10,
    publicationSelections: [],
    issueMatches: [
      {
        publicationIssueId: 4,
        matchedIssue: null,
        expectedIssue: { externalEditionId: 1, templateIssueId: 101 },
      },
    ],
  };
  const receipt = (externalIssueId: number, externalIssueNumber: string) => ({
    externalEditionId: 1,
    externalEditionName: "Edition",
    externalIssueId,
    externalIssueNumber,
  });
  const line = {
    id: 20,
    quantity: new Prisma.Decimal("4"),
    unitPrice: new Prisma.Decimal("5"),
    lineBaseAmount: new Prisma.Decimal("20"),
    lineVatAmount: new Prisma.Decimal("4"),
    lineTotalAmount: new Prisma.Decimal("24"),
    document: { currency: "UAH" },
    _count: { externalMatches: 0 },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ user: { role: "OPERATOR" } });
    transactionMock.mockImplementation(async (callback) => callback(mappingTx));
    documentFindUniqueMock.mockResolvedValue({ ocrDraft: null });
    publicationIssueFindUniqueMock.mockResolvedValue({ issueNumber: { canonicalValue: "11-26" } });
    specialDocumentFindManyMock.mockResolvedValue([line]);
    getExternalIssuePairsByIdsMock.mockResolvedValue([]);
  });

  it("saves the proposed number using the original template without confirming the line", async () => {
    getEditionReceiptIssuesMock.mockResolvedValue([receipt(101, "10-26 (special)")]);
    await expect(savePublicationIssueMappingRegistry(input)).resolves.toEqual({ errorKey: null });
    expect(upsertExpectationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        create: expect.objectContaining({
          specialDocumentId: 20,
          expectedIssueNumber: "11-26 (special)",
          receiptCandidates: [],
        }),
      }),
    );
    expect(createMatchMock).not.toHaveBeenCalled();
  });

  it("replaces an expectation with the manually entered number and year", async () => {
    getExternalEditionsByIdsMock.mockResolvedValue([{ id: 1, name: "Edition" }]);
    getEditionReceiptIssuesMock.mockResolvedValue([receipt(101, "11-26")]);
    specialDocumentFindManyMock.mockResolvedValue([
      { ...line, autoExpectedIssueDismissed: true, expectedIssue: { specialDocumentId: 20 } },
    ]);

    const [issueMatch] = input.issueMatches;
    await expect(
      savePublicationIssueMappingRegistry({
        ...input,
        issueMatches: [
          { ...issueMatch, expectedIssue: { externalEditionId: 1, manualIssueNumber: "02/27" } },
        ],
      }),
    ).resolves.toEqual({ errorKey: null });

    expect(upsertExpectationMock).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({
          canonicalIssueNumber: "02-27",
          expectedIssueNumber: "02/27",
          receiptCandidates: [],
        }),
      }),
    );
    expect(createMatchMock).not.toHaveBeenCalled();
  });

  it("dismisses the expectation for only the selected document issue and preserves actual matches", async () => {
    specialDocumentFindManyMock.mockResolvedValue([
      { ...line, expectedIssue: { specialDocumentId: 20 } },
      { ...line, id: 21, _count: { externalMatches: 1 } },
    ]);
    const [issueMatch] = input.issueMatches;

    await expect(
      savePublicationIssueMappingRegistry({
        ...input,
        issueMatches: [{ ...issueMatch, expectedIssue: null }],
      }),
    ).resolves.toEqual({ errorKey: null });

    expect(specialDocumentFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({ where: { documentId: 10, publicationIssueId: 4 } }),
    );
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: { in: [20] } },
      data: { autoExpectedIssueDismissed: true },
    });
    expect(deleteExpectationsMock).toHaveBeenCalledWith({
      where: { specialDocumentId: { in: [20] } },
    });
    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(upsertExpectationMock).not.toHaveBeenCalled();
  });

  it("ignores a stale automatic suggestion on a dismissed document line", async () => {
    getEditionReceiptIssuesMock.mockResolvedValue([receipt(101, "10-26")]);
    specialDocumentFindManyMock.mockResolvedValue([{ ...line, autoExpectedIssueDismissed: true }]);

    await expect(savePublicationIssueMappingRegistry(input)).resolves.toEqual({ errorKey: null });
    expect(upsertExpectationMock).not.toHaveBeenCalled();
  });

  it("saves the global suggestion for each eligible row without binding confirmed or pending rows again", async () => {
    getEditionReceiptIssuesMock.mockResolvedValue([receipt(101, "10-26 (special)")]);
    specialDocumentFindManyMock.mockResolvedValue([
      line,
      { ...line, id: 21 },
      { ...line, id: 22, _count: { externalMatches: 1 } },
    ]);

    await expect(
      savePublicationIssueMappingRegistry({ ...input, documentId: undefined }),
    ).resolves.toEqual({ errorKey: null });
    expect(specialDocumentFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          publicationIssueId: 4,
          expectedIssue: { is: null },
          document: {
            isCurrent: true,
            reviewRequired: false,
            extractionStatus: "PROCESSED",
            ocrDraft: { equals: Prisma.DbNull },
          },
        },
      }),
    );
    expect(
      upsertExpectationMock.mock.calls.map(([entry]) => entry.where.specialDocumentId),
    ).toEqual([20, 21]);
    expect(createMatchMock).not.toHaveBeenCalled();
  });

  it("treats a stale global suggestion as saved when every eligible row was already handled", async () => {
    getEditionReceiptIssuesMock.mockResolvedValue([receipt(101, "10-26 (special)")]);
    specialDocumentFindManyMock.mockResolvedValue([]);
    await expect(
      savePublicationIssueMappingRegistry({ ...input, documentId: undefined }),
    ).resolves.toEqual({ errorKey: null });
    expect(upsertExpectationMock).not.toHaveBeenCalled();
  });

  it("confirms a matching receipt that arrived while the form was open", async () => {
    getEditionReceiptIssuesMock.mockResolvedValue([
      receipt(102, "11-26 (special)"),
      receipt(101, "10-26 (special)"),
    ]);
    await expect(savePublicationIssueMappingRegistry(input)).resolves.toEqual({ errorKey: null });
    expect(createMatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          externalIssueId: 102,
          quantity: line.quantity,
          lineTotalAmount: line.lineTotalAmount,
        }),
      }),
    );
    expect(deleteExpectationsMock).toHaveBeenCalledWith({ where: { specialDocumentId: 20 } });
  });

  it.each([
    { printed: "1", number: "01", date: "2026-11-30" },
    { printed: "2", number: "02", date: "2026-12-01" },
  ])(
    "saves the inferred year per invoice for issue $printed on $date",
    async ({ printed, number, date }) => {
      const document = {
        ...line.document,
        documentDate: new Date(date),
        documentContour: "UA",
      };
      publicationIssueFindUniqueMock.mockResolvedValue({
        issueNumber: { canonicalValue: `${number}-26` },
      });
      specialDocumentFindManyMock.mockResolvedValue([
        { ...line, documentId: 10, description: `Edition № ${printed}`, document },
        { ...line, id: 21, documentId: 11, description: `Edition № ${printed}-26`, document },
      ]);
      getEditionReceiptIssuesMock.mockResolvedValue([receipt(101, "08/26 (special)")]);

      await expect(
        savePublicationIssueMappingRegistry({ ...input, documentId: undefined }),
      ).resolves.toEqual({ errorKey: null });

      expect(upsertExpectationMock.mock.calls.map(([entry]) => entry.create)).toMatchObject([
        {
          specialDocumentId: 20,
          canonicalIssueNumber: `${number}-27`,
          expectedIssueNumber: `${number}/27 (special)`,
        },
        {
          specialDocumentId: 21,
          canonicalIssueNumber: `${number}-26`,
          expectedIssueNumber: `${number}/26 (special)`,
        },
      ]);
    },
  );

  it("confirms the new year's receipt if it arrives between preview and save", async () => {
    const document = {
      ...line.document,
      documentDate: new Date("2026-12-20"),
      documentContour: "UA",
    };
    publicationIssueFindUniqueMock.mockResolvedValue({ issueNumber: { canonicalValue: "01-26" } });
    specialDocumentFindManyMock.mockResolvedValue([
      { ...line, documentId: 10, description: "Edition № 1", document },
    ]);
    getEditionReceiptIssuesMock.mockResolvedValue([
      receipt(102, "01-27 (special)"),
      receipt(101, "12-26 (special)"),
      receipt(99, "01-26 (special)"),
    ]);

    await expect(savePublicationIssueMappingRegistry(input)).resolves.toEqual({ errorKey: null });
    expect(createMatchMock).toHaveBeenCalledWith({
      data: expect.objectContaining({
        externalIssueId: 102,
        externalIssueNumber: "01-27 (special)",
        quantity: line.quantity,
        lineTotalAmount: line.lineTotalAmount,
      }),
    });
    expect(upsertExpectationMock).not.toHaveBeenCalled();
  });

  it("excludes another document's pending issue from a global standard mapping save", async () => {
    const selectedReceipt = receipt(102, "11-26");
    getExternalIssuePairsByIdsMock.mockResolvedValue([selectedReceipt]);
    specialDocumentFindManyMock.mockResolvedValue([]);

    await expect(
      savePublicationIssueMappingRegistry({
        locale: "ru",
        publicationSelections: [],
        issueMatches: [{ publicationIssueId: 4, matchedIssue: selectedReceipt }],
      }),
    ).resolves.toEqual({ errorKey: null });

    expect(specialDocumentFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ publicationIssueId: 4, expectedIssue: { is: null } }),
      }),
    );
    expect(deleteExpectationsMock).not.toHaveBeenCalled();
  });
});

const createInput = (
  details: Array<{ quantity: string; externalIssueId: number; externalEditionId?: number }> = [],
) => ({
  locale: "ru",
  documentId: 10,
  allocations: [
    {
      specialDocumentId: 20,
      matchDetails: details.map((detail, index) => ({
        externalEditionId: detail.externalEditionId ?? index + 1,
        externalEditionName: `Edition ${detail.externalEditionId ?? index + 1}`,
        externalIssueId: detail.externalIssueId,
        externalIssueNumber: `№${detail.externalIssueId}`,
        quantity: detail.quantity,
        unitPrice: "2.00",
      })),
    },
  ],
});

describe("saveDocumentLineAllocations", () => {
  it("reads current matches inside the serializable transaction before a standard save", async () => {
    const matches = [101, 102].map((externalIssueId, index) => ({
      externalEditionId: 1,
      externalIssueId,
      externalIssueNumber: String(externalIssueId),
      isPrimary: index === 0,
    }));
    // Another user commits a split after the request starts but before this transaction begins.
    transactionMock.mockImplementationOnce(async (callback) => {
      specialDocumentFindManyMock.mockResolvedValue([
        { id: 20, _count: { externalMatches: 2 }, externalMatches: matches },
      ]);
      return callback(mappingTx);
    });
    await expect(
      savePublicationIssueMappingRegistry({
        locale: "ru",
        documentId: 10,
        publicationSelections: [],
        issueMatches: [
          {
            publicationIssueId: 4,
            matchedIssue: {
              externalEditionId: 1,
              externalEditionName: "Edition",
              externalIssueId: 101,
              externalIssueNumber: "101",
            },
          },
        ],
      }),
    ).resolves.toEqual({ errorKey: null });
    expect(transactionMock).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
    });
    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(createManyMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: 20 },
      data: expect.objectContaining({ externalMatchCount: 2, hasMultipleExternalMatches: true }),
    });
  });

  it("re-reads matches after a serialization conflict and preserves the new split", async () => {
    specialDocumentFindManyMock.mockResolvedValue([
      {
        id: 20,
        quantity: new Prisma.Decimal(10),
        unitPrice: new Prisma.Decimal(2),
        lineBaseAmount: new Prisma.Decimal(20),
        lineVatAmount: new Prisma.Decimal(4),
        lineTotalAmount: new Prisma.Decimal(24),
        document: { currency: "UAH" },
        _count: { externalMatches: 0 },
        externalMatches: [],
      },
    ]);
    transactionMock.mockImplementationOnce(async (callback) => {
      await callback(mappingTx);
      specialDocumentFindManyMock.mockResolvedValue([
        {
          id: 20,
          _count: { externalMatches: 2 },
          externalMatches: [101, 102].map((externalIssueId, index) => ({
            externalEditionId: 1,
            externalIssueId,
            externalIssueNumber: String(externalIssueId),
            isPrimary: index === 0,
          })),
        },
      ]);
      throw new Prisma.PrismaClientKnownRequestError("Conflict", {
        code: "P2034",
        clientVersion: "7",
      });
    });
    await expect(
      savePublicationIssueMappingRegistry({
        locale: "ru",
        documentId: 10,
        publicationSelections: [],
        issueMatches: [
          {
            publicationIssueId: 4,
            matchedIssue: {
              externalEditionId: 1,
              externalEditionName: "Edition",
              externalIssueId: 101,
              externalIssueNumber: "101",
            },
          },
        ],
      }),
    ).resolves.toEqual({ errorKey: null });
    expect(transactionMock).toHaveBeenCalledTimes(2);
    expect(specialDocumentFindManyMock).toHaveBeenCalledTimes(2);
    // Only the aborted attempt writes replacements. The successful retry keeps the split.
    expect(createManyMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenLastCalledWith({
      where: { id: 20 },
      data: expect.objectContaining({ externalMatchCount: 2 }),
    });
  });
  it("rejects extra quantity precision before deleting any existing allocations", async () => {
    const input = createInput([
      { quantity: "0.1005", externalIssueId: 101 },
      { quantity: "1149.8995", externalIssueId: 102 },
    ]);
    await expect(saveDocumentLineAllocations(input)).resolves.toEqual({ errorKey: "invalidInput" });
    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(createManyMock).not.toHaveBeenCalled();
  });
  it("saves different issues of one edition with the same rounding as the preview", async () => {
    specialDocumentFindManyMock.mockResolvedValue([
      { id: 20, quantity: new Prisma.Decimal("1"), vatRate: "20", document: { currency: "UAH" } },
    ]);
    const input = createInput([
      { quantity: "0.5", externalIssueId: 101, externalEditionId: 1 },
      { quantity: "0.5", externalIssueId: 102, externalEditionId: 1 },
    ]);
    for (const detail of input.allocations[0].matchDetails) detail.unitPrice = "1.05";
    await expect(saveDocumentLineAllocations(input)).resolves.toEqual({ errorKey: null });
    const saved = createManyMock.mock.calls[0][0].data;
    expect(saved).toHaveLength(2);
    for (const detail of saved) {
      expect(detail.externalEditionId).toBe(1);
      expect(detail.lineBaseAmount.toFixed(2)).toBe("0.53");
      expect(detail.lineVatAmount.toFixed(2)).toBe("0.11");
      expect(detail.lineTotalAmount.toFixed(2)).toBe("0.64");
    }
  });
  beforeEach(() => {
    documentFindUniqueMock.mockReset();
    documentFindUniqueMock.mockResolvedValue({ ocrDraft: null });
    transactionMock.mockReset();
    transactionMock.mockImplementation(async (callback) => callback(mappingTx));
    authMock.mockReset();
    revalidatePathMock.mockReset();
    specialDocumentFindManyMock.mockReset();
    deleteManyMock.mockReset();
    createManyMock.mockReset();
    updateMock.mockReset();
    applyPublicationMappingReplacementsMock.mockReset();
    preparePublicationMappingReplacementMock.mockReset();
    getExternalIssuePairsByIdsMock.mockReset();
    authMock.mockResolvedValue({ user: { role: "OPERATOR" } });
    preparePublicationMappingReplacementMock.mockResolvedValue({
      publicationId: 3,
      externalEditions: [],
    });
    getExternalIssuePairsByIdsMock.mockImplementation(
      async (pairs: Array<{ externalEditionId: number; externalIssueId: number }>) =>
        pairs.map((pair) => ({
          ...pair,
          externalEditionName: `Canonical edition ${pair.externalEditionId}`,
          externalIssueNumber: `Canonical issue ${pair.externalIssueId}`,
        })),
    );
    specialDocumentFindManyMock.mockResolvedValue([
      {
        id: 20,
        quantity: new Prisma.Decimal("1150"),
        vatRate: "20",
        document: { currency: "UAH" },
        _count: { externalMatches: 0 },
      },
    ]);
  });

  it("rejects detailed allocations if an incomplete draft appears before the transaction writes", async () => {
    documentFindUniqueMock.mockResolvedValue({ ocrDraft: { version: 1, rows: [] } });
    const result = await saveDocumentLineAllocations(
      createInput([{ quantity: "1150", externalIssueId: 101 }]),
    );
    expect(result).toEqual({ errorKey: "validationFailed" });
    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(createManyMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("rejects a standard document mapping while its JSON draft is authoritative", async () => {
    documentFindUniqueMock.mockResolvedValue({ ocrDraft: { version: 1, rows: [] } });
    const result = await savePublicationIssueMappingRegistry({
      locale: "ru",
      documentId: 10,
      publicationSelections: [],
      issueMatches: [
        {
          publicationIssueId: 4,
          matchedIssue: {
            externalEditionId: 1,
            externalEditionName: "Edition",
            externalIssueId: 101,
            externalIssueNumber: "101",
          },
        },
      ],
    });
    expect(result).toEqual({ errorKey: "validationFailed" });
    expect(applyPublicationMappingReplacementsMock).not.toHaveBeenCalled();
    expect(createManyMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("saves a complete split and calculates amounts from quantity and price", async () => {
    const result = await saveDocumentLineAllocations(
      createInput([
        { quantity: "100", externalIssueId: 101 },
        { quantity: "200", externalIssueId: 102 },
        { quantity: "850", externalIssueId: 103 },
      ]),
    );

    expect(result).toEqual({ errorKey: null });
    expect(createManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            quantity: expect.objectContaining({ toString: expect.any(Function) }),
            unitPrice: expect.objectContaining({ toString: expect.any(Function) }),
            lineBaseAmount: expect.objectContaining({ toString: expect.any(Function) }),
            lineVatAmount: expect.objectContaining({ toString: expect.any(Function) }),
            lineTotalAmount: expect.objectContaining({ toString: expect.any(Function) }),
            isPrimary: true,
          }),
        ]),
      }),
    );
  });

  it.each([
    ["under-allocation", [{ quantity: "100", externalIssueId: 101 }]],
    ["over-allocation", [{ quantity: "1151", externalIssueId: 101 }]],
    ["zero quantity", [{ quantity: "0", externalIssueId: 101 }]],
    [
      "duplicate target",
      [
        { quantity: "100", externalIssueId: 101, externalEditionId: 1 },
        { quantity: "1050", externalIssueId: 101, externalEditionId: 1 },
      ],
    ],
  ])("rejects %s", async (_label, details) => {
    await expect(saveDocumentLineAllocations(createInput(details))).resolves.toEqual({
      errorKey: "validationFailed",
    });
    expect(createManyMock).not.toHaveBeenCalled();
  });

  it("clears an existing allocation when its details are empty", async () => {
    await expect(saveDocumentLineAllocations(createInput([]))).resolves.toEqual({ errorKey: null });

    expect(deleteManyMock).toHaveBeenCalledWith({ where: { specialDocumentId: 20 } });
    expect(createManyMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          publicationIssueConfirmedAt: null,
          matchedExternalEditionId: null,
          matchedExternalIssueId: null,
          matchedExternalIssueNumber: null,
          externalMatchCount: 0,
          hasMultipleExternalMatches: false,
        }),
      }),
    );
  });

  it("uses the exact two-decimal price for both storage and amount calculations", async () => {
    const input = createInput([{ quantity: "1150", externalIssueId: 101 }]);
    input.allocations[0].matchDetails[0].unitPrice = "2.01";

    await expect(saveDocumentLineAllocations(input)).resolves.toEqual({ errorKey: null });
    const saved = createManyMock.mock.calls[0][0].data[0];
    expect(saved.unitPrice.toFixed(2)).toBe("2.01");
    expect(saved.lineBaseAmount.toFixed(2)).toBe("2311.50");
    expect(saved.lineVatAmount.toFixed(2)).toBe("462.30");
    expect(saved.lineTotalAmount.toFixed(2)).toBe("2773.80");
  });

  it("rejects a price with extra decimal places before deleting existing allocations", async () => {
    const input = createInput([{ quantity: "1150", externalIssueId: 101 }]);
    input.allocations[0].matchDetails[0].unitPrice = "2.015";

    await expect(saveDocumentLineAllocations(input)).resolves.toEqual({ errorKey: "invalidInput" });
    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(createManyMock).not.toHaveBeenCalled();
  });

  it("rejects an edition and issue pair absent from the external directory", async () => {
    getExternalIssuePairsByIdsMock.mockResolvedValue([]);

    await expect(
      saveDocumentLineAllocations(createInput([{ quantity: "1150", externalIssueId: 101 }])),
    ).resolves.toEqual({ errorKey: "validationFailed" });

    expect(createManyMock).not.toHaveBeenCalled();
  });

  it("persists canonical external labels instead of client-provided labels", async () => {
    await expect(
      saveDocumentLineAllocations(createInput([{ quantity: "1150", externalIssueId: 101 }])),
    ).resolves.toEqual({ errorKey: null });

    expect(createManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            externalEditionName: "Canonical edition 1",
            externalIssueNumber: "Canonical issue 101",
          }),
        ]),
      }),
    );
  });

  it("does not write publication mappings when issue-match validation fails", async () => {
    await expect(
      savePublicationIssueMappingRegistry({
        locale: "ru",
        documentId: 10,
        publicationSelections: [{ publicationId: 3, selectionIds: [1] }],
        issueMatches: [
          {
            publicationIssueId: 4,
            matchedIssue: null,
            matchDetails: [
              {
                externalEditionId: 1,
                externalEditionName: "Edition 1",
                externalIssueId: 101,
                externalIssueNumber: "№101",
                quantity: "1",
                unitPrice: "2",
                lineBaseAmount: "2",
                lineVatAmount: "0",
                lineTotalAmount: "2",
                currency: "UAH",
                isPrimary: true,
              },
            ],
          },
        ],
      }),
    ).resolves.toEqual({ errorKey: "validationFailed" });

    expect(applyPublicationMappingReplacementsMock).not.toHaveBeenCalled();
  });

  it("stores match counts separately for every document line", async () => {
    specialDocumentFindManyMock.mockResolvedValue([
      {
        id: 20,
        quantity: new Prisma.Decimal("10"),
        unitPrice: new Prisma.Decimal("2"),
        lineBaseAmount: new Prisma.Decimal("20"),
        lineVatAmount: new Prisma.Decimal("4"),
        lineTotalAmount: new Prisma.Decimal("24"),
        document: { currency: "EUR" },
        _count: { externalMatches: 0 },
      },
      {
        id: 21,
        quantity: new Prisma.Decimal("5"),
        unitPrice: new Prisma.Decimal("2"),
        lineBaseAmount: new Prisma.Decimal("10"),
        lineVatAmount: new Prisma.Decimal("2"),
        lineTotalAmount: new Prisma.Decimal("12"),
        document: { currency: "EUR" },
        _count: { externalMatches: 0 },
      },
    ]);

    await expect(
      savePublicationIssueMappingRegistry({
        locale: "ru",
        documentId: 10,
        publicationSelections: [],
        issueMatches: [
          {
            publicationIssueId: 4,
            matchedIssue: {
              externalEditionId: 1,
              externalEditionName: "Edition 1",
              externalIssueId: 101,
              externalIssueNumber: "№101",
            },
          },
        ],
      }),
    ).resolves.toEqual({ errorKey: null });

    expect(updateMock).toHaveBeenCalledTimes(2);
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 20 },
        data: expect.objectContaining({ externalMatchCount: 1, hasMultipleExternalMatches: false }),
      }),
    );
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 21 },
        data: expect.objectContaining({ externalMatchCount: 1, hasMultipleExternalMatches: false }),
      }),
    );
    expect(createManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([expect.objectContaining({ currency: "EUR" })]),
      }),
    );
  });

  it("writes a selected issue to its own document from the global registry", async () => {
    specialDocumentFindManyMock.mockResolvedValue([
      {
        id: 20,
        quantity: new Prisma.Decimal("10"),
        unitPrice: new Prisma.Decimal("2"),
        lineBaseAmount: new Prisma.Decimal("20"),
        lineVatAmount: new Prisma.Decimal("4"),
        lineTotalAmount: new Prisma.Decimal("24"),
        document: { currency: "UAH" },
        _count: { externalMatches: 0 },
        externalMatches: [],
      },
    ]);

    await expect(
      savePublicationIssueMappingRegistry({
        locale: "ru",
        publicationSelections: [],
        issueMatches: [
          {
            publicationIssueId: 4,
            documentId: 55,
            matchedIssue: {
              externalEditionId: 1,
              externalEditionName: "Edition 1",
              externalIssueId: 101,
              externalIssueNumber: "№101",
            },
          },
        ],
      }),
    ).resolves.toEqual({ errorKey: null });

    expect(specialDocumentFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ documentId: 55 }),
      }),
    );
  });

  it("saves an issue across all current documents in the global registry", async () => {
    specialDocumentFindManyMock.mockResolvedValue([
      {
        id: 20,
        quantity: new Prisma.Decimal("10"),
        unitPrice: new Prisma.Decimal("2"),
        lineBaseAmount: new Prisma.Decimal("20"),
        lineVatAmount: new Prisma.Decimal("4"),
        lineTotalAmount: new Prisma.Decimal("24"),
        document: { currency: "UAH" },
        _count: { externalMatches: 0 },
        externalMatches: [],
      },
      {
        id: 21,
        quantity: new Prisma.Decimal("5"),
        unitPrice: new Prisma.Decimal("2"),
        lineBaseAmount: new Prisma.Decimal("10"),
        lineVatAmount: new Prisma.Decimal("2"),
        lineTotalAmount: new Prisma.Decimal("12"),
        document: { currency: "UAH" },
        _count: { externalMatches: 0 },
        externalMatches: [],
      },
    ]);

    await expect(
      savePublicationIssueMappingRegistry({
        locale: "ru",
        publicationSelections: [],
        issueMatches: [
          {
            publicationIssueId: 4,
            matchedIssue: {
              externalEditionId: 1,
              externalEditionName: "Edition 1",
              externalIssueId: 101,
              externalIssueNumber: "№101",
            },
          },
        ],
      }),
    ).resolves.toEqual({ errorKey: null });

    expect(specialDocumentFindManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          publicationIssueId: 4,
          document: { isCurrent: true, ocrDraft: { equals: Prisma.DbNull } },
          expectedIssue: { is: null },
        },
      }),
    );
    expect(createManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({ specialDocumentId: 20 }),
          expect.objectContaining({ specialDocumentId: 21 }),
        ]),
      }),
    );
    expect(updateMock).toHaveBeenCalledTimes(2);
  });

  it("confirms matching existing allocations during a document registry save", async () => {
    specialDocumentFindManyMock.mockResolvedValue([
      {
        id: 20,
        quantity: new Prisma.Decimal("10"),
        unitPrice: new Prisma.Decimal("2"),
        lineBaseAmount: new Prisma.Decimal("20"),
        lineVatAmount: new Prisma.Decimal("4"),
        lineTotalAmount: new Prisma.Decimal("24"),
        document: { currency: "UAH" },
        _count: { externalMatches: 2 },
        externalMatches: [
          {
            externalEditionId: 1,
            externalIssueId: 101,
            externalIssueNumber: "Canonical issue 101",
            isPrimary: true,
          },
          {
            externalEditionId: 2,
            externalIssueId: 202,
            externalIssueNumber: "№202",
            isPrimary: false,
          },
        ],
      },
      {
        id: 21,
        quantity: new Prisma.Decimal("5"),
        unitPrice: new Prisma.Decimal("2"),
        lineBaseAmount: new Prisma.Decimal("10"),
        lineVatAmount: new Prisma.Decimal("2"),
        lineTotalAmount: new Prisma.Decimal("12"),
        document: { currency: "UAH" },
        _count: { externalMatches: 1 },
        externalMatches: [
          {
            externalEditionId: 1,
            externalIssueId: 101,
            externalIssueNumber: "Canonical issue 101",
            isPrimary: true,
          },
        ],
      },
    ]);

    await expect(
      savePublicationIssueMappingRegistry({
        locale: "ru",
        documentId: 10,
        publicationSelections: [],
        issueMatches: [
          {
            publicationIssueId: 4,
            matchedIssue: {
              externalEditionId: 1,
              externalEditionName: "Edition 1",
              externalIssueId: 101,
              externalIssueNumber: "№101",
            },
          },
        ],
      }),
    ).resolves.toEqual({ errorKey: null });

    expect(deleteManyMock).not.toHaveBeenCalled();
    expect(createManyMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledTimes(2);
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 20 },
        data: expect.objectContaining({
          publicationIssueConfirmedAt: expect.any(Date),
          matchedExternalEditionId: 1,
          matchedExternalIssueId: 101,
          matchedExternalIssueNumber: "Canonical issue 101",
          externalMatchCount: 2,
          hasMultipleExternalMatches: true,
        }),
      }),
    );
    expect(updateMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 21 },
        data: expect.objectContaining({
          publicationIssueConfirmedAt: expect.any(Date),
          matchedExternalEditionId: 1,
          matchedExternalIssueId: 101,
          matchedExternalIssueNumber: "Canonical issue 101",
          externalMatchCount: 1,
          hasMultipleExternalMatches: false,
        }),
      }),
    );
  });
});
