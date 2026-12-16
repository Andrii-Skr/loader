import { cache } from "react";
import { z } from "zod";

import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getExactCandidateCounts } from "@/lib/publication-mappings/service";
import type {
  DocumentExternalMatchDetailDto,
  DocumentIssueMatchDto,
  DocumentLineAllocationDto,
  PublicationIssueDocumentOccurrence,
  PublicationIssueMatchSummary,
  PublicationIssueRegistryFilter,
  PublicationIssueRegistryItem,
  SavedExpectedIssue,
} from "@/lib/publication-mappings/types";

const toDocumentMatchDetail = (match: {
  externalEditionId: number;
  externalEditionName: string;
  externalIssueId: number | null;
  externalIssueNumber: string | null;
  quantity: { toString(): string };
  unitPrice: { toString(): string } | null;
  lineBaseAmount: { toString(): string } | null;
  lineVatAmount: { toString(): string } | null;
  lineTotalAmount: { toString(): string } | null;
  currency: string;
  isPrimary: boolean;
}): DocumentExternalMatchDetailDto => ({
  externalEditionId: match.externalEditionId,
  externalEditionName: match.externalEditionName,
  externalIssueId: match.externalIssueId,
  externalIssueNumber: match.externalIssueNumber,
  quantity: match.quantity.toString(),
  unitPrice: match.unitPrice?.toString() ?? null,
  lineBaseAmount: match.lineBaseAmount?.toString() ?? null,
  lineVatAmount: match.lineVatAmount?.toString() ?? null,
  lineTotalAmount: match.lineTotalAmount?.toString() ?? null,
  currency: match.currency,
  isPrimary: match.isPrimary,
});

const REGISTRY_OCCURRENCE_LIMIT = 10;

const receiptCandidatesSchema = z.array(
  z.object({
    externalIssueId: z.number().int(),
    externalIssueNumber: z.string(),
  }),
);

const getSavedExpectedIssues = async (
  documentId: number | undefined,
  publicationIssueIds: number[],
) => {
  const byIssue = new Map<number, SavedExpectedIssue>();
  if (publicationIssueIds.length === 0) return byIssue;

  const expectations = await prisma.expectedPublicationIssue.findMany({
    where: {
      specialDocument: {
        ...(documentId ? { documentId } : currentDocumentWhere),
        publicationIssueId: { in: publicationIssueIds },
      },
    },
    orderBy: { specialDocumentId: "asc" },
    select: {
      externalEditionId: true,
      externalEditionName: true,
      expectedIssueNumber: true,
      receiptCandidates: true,
      specialDocument: { select: { publicationIssueId: true, documentId: true } },
    },
  });
  for (const expectation of expectations) {
    const issueId = expectation.specialDocument.publicationIssueId;
    if (issueId === null) continue;

    const candidates = receiptCandidatesSchema.safeParse(expectation.receiptCandidates);
    const receiptCandidates = candidates.success ? candidates.data : [];
    const previous = byIssue.get(issueId);
    if (
      previous &&
      (documentId || previous.receiptCandidates.length > 0 || receiptCandidates.length === 0)
    )
      continue;

    byIssue.set(issueId, {
      externalEditionId: expectation.externalEditionId,
      externalEditionName: expectation.externalEditionName,
      expectedIssueNumber: expectation.expectedIssueNumber,
      receiptCandidates,
      ...(documentId ? {} : { reviewDocumentId: expectation.specialDocument.documentId }),
    });
  }
  return byIssue;
};

const currentDocumentWhere = {
  document: {
    isCurrent: true,
  },
} satisfies Prisma.SpecialDocumentWhereInput;

const buildRegistryWhere = (
  filter: PublicationIssueRegistryFilter,
  documentId?: number,
): Prisma.PublicationIssueWhereInput => {
  const documentScopedWhere: Prisma.PublicationIssueWhereInput = documentId
    ? {
        lineItems: {
          some: {
            documentId,
          },
        },
      }
    : {};

  if (filter === "matched") {
    return {
      publication: { is: { mappings: { some: {} } } },
      lineItems: { some: currentDocumentWhere },
    };
  }

  if (filter === "unmatched") {
    return { lineItems: { some: currentDocumentWhere } };
  }

  if (filter === "document-unmatched") {
    return documentScopedWhere;
  }

  return { lineItems: { some: currentDocumentWhere } };
};

