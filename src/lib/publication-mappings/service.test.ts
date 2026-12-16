import { beforeEach, describe, expect, it, vi } from "vitest";

const prismaMocks = vi.hoisted(() => {
  const publicationIssueFindUnique = vi.fn();
  const publicationFindMany = vi.fn();
  const publicationDeleteMany = vi.fn();
  const publicationCreateMany = vi.fn();
  const externalEditionSourceUpsert = vi.fn();
  const tx = {
    externalEditionSource: {
      upsert: externalEditionSourceUpsert,
    },
    publicationMapping: {
      deleteMany: publicationDeleteMany,
      createMany: publicationCreateMany,
    },
  };

  return {
    externalEditionSourceUpsert,
    publicationIssueFindUnique,
    publicationMappingFindMany: publicationFindMany,
    specialDocumentFindMany: vi.fn(),
    transaction: vi.fn(async (callback: (txArg: typeof tx) => Promise<unknown>) => callback(tx)),
    tx,
  };
});

const externalRepositoryMocks = vi.hoisted(() => ({
  getEditionReceiptIssues: vi.fn(),
  getExternalEditionsByIds: vi.fn(),
  searchExternalEditions: vi.fn(),
  searchExternalIssueNumbersByEdition: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    externalEditionSource: {
      upsert: prismaMocks.externalEditionSourceUpsert,
    },
    publicationIssue: {
      findUnique: prismaMocks.publicationIssueFindUnique,
    },
    publicationMapping: {
      findMany: prismaMocks.publicationMappingFindMany,
      deleteMany: vi.fn(),
    },
    specialDocument: { findMany: prismaMocks.specialDocumentFindMany },
    $transaction: prismaMocks.transaction,
  },
}));

vi.mock("@/lib/publication-mappings/external-repository", () => externalRepositoryMocks);

vi.mock("@/lib/publication-mappings/config", () => ({
  getExternalEditionSchema: () => "idz_ukr",
  getExternalEditionSourceCode: () => "idz-ukr",
  getExternalEditionSourceName: () => "IDZ-UKR",
}));

import {
  getInitialIssueNumberOptions,
  replacePublicationMappings,
  searchIssueNumberCandidates,
  searchPublicationCandidates,
} from "@/lib/publication-mappings/service";

describe("initial issue options at the year boundary", () => {
  const receipt = (externalIssueId: number, externalIssueNumber: string) => ({
    externalEditionId: 5,
    externalEditionName: "Edition",
    externalIssueId,
    externalIssueNumber,
  });
  const input = { publicationIssueId: 12, externalEditionId: 5, documentId: 20 };

  beforeEach(() => {
    vi.clearAllMocks();
    prismaMocks.publicationIssueFindUnique.mockResolvedValue({
      issueNumber: { canonicalValue: "01-26" },
    });
    prismaMocks.specialDocumentFindMany.mockResolvedValue([
      {
        description: "Edition № 1",
        document: { documentDate: new Date("2026-12-20"), documentContour: "UA" },
      },
    ]);
    externalRepositoryMocks.getEditionReceiptIssues.mockResolvedValue([
      receipt(10, "12-26 (special)"),
      receipt(9, "01-26"),
    ]);
  });

  it("looks up the new year even when last year's first issue is in the catalogue and receipts", async () => {
    externalRepositoryMocks.searchExternalIssueNumbersByEdition.mockResolvedValue([
      { id: 9, number: "01-26" },
    ]);

    const result = await getInitialIssueNumberOptions(input);
    expect(externalRepositoryMocks.searchExternalIssueNumbersByEdition).toHaveBeenCalledWith({
      externalEditionId: 5,
      query: "01-27",
    });
    expect(result.candidates[0]?.isExactMatch).toBe(false);
    expect(result.suggestion).toEqual({
      kind: "expected",
      preview: { templateIssueId: 10, expectedIssueNumber: "01-27 (special)" },
    });
  });

  it("uses the received first issue when the new year's shipment is already in history", async () => {
    externalRepositoryMocks.getEditionReceiptIssues.mockResolvedValue([
      receipt(11, "01-27"),
      receipt(10, "12-26"),
      receipt(9, "01-26"),
    ]);
    externalRepositoryMocks.searchExternalIssueNumbersByEdition.mockResolvedValue([
      { id: 9, number: "01-26" },
      { id: 11, number: "01-27" },
    ]);

    const result = await getInitialIssueNumberOptions(input);
    expect(result.candidates[0]).toMatchObject({ externalIssueId: 11, isExactMatch: true });
    expect(result.suggestion).toBeUndefined();
  });

  it("does not regenerate a dismissed provisional number when reopening the document", async () => {
    prismaMocks.specialDocumentFindMany.mockResolvedValue([
      {
        autoExpectedIssueDismissed: true,
        description: "Edition № 1",
        document: { documentDate: new Date("2026-12-20"), documentContour: "UA" },
      },
    ]);
    externalRepositoryMocks.searchExternalIssueNumbersByEdition.mockResolvedValue([
      { id: 9, number: "01-26" },
    ]);

    const result = await getInitialIssueNumberOptions(input);
    expect(result.candidates[0]?.isExactMatch).toBe(false);
    expect(result.suggestion).toBeUndefined();
  });

  it.each([
    { printed: "1", number: "01", date: "2026-11-30" },
    { printed: "2", number: "02", date: "2026-12-01" },
  ])(
    "suggests the next year after 08/26 for issue $printed on $date",
    async ({ printed, number, date }) => {
      prismaMocks.publicationIssueFindUnique.mockResolvedValue({
        issueNumber: { canonicalValue: `${number}-26` },
      });
      prismaMocks.specialDocumentFindMany.mockResolvedValue([
        {
          description: `Edition № ${printed}`,
          document: { documentDate: new Date(date), documentContour: "RU" },
        },
      ]);
      externalRepositoryMocks.getEditionReceiptIssues.mockResolvedValue([
        receipt(10, "08/26"),
        receipt(9, `${number}/26`),
      ]);
      externalRepositoryMocks.searchExternalIssueNumbersByEdition.mockResolvedValue([
        { id: 9, number: `${number}/26` },
      ]);

      const result = await getInitialIssueNumberOptions(input);

      expect(externalRepositoryMocks.searchExternalIssueNumbersByEdition).toHaveBeenCalledWith({
        externalEditionId: 5,
        query: `${number}-27`,
      });
      expect(result.candidates[0]?.isExactMatch).toBe(false);
      expect(result.suggestion).toEqual({
        kind: "expected",
        preview: { templateIssueId: 10, expectedIssueNumber: `${number}/27` },
      });
    },
  );
});

describe("searchPublicationCandidates", () => {
  beforeEach(() => {
    prismaMocks.publicationIssueFindUnique.mockReset();
    externalRepositoryMocks.searchExternalEditions.mockReset();
  });

  it("prioritizes the exact normalized edition over broader partial matches", async () => {
    prismaMocks.publicationIssueFindUnique.mockResolvedValue({
      id: 12,
      publication: {
        id: 3,
        displayName: "Кейворди. Спецвипуск (р)",
      },
      issueNumber: {
        id: 4,
        canonicalValue: "04-26",
      },
    });
    externalRepositoryMocks.searchExternalEditions.mockResolvedValue([
      { id: 4729, name: "Кейворди" },
      { id: 4819, name: "Кейворди. Спецвипуск (R)" },
    ]);

    const candidates = await searchPublicationCandidates({
      publicationIssueId: 12,
    });

    expect(candidates[0]).toMatchObject({
      externalEditionId: 4819,
      externalEditionName: "Кейворди. Спецвипуск (R)",
      isExactMatch: true,
    });
    expect(candidates[1]).toMatchObject({
      externalEditionId: 4729,
      externalEditionName: "Кейворди",
      isExactMatch: false,
    });
  });
});

describe("searchIssueNumberCandidates", () => {
  beforeEach(() => {
    prismaMocks.publicationIssueFindUnique.mockReset();
    externalRepositoryMocks.searchExternalIssueNumbersByEdition.mockReset();
  });

  it("returns an empty list when external edition is not selected", async () => {
    const candidates = await searchIssueNumberCandidates({
      publicationIssueId: 12,
    });

    expect(candidates).toEqual([]);
    expect(prismaMocks.publicationIssueFindUnique).not.toHaveBeenCalled();
    expect(externalRepositoryMocks.searchExternalIssueNumbersByEdition).not.toHaveBeenCalled();
  });

  it("prefers issue numbers with a single slash over duplicated slash variants", async () => {
    prismaMocks.publicationIssueFindUnique.mockResolvedValue({
      id: 12,
      publication: {
        id: 3,
        displayName: "Копейка. ТВ программа",
      },
      issueNumber: {
        id: 4,
        canonicalValue: "06/26",
      },
    });
    externalRepositoryMocks.searchExternalIssueNumbersByEdition.mockResolvedValue([
      { id: 10, number: "06//26" },
      { id: 9, number: "06/26" },
    ]);

    const candidates = await searchIssueNumberCandidates({
      publicationIssueId: 12,
      externalEditionId: 77,
    });

    expect(candidates[0]).toMatchObject({
      externalIssueId: 9,
      externalIssueNumber: "06/26",
      isExactMatch: true,
    });
    expect(candidates[1]).toMatchObject({
      externalIssueId: 10,
      externalIssueNumber: "06//26",
      isExactMatch: true,
    });
    expect(externalRepositoryMocks.searchExternalIssueNumbersByEdition).toHaveBeenCalledWith({
      externalEditionId: 77,
      query: "06/26",
    });
  });

  it("prioritizes the exact typed number over token-only matches", async () => {
    prismaMocks.publicationIssueFindUnique.mockResolvedValue({
      id: 12,
      publication: {
        id: 3,
        displayName: "Копейка. ТВ программа",
      },
      issueNumber: {
        id: 4,
        canonicalValue: "04-26",
      },
    });
    externalRepositoryMocks.searchExternalIssueNumbersByEdition.mockResolvedValue([
      { id: 30, number: "04-25" },
      { id: 31, number: "01-26" },
      { id: 29, number: "01-25" },
    ]);

    const candidates = await searchIssueNumberCandidates({
      publicationIssueId: 12,
      externalEditionId: 77,
      query: "01-25",
    });

    expect(candidates[0]).toMatchObject({
      externalIssueId: 29,
      externalIssueNumber: "01-25",
      isExactMatch: true,
    });
    expect(candidates).toHaveLength(1);
  });

  it("filters manual searches by the typed issue-number fragment", async () => {
    prismaMocks.publicationIssueFindUnique.mockResolvedValue({
      id: 12,
      publication: {
        id: 3,
        displayName: "Копейка. ТВ программа",
      },
      issueNumber: {
        id: 4,
        canonicalValue: "04-26",
      },
    });
    externalRepositoryMocks.searchExternalIssueNumbersByEdition.mockResolvedValue([
      { id: 30, number: "12-25" },
      { id: 31, number: "02-23" },
      { id: 32, number: "02-22(Сентябрь)" },
      { id: 33, number: "02/21" },
    ]);

    const candidates = await searchIssueNumberCandidates({
      publicationIssueId: 12,
      externalEditionId: 77,
      query: "02-2",
    });

    expect(candidates).toHaveLength(3);
    expect(candidates.map((candidate) => candidate.externalIssueNumber)).toEqual(
      expect.arrayContaining(["02-23", "02-22(Сентябрь)", "02/21"]),
    );
  });
});