const mapSummary = (publicationIssue: {
  id: number;
  publication: {
    id: number;
    displayName: string;
    mappings: Array<{
      id: number;
      externalEditionId: number;
      externalEditionName: string;
      source: { code: string; displayName: string };
    }>;
  };
  issueNumber: {
    id: number;
    rawValue: string;
    canonicalValue: string;
  };
  _count: {
    lineItems: number;
  };
}): PublicationIssueMatchSummary => ({
  publicationIssueId: publicationIssue.id,
  publicationId: publicationIssue.publication.id,
  issueNumberId: publicationIssue.issueNumber.id,
  publicationName: publicationIssue.publication.displayName,
  parsedIssueNumber: publicationIssue.issueNumber.rawValue,
  canonicalIssueNumber: publicationIssue.issueNumber.canonicalValue,
  publicationMappingCount: publicationIssue.publication.mappings.length,
  publicationCandidateCount: 0,
  issueNumberCandidateCount: 0,
  fullyMatched: false,
  publicationMappings: publicationIssue.publication.mappings.map((mapping) => ({
    id: mapping.id,
    sourceCode: mapping.source.code,
    sourceDisplayName: mapping.source.displayName,
    externalEditionId: mapping.externalEditionId,
    externalEditionName: mapping.externalEditionName,
  })),
});

const getConfirmedDocumentMatchCounts = async ({
  documentId,
  publicationIssueIds,
}: {
  documentId?: number;
  publicationIssueIds: number[];
}) => {
  if (publicationIssueIds.length === 0) {
    return new Map<number, number>();
  }

  const rows = await prisma.specialDocument.groupBy({
    by: ["publicationIssueId"],
    where: {
      publicationIssueId: { in: publicationIssueIds },
      publicationIssueConfirmedAt: { not: null },
      externalMatches: { some: {} },
      ...(documentId ? {} : currentDocumentWhere),
      ...(documentId ? { documentId } : {}),
    },
    _count: {
      _all: true,
    },
  });

  return new Map(
    rows.flatMap((row) =>
      row.publicationIssueId === null ? [] : [[row.publicationIssueId, row._count._all] as const],
    ),
  );
};