describe("replacePublicationMappings", () => {
  beforeEach(() => {
    prismaMocks.externalEditionSourceUpsert.mockReset();
    prismaMocks.publicationMappingFindMany.mockReset();
    prismaMocks.transaction.mockClear();
    prismaMocks.tx.publicationMapping.deleteMany.mockReset();
    prismaMocks.tx.publicationMapping.createMany.mockReset();
    externalRepositoryMocks.getExternalEditionsByIds.mockReset();

    prismaMocks.externalEditionSourceUpsert.mockResolvedValue({
      id: 7,
      code: "idz-ukr",
      displayName: "IDZ-UKR",
      schemaName: "idz_ukr",
    });

    externalRepositoryMocks.getExternalEditionsByIds.mockResolvedValue([
      { id: 101, name: "1000 порад. Кейворди (R)" },
    ]);
    prismaMocks.publicationMappingFindMany.mockResolvedValue([
      {
        id: 1,
        source: {
          code: "idz-ukr",
          displayName: "IDZ-UKR",
        },
        externalEditionId: 101,
        externalEditionName: "1000 порад. Кейворди (R)",
      },
    ]);
  });

  it("deduplicates the same external edition before createMany", async () => {
    const mappings = await replacePublicationMappings({
      publicationId: 5,
      selections: [{ externalEditionId: 101 }, { externalEditionId: 101 }],
    });

    expect(prismaMocks.tx.publicationMapping.deleteMany).toHaveBeenCalledWith({
      where: {
        publicationId: 5,
        sourceId: 7,
      },
    });
    expect(prismaMocks.tx.publicationMapping.createMany).toHaveBeenCalledWith({
      data: [
        {
          publicationId: 5,
          sourceId: 7,
          externalEditionId: 101,
          externalEditionName: "1000 порад. Кейворди (R)",
        },
      ],
    });
    expect(mappings).toHaveLength(1);
  });
});