const getMappingDocumentContexts = async ({
  documentId,
  publicationIssueIds,
  unmatchedOnly,
}: {
  documentId?: number;
  publicationIssueIds: number[];
  unmatchedOnly: boolean;
}) => {
  if (publicationIssueIds.length === 0) {
    return new Map<number, { documentId: number; savedIssueMatch: DocumentIssueMatchDto | null }>();
  }

  const rows = await prisma.specialDocument.findMany({
    where: {
      publicationIssueId: { in: publicationIssueIds },
      ...(documentId ? {} : currentDocumentWhere),
      ...(documentId ? { documentId } : {}),
      ...(unmatchedOnly
        ? {
            OR: [{ publicationIssueConfirmedAt: null }, { externalMatches: { none: {} } }],
          }
        : {}),
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    select: {
      publicationIssueId: true,
      documentId: true,
      matchedExternalEditionId: true,
      matchedExternalIssueId: true,
      matchedExternalIssueNumber: true,
    },
  });

  const contexts = new Map<
    number,
    { documentId: number; savedIssueMatch: DocumentIssueMatchDto | null }
  >();

  for (const row of rows) {
    if (row.publicationIssueId !== null && !contexts.has(row.publicationIssueId)) {
      contexts.set(row.publicationIssueId, {
        documentId: row.documentId,
        savedIssueMatch:
          row.matchedExternalEditionId !== null &&
          row.matchedExternalIssueId !== null &&
          row.matchedExternalIssueNumber !== null &&
          Number.isInteger(row.matchedExternalEditionId) &&
          Number.isInteger(row.matchedExternalIssueId) &&
          typeof row.matchedExternalIssueNumber === "string"
            ? {
                externalEditionId: row.matchedExternalEditionId,
                externalIssueId: row.matchedExternalIssueId,
                externalIssueNumber: row.matchedExternalIssueNumber,
              }
            : null,
      });
    }
  }

  return contexts;
};

const mapDocumentOccurrences = (
  lineItems: Array<{
    description: string;
    rawRowText: string | null;
    document: {
      documentNumber: string | null;
      sourceFileName: string;
    };
  }>,
): PublicationIssueDocumentOccurrence[] =>
  lineItems.map((lineItem) => ({
    documentNumber: lineItem.document.documentNumber,
    sourceFileName: lineItem.document.sourceFileName,
    description: lineItem.description,
    rawRowText: lineItem.rawRowText,
  }));

const getSavedDocumentIssueMatches = async ({
  documentId,
  publicationIssueIds,
}: {
  documentId?: number;
  publicationIssueIds: number[];
}): Promise<{
  detailMap: Map<number, DocumentExternalMatchDetailDto[]>;
  summaryMap: Map<number, DocumentIssueMatchDto>;
}> => {
  if (!documentId || publicationIssueIds.length === 0) {
    return {
      detailMap: new Map<number, DocumentExternalMatchDetailDto[]>(),
      summaryMap: new Map<number, DocumentIssueMatchDto>(),
    };
  }

  const [rows, detailRows] = await Promise.all([
    prisma.specialDocument.findMany({
      where: {
        documentId,
        publicationIssueId: { in: publicationIssueIds },
        matchedExternalEditionId: { not: null },
        matchedExternalIssueId: { not: null },
        matchedExternalIssueNumber: { not: null },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      select: {
        publicationIssueId: true,
        matchedExternalEditionId: true,
        matchedExternalIssueId: true,
        matchedExternalIssueNumber: true,
      },
    }),
    prisma.specialDocumentExternalMatch.findMany({
      where: {
        specialDocument: {
          documentId,
          publicationIssueId: { in: publicationIssueIds },
        },
      },
      orderBy: [{ isPrimary: "desc" }, { updatedAt: "desc" }, { id: "desc" }],
      select: {
        externalEditionId: true,
        externalEditionName: true,
        externalIssueId: true,
        externalIssueNumber: true,
        quantity: true,
        unitPrice: true,
        lineBaseAmount: true,
        lineVatAmount: true,
        lineTotalAmount: true,
        currency: true,
        isPrimary: true,
        specialDocument: {
          select: {
            publicationIssueId: true,
          },
        },
      },
    }),
  ]);

  const detailMap = new Map<number, DocumentExternalMatchDetailDto[]>();

  for (const row of detailRows) {
    const publicationIssueId = row.specialDocument.publicationIssueId;

    if (publicationIssueId === null) {
      continue;
    }

    const matches = detailMap.get(publicationIssueId) ?? [];

    matches.push({
      externalEditionId: row.externalEditionId,
      externalEditionName: row.externalEditionName,
      externalIssueId: row.externalIssueId,
      externalIssueNumber: row.externalIssueNumber,
      quantity: row.quantity.toString(),
      unitPrice: row.unitPrice?.toString() ?? null,
      lineBaseAmount: row.lineBaseAmount?.toString() ?? null,
      lineVatAmount: row.lineVatAmount?.toString() ?? null,
      lineTotalAmount: row.lineTotalAmount?.toString() ?? null,
      currency: row.currency,
      isPrimary: row.isPrimary,
    });

    detailMap.set(publicationIssueId, matches);
  }

  const summaryEntries = rows.flatMap((row): Array<readonly [number, DocumentIssueMatchDto]> => {
    if (
      row.publicationIssueId === null ||
      row.matchedExternalEditionId === null ||
      row.matchedExternalIssueId === null ||
      row.matchedExternalIssueNumber === null
    ) {
      return [];
    }

    return [
      [
        row.publicationIssueId,
        {
          externalEditionId: row.matchedExternalEditionId,
          externalIssueId: row.matchedExternalIssueId,
          externalIssueNumber: row.matchedExternalIssueNumber,
        } satisfies DocumentIssueMatchDto,
      ] as const,
    ];
  });

  const summaryMap = new Map<number, DocumentIssueMatchDto>(summaryEntries);

  return {
    detailMap,
    summaryMap,
  };
};

export const getPublicationIssueOccurrences = async (
  publicationIssueId: number,
): Promise<PublicationIssueDocumentOccurrence[]> => {
  const item = await prisma.publicationIssue.findUnique({
    where: { id: publicationIssueId },
    select: {
      lineItems: {
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        select: {
          description: true,
          rawRowText: true,
          document: {
            select: {
              documentNumber: true,
              sourceFileName: true,
            },
          },
        },
      },
    },
  });

  return mapDocumentOccurrences(item?.lineItems ?? []);
};

export const getDocumentLineAllocations = async (
  documentId: number,
): Promise<DocumentLineAllocationDto[]> => {
  const rows = await prisma.specialDocument.findMany({
    where: { documentId },
    orderBy: { lineNo: "asc" },
    select: {
      id: true,
      lineNo: true,
      description: true,
      publicationIssueId: true,
      publicationIssue: { select: { publication: { select: { displayName: true } } } },
      quantity: true,
      unitPrice: true,
      vatRate: true,
      lineBaseAmount: true,
      lineVatAmount: true,
      lineTotalAmount: true,
      document: { select: { currency: true } },
      externalMatches: {
        orderBy: [{ isPrimary: "desc" }, { id: "asc" }],
        select: {
          externalEditionId: true,
          externalEditionName: true,
          externalIssueId: true,
          externalIssueNumber: true,
          quantity: true,
          unitPrice: true,
          lineBaseAmount: true,
          lineVatAmount: true,
          lineTotalAmount: true,
          currency: true,
          isPrimary: true,
        },
      },
    },
  });

  return rows.map((row) => ({
    specialDocumentId: row.id,
    lineNo: row.lineNo,
    description: row.description,
    parsedPublicationName: row.publicationIssue?.publication.displayName ?? null,
    publicationIssueId: row.publicationIssueId,
    quantity: row.quantity.toString(),
    unitPrice: row.unitPrice.toString(),
    vatRate: row.vatRate,
    lineBaseAmount: row.lineBaseAmount.toString(),
    lineVatAmount: row.lineVatAmount.toString(),
    lineTotalAmount: row.lineTotalAmount?.toString() ?? null,
    currency: row.document.currency,
    allocations: row.externalMatches.map(toDocumentMatchDetail),
  }));
};

export const getPublicationIssueRegistry = cache(
  async (
    filter: PublicationIssueRegistryFilter,
    documentId?: number,
  ): Promise<PublicationIssueRegistryItem[]> => {
    const items = await prisma.publicationIssue.findMany({
      where: buildRegistryWhere(filter, documentId),
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      include: {
        publication: {
          select: {
            id: true,
            displayName: true,
            mappings: {
              orderBy: [{ externalEditionName: "asc" }],
              include: {
                source: {
                  select: {
                    code: true,
                    displayName: true,
                  },
                },
              },
            },
          },
        },
        issueNumber: {
          select: {
            id: true,
            rawValue: true,
            canonicalValue: true,
          },
        },
        _count: {
          select: {
            lineItems: documentId ? { where: { documentId } } : { where: currentDocumentWhere },
          },
        },
        lineItems: {
          take: REGISTRY_OCCURRENCE_LIMIT,
          orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
          where: documentId ? { documentId } : currentDocumentWhere,
          select: {
            description: true,
            rawRowText: true,
            document: {
              select: {
                documentNumber: true,
                sourceFileName: true,
              },
            },
          },
        },
      },
    });

    const publicationIssueIds = items.map((item) => item.id);
    const [
      candidateCounts,
      confirmedMatchCounts,
      savedDocumentIssueMatches,
      mappingDocumentContexts,
      savedExpectedIssues,
    ] = await Promise.all([
      getExactCandidateCounts(
        items.map((item) => ({
          publicationIssueId: item.id,
          publicationName: item.publication.displayName,
          canonicalIssueNumber: item.issueNumber.canonicalValue,
        })),
      ),
      getConfirmedDocumentMatchCounts({ documentId, publicationIssueIds }),
      getSavedDocumentIssueMatches({ documentId, publicationIssueIds }),
      getMappingDocumentContexts({
        documentId: filter === "document-unmatched" ? documentId : undefined,
        publicationIssueIds,
        unmatchedOnly: filter === "unmatched" || filter === "document-unmatched",
      }),
      getSavedExpectedIssues(documentId, publicationIssueIds),
    ]);

    const registryItems = items.map((item) => {
      const counts = candidateCounts.get(item.id) ?? {
        publicationCandidateCount: 0,
        issueNumberCandidateCount: 0,
      };
      const confirmedDocumentMatchCount = confirmedMatchCounts.get(item.id) ?? 0;
      const hasConfirmedDocumentMatch = confirmedDocumentMatchCount > 0;

      const fullyMatched =
        item.publication.mappings.length > 0 &&
        confirmedDocumentMatchCount === item._count.lineItems &&
        item._count.lineItems > 0;

      return {
        ...mapSummary(item),
        ...counts,
        fullyMatched,
        expectedIssue: savedExpectedIssues.get(item.id),
        hasConfirmedDocumentMatch,
        documentOccurrences: mapDocumentOccurrences(item.lineItems),
        documentOccurrenceCount: item._count.lineItems,
        hasMultipleDocumentIssueMatches:
          (savedDocumentIssueMatches.detailMap.get(item.id)?.length ?? 0) > 1,
        documentIssueMatchCount: savedDocumentIssueMatches.detailMap.get(item.id)?.length ?? 0,
        mappingDocumentId: mappingDocumentContexts.get(item.id)?.documentId ?? null,
        savedDocumentIssueMatch:
          savedDocumentIssueMatches.summaryMap.get(item.id) ??
          mappingDocumentContexts.get(item.id)?.savedIssueMatch ??
          null,
        savedDocumentIssueMatchDetails: savedDocumentIssueMatches.detailMap.get(item.id) ?? [],
      };
    });

    if (filter === "matched") {
      return registryItems.filter((item) => item.fullyMatched);
    }

    if (filter === "unmatched" || filter === "document-unmatched") {
      return registryItems.filter((item) => !item.fullyMatched);
    }

    return registryItems;
  },
);
