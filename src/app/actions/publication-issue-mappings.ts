"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { Prisma } from "@/generated/prisma/client";
import { type AppLocale, routing } from "@/i18n/routing";
import { prisma } from "@/lib/prisma";
import { calculateAllocationAmounts } from "@/lib/publication-mappings/calculations";
import {
  expectedIssueDocumentWhere,
  saveExpectedIssueForLine,
} from "@/lib/publication-mappings/expected-issues";
import {
  getEditionReceiptIssues,
  getExternalEditionsByIds,
  getExternalIssuePairsByIds,
  searchExternalEditions,
  searchExternalIssueNumbersByEdition,
} from "@/lib/publication-mappings/external-repository";
import { unitPriceSchema } from "@/lib/publication-mappings/price";
import { quantitySchema } from "@/lib/publication-mappings/quantity";
import { getPublicationIssueOccurrences } from "@/lib/publication-mappings/queries";
import {
  createExpectedIssueNumber,
  findReceiptIssueCandidates,
  resolveReceiptIssueNumber,
} from "@/lib/publication-mappings/receipt-issue";
import {
  manualExpectedIssueNumberSchema,
  parseManualExpectedIssueNumber,
} from "@/lib/publication-mappings/receipt-number";
import {
  applyPublicationMappingReplacements,
  getInitialIssueNumberOptions,
  preparePublicationMappingReplacement,
  searchIssueNumberCandidates,
  searchPublicationCandidates,
} from "@/lib/publication-mappings/service";
import { runMappingTransaction } from "@/lib/publication-mappings/transaction";
import type {
  DocumentExternalMatchDetailDto,
  DocumentIssueMatchDto,
  ExpectedIssueSuggestion,
  IssueNumberCandidateDto,
  PublicationCandidateDto,
  PublicationIssueDocumentOccurrence,
  SaveDocumentLineAllocationsInput,
  SavePublicationIssueMappingRegistryInput,
} from "@/lib/publication-mappings/types";
import { type AppActionSchema, appAction } from "@/utils/appAction";

const searchCandidatesSchema = z.object({
  publicationIssueId: z.number().int().positive(),
  documentId: z.number().int().positive().optional(),
  locale: z.string(),
  externalEditionId: z.number().int().positive().optional(),
  includeExpected: z.boolean().optional(),
  query: z.string().max(160).optional(),
});

const loadOccurrencesSchema = z.object({
  publicationIssueId: z.number().int().positive(),
  locale: z.string(),
});

const searchExternalEditionsSchema = z.object({
  locale: z.string(),
  query: z.string().max(160).optional(),
});

const searchExternalIssuesSchema = z.object({
  locale: z.string(),
  externalEditionId: z.number().int().positive(),
  query: z.string().max(160).optional(),
});

const saveDocumentLineAllocationsSchema: z.ZodType<SaveDocumentLineAllocationsInput> = z.object({
  locale: z.string(),
  documentId: z.number().int().positive(),
  allocations: z.array(
    z.object({
      specialDocumentId: z.number().int().positive(),
      matchDetails: z.array(
        z.object({
          externalEditionId: z.number().int().positive(),
          externalEditionName: z.string().min(1).max(260),
          externalIssueId: z.number().int().positive(),
          externalIssueNumber: z.string().min(1).max(160),
          quantity: quantitySchema("invalidInput"),
          unitPrice: unitPriceSchema("invalidInput"),
        }),
      ),
    }),
  ),
});

const saveRegistrySchema: z.ZodType<SavePublicationIssueMappingRegistryInput> = z.object({
  locale: z.string(),
  documentId: z.number().int().positive().optional(),
  publicationSelections: z.array(
    z.object({
      publicationId: z.number().int().positive(),
      selectionIds: z.array(z.number().int().positive()),
    }),
  ),
  issueMatches: z.array(
    z.object({
      publicationIssueId: z.number().int().positive(),
      documentId: z.number().int().positive().optional(),
      expectedIssue: z
        .union([
          z.object({
            externalEditionId: z.number().int().positive(),
            templateIssueId: z.number().int().positive(),
          }),
          z.object({
            externalEditionId: z.number().int().positive(),
            manualIssueNumber: manualExpectedIssueNumberSchema("invalidInput"),
          }),
        ])
        .nullable()
        .optional(),
      matchedIssue: z
        .object({
          externalEditionId: z.number().int().positive(),
          externalEditionName: z.string().min(1).max(260),
          externalIssueId: z.number().int().positive(),
          externalIssueNumber: z.string().min(1).max(160),
        })
        .nullable(),
      matchDetails: z
        .array(
          z.object({
            externalEditionId: z.number().int().positive(),
            externalEditionName: z.string().min(1).max(260),
            externalIssueId: z.number().int().positive().nullable(),
            externalIssueNumber: z.string().min(1).max(160).nullable(),
            quantity: quantitySchema("invalidInput"),
            unitPrice: unitPriceSchema("invalidInput").nullable(),
            lineBaseAmount: z.string().min(1).max(40).nullable(),
            lineVatAmount: z.string().min(1).max(40).nullable(),
            lineTotalAmount: z.string().min(1).max(40).nullable(),
            currency: z.string().min(1).max(12),
            isPrimary: z.boolean(),
          }),
        )
        .optional(),
    }),
  ),
});

type SharedErrorKey = "missingSession" | "forbidden" | "invalidInput" | "validationFailed";

export type SearchPublicationCandidatesResult = {
  errorKey: SharedErrorKey | null;
  candidates: PublicationCandidateDto[];
};

export type SearchIssueNumberCandidatesResult = {
  errorKey: SharedErrorKey | null;
  candidates: IssueNumberCandidateDto[];
  suggestion?: ExpectedIssueSuggestion;
};

export type SavePublicationIssueMappingRegistryResult = {
  errorKey: SharedErrorKey | null;
};

export type LoadPublicationIssueOccurrencesResult = {
  errorKey: SharedErrorKey | null;
  occurrences: PublicationIssueDocumentOccurrence[];
};

export type SearchExternalEditionsResult = {
  errorKey: SharedErrorKey | null;
  candidates: Array<{ externalEditionId: number; externalEditionName: string }>;
};

export type SearchExternalIssuesResult = {
  errorKey: SharedErrorKey | null;
  candidates: Array<{ externalIssueId: number; externalIssueNumber: string }>;
};

const isValidLocale = (locale: string): locale is AppLocale =>
  routing.locales.includes(locale as AppLocale);

const toDecimal = (value: string | Prisma.Decimal | null | undefined) => {
  if (value === null || value === undefined) {
    return null;
  }

  try {
    return new Prisma.Decimal(value);
  } catch {
    return null;
  }
};

const buildSingleDetailFromRow = ({
  matchedIssue,
  row,
}: {
  matchedIssue: DocumentIssueMatchDto;
  row: {
    quantity: Prisma.Decimal;
    unitPrice: Prisma.Decimal;
    lineBaseAmount: Prisma.Decimal;
    lineVatAmount: Prisma.Decimal;
    lineTotalAmount: Prisma.Decimal | null;
    currency: string;
  };
}): DocumentExternalMatchDetailDto => ({
  externalEditionId: matchedIssue.externalEditionId,
  externalEditionName: matchedIssue.externalEditionName ?? "",
  externalIssueId: matchedIssue.externalIssueId,
  externalIssueNumber: matchedIssue.externalIssueNumber,
  quantity: row.quantity.toString(),
  unitPrice: row.unitPrice.toString(),
  lineBaseAmount: row.lineBaseAmount.toString(),
  lineVatAmount: row.lineVatAmount.toString(),
  lineTotalAmount: row.lineTotalAmount?.toString() ?? null,
  currency: row.currency,
  isPrimary: true,
});

const validateDetailTotalsAgainstRow = ({
  details,
  row,
}: {
  details: DocumentExternalMatchDetailDto[];
  row: {
    quantity: Prisma.Decimal;
    lineBaseAmount: Prisma.Decimal;
    lineVatAmount: Prisma.Decimal;
    lineTotalAmount: Prisma.Decimal | null;
  };
}) => {
  const hasInvalidAmount = details.some((detail) =>
    [
      detail.quantity,
      detail.unitPrice,
      detail.lineBaseAmount,
      detail.lineVatAmount,
      detail.lineTotalAmount,
    ].some(
      (value) => value !== null && (toDecimal(value) === null || !toDecimal(value)?.isFinite()),
    ),
  );

  if (hasInvalidAmount) {
    return false;
  }

  const detailQuantity = details.reduce(
    (sum, detail) => sum.plus(toDecimal(detail.quantity) ?? 0),
    new Prisma.Decimal(0),
  );
  const detailBaseAmount = details.reduce(
    (sum, detail) => sum.plus(toDecimal(detail.lineBaseAmount) ?? 0),
    new Prisma.Decimal(0),
  );
  const detailVatAmount = details.reduce(
    (sum, detail) => sum.plus(toDecimal(detail.lineVatAmount) ?? 0),
    new Prisma.Decimal(0),
  );
  const detailTotalAmount = details.reduce(
    (sum, detail) => sum.plus(toDecimal(detail.lineTotalAmount) ?? 0),
    new Prisma.Decimal(0),
  );

  return (
    detailQuantity.equals(row.quantity) &&
    detailBaseAmount.equals(row.lineBaseAmount) &&
    detailVatAmount.equals(row.lineVatAmount) &&
    detailTotalAmount.equals(row.lineTotalAmount ?? new Prisma.Decimal(0))
  );
};

const pickPrimaryDetail = (details: DocumentExternalMatchDetailDto[]) =>
  details.find((detail) => detail.isPrimary) ?? details[0] ?? null;

const externalIssuePairKey = ({
  externalEditionId,
  externalIssueId,
}: {
  externalEditionId: number;
  externalIssueId: number;
}) => `${externalEditionId}:${externalIssueId}`;

const getCanonicalExternalIssuePairs = async (
  pairs: Array<{ externalEditionId: number; externalIssueId: number }>,
) => {
  const canonicalPairs = await getExternalIssuePairsByIds(pairs);
  const pairsByKey = new Map(
    canonicalPairs.map((pair) => [externalIssuePairKey(pair), pair] as const),
  );

  return pairs.every((pair) => pairsByKey.has(externalIssuePairKey(pair))) ? pairsByKey : null;
};

const withAuthenticatedAction = <
  TInput,
  TParsed,
  TResult extends { errorKey: SharedErrorKey | null },
>(
  handler: (input: TParsed) => Promise<TResult>,
  options: {
    schema: AppActionSchema<TInput, TParsed>;
    onInvalidInput: () => TResult;
  },
) =>
  appAction<TInput, TParsed, TResult>(handler, {
    ...options,
    requireAuth: true,
    onUnauthorized: () =>
      ({
        errorKey: "missingSession",
      }) as TResult,
  });

export const searchPublicationMappingCandidates = async (
  input: z.input<typeof searchCandidatesSchema>,
): Promise<SearchPublicationCandidatesResult> =>
  withAuthenticatedAction<
    z.input<typeof searchCandidatesSchema>,
    z.infer<typeof searchCandidatesSchema>,
    SearchPublicationCandidatesResult
  >(
    async (parsedInput) => {
      if (!isValidLocale(parsedInput.locale)) {
        return {
          errorKey: "invalidInput",
          candidates: [],
        };
      }

      return {
        errorKey: null,
        candidates: await searchPublicationCandidates({
          publicationIssueId: parsedInput.publicationIssueId,
          query: parsedInput.query,
        }),
      };
    },
    {
      schema: searchCandidatesSchema,
      onInvalidInput: () => ({
        errorKey: "invalidInput",
        candidates: [],
      }),
    },
  )(input);

export const searchIssueNumberMappingCandidates = async (
  input: z.input<typeof searchCandidatesSchema>,
): Promise<SearchIssueNumberCandidatesResult> =>
  withAuthenticatedAction<
    z.input<typeof searchCandidatesSchema>,
    z.infer<typeof searchCandidatesSchema>,
    SearchIssueNumberCandidatesResult
  >(
    async (parsedInput) => {
      if (!isValidLocale(parsedInput.locale)) {
        return {
          errorKey: "invalidInput",
          candidates: [],
        };
      }

      const { publicationIssueId, documentId, externalEditionId, query, includeExpected } =
        parsedInput;
      if (externalEditionId && includeExpected && !query?.trim()) {
        const options = await getInitialIssueNumberOptions({
          publicationIssueId,
          externalEditionId,
          documentId,
        });
        return { errorKey: null, ...options };
      }

      const candidates = await searchIssueNumberCandidates({
        publicationIssueId,
        externalEditionId,
        query,
      });
      return { errorKey: null, candidates };
    },
    {
      schema: searchCandidatesSchema,
      onInvalidInput: () => ({
        errorKey: "invalidInput",
        candidates: [],
      }),
    },
  )(input);

export const savePublicationIssueMappingRegistry = async (
  input: z.input<typeof saveRegistrySchema>,
): Promise<SavePublicationIssueMappingRegistryResult> =>
  withAuthenticatedAction<
    z.input<typeof saveRegistrySchema>,
    z.infer<typeof saveRegistrySchema>,
    SavePublicationIssueMappingRegistryResult
  >(
    async (parsedInput) => {
      if (!isValidLocale(parsedInput.locale)) {
        return {
          errorKey: "invalidInput",
        };
      }

      const expectedEditionIds = new Set<number>();
      const manualExpectedEditionIds = new Set<number>();
      for (const issueMatch of parsedInput.issueMatches) {
        const { expectedIssue } = issueMatch;
        if (expectedIssue === undefined) continue;
        if (issueMatch.matchedIssue || issueMatch.matchDetails?.length) {
          return { errorKey: "validationFailed" };
        }
        if (expectedIssue === null || "manualIssueNumber" in expectedIssue) {
          if (!issueMatch.documentId && !parsedInput.documentId) {
            return { errorKey: "validationFailed" };
          }
          if (expectedIssue) manualExpectedEditionIds.add(expectedIssue.externalEditionId);
        }
        if (expectedIssue) expectedEditionIds.add(expectedIssue.externalEditionId);
      }

      const issueMatchDetails = parsedInput.issueMatches.flatMap(
        (issueMatch) => issueMatch.matchDetails ?? [],
      );
      if (
        issueMatchDetails.some(
          (detail) => detail.externalIssueId === null || detail.externalIssueNumber === null,
        )
      ) {
        return { errorKey: "validationFailed" };
      }

      const issuePairs = parsedInput.issueMatches.flatMap((issueMatch) => [
        ...(issueMatch.matchedIssue ? [issueMatch.matchedIssue] : []),
        ...(issueMatch.matchDetails ?? []).map((detail) => ({
          externalEditionId: detail.externalEditionId,
          externalIssueId: detail.externalIssueId as number,
        })),
      ]);
      const [canonicalPairsByKey, preparedPublicationMappings, receiptHistory, manualEditions] =
        await Promise.all([
          getCanonicalExternalIssuePairs(issuePairs),
          Promise.all(
            parsedInput.publicationSelections.map((selection) =>
              preparePublicationMappingReplacement({
                publicationId: selection.publicationId,
                selections: selection.selectionIds.map((externalEditionId) => ({
                  externalEditionId,
                })),
              }),
            ),
          ),
          expectedEditionIds.size > 0
            ? getEditionReceiptIssues([...expectedEditionIds])
            : Promise.resolve([]),
          manualExpectedEditionIds.size > 0
            ? getExternalEditionsByIds([...manualExpectedEditionIds])
            : Promise.resolve([]),
        ]);
      if (!canonicalPairsByKey) {
        return { errorKey: "validationFailed" };
      }

      const canonicalIssueMatches = parsedInput.issueMatches.map((issueMatch) => {
        const matchedIssue = issueMatch.matchedIssue
          ? canonicalPairsByKey.get(externalIssuePairKey(issueMatch.matchedIssue))
          : null;
        const matchDetails = issueMatch.matchDetails?.map((detail) => {
          const canonicalPair = canonicalPairsByKey.get(
            externalIssuePairKey({
              externalEditionId: detail.externalEditionId,
              externalIssueId: detail.externalIssueId as number,
            }),
          );

          return {
            ...detail,
            externalEditionName: canonicalPair?.externalEditionName ?? detail.externalEditionName,
            externalIssueNumber: canonicalPair?.externalIssueNumber ?? detail.externalIssueNumber,
          };
        });

        return {
          ...issueMatch,
          matchedIssue: matchedIssue
            ? {
                externalEditionId: matchedIssue.externalEditionId,
                externalEditionName: matchedIssue.externalEditionName,
                externalIssueId: matchedIssue.externalIssueId,
                externalIssueNumber: matchedIssue.externalIssueNumber,
              }
            : null,
          matchDetails,
          expectedIssue: issueMatch.expectedIssue,
        };
      });

      const issueMatchesWithDocument = canonicalIssueMatches.map((issueMatch) => ({
        ...issueMatch,
        documentId: issueMatch.documentId ?? parsedInput.documentId,
      }));
      const saved = await runMappingTransaction(async (tx) => {
        const preparedIssueMatches =
          issueMatchesWithDocument.length > 0
            ? await Promise.all(
                issueMatchesWithDocument.map(async (issueMatch) => {
                  if (issueMatch.documentId) {
                    const document = await tx.document.findUnique({
                      where: { id: issueMatch.documentId },
                      select: { ocrDraft: true },
                    });
                    if (!document || document.ocrDraft != null) return { ok: false as const };
                  }
                  const specialDocuments = await tx.specialDocument.findMany({
                    where: {
                      publicationIssueId: issueMatch.publicationIssueId,
                      ...(issueMatch.documentId
                        ? { documentId: issueMatch.documentId }
                        : {
                            document: { isCurrent: true, ocrDraft: { equals: Prisma.DbNull } },
                            expectedIssue: { is: null },
                          }),
                      ...(issueMatch.expectedIssue ? { document: expectedIssueDocumentWhere } : {}),
                    },
                    select: {
                      id: true,
                      documentId: true,
                      description: true,
                      quantity: true,
                      unitPrice: true,
                      lineBaseAmount: true,
                      lineVatAmount: true,
                      lineTotalAmount: true,
                      document: {
                        select: { currency: true, documentDate: true, documentContour: true },
                      },
                      _count: { select: { externalMatches: true } },
                      autoExpectedIssueDismissed: true,
                      expectedIssue: { select: { specialDocumentId: true } },
                      externalMatches: {
                        orderBy: [{ isPrimary: "desc" }, { id: "asc" }],
                        select: {
                          externalEditionId: true,
                          externalIssueId: true,
                          externalIssueNumber: true,
                          isPrimary: true,
                        },
                      },
                    },
                  });
                  if (issueMatch.expectedIssue === null) {
                    return {
                      ok: true as const,
                      kind: "dismiss" as const,
                      lineIds: specialDocuments
                        .filter((row) => row._count.externalMatches === 0)
                        .map((row) => row.id),
                    };
                  }
                  const providedDetails = issueMatch.matchDetails ?? [];
                  let expected = null;
                  if (
                    issueMatch.expectedIssue &&
                    specialDocuments.length === 0 &&
                    issueMatch.documentId
                  ) {
                    return { ok: false as const };
                  }
                  if (issueMatch.expectedIssue && specialDocuments.length > 0) {
                    const { externalEditionId } = issueMatch.expectedIssue;
                    const history = receiptHistory.filter(
                      (receipt) => receipt.externalEditionId === externalEditionId,
                    );
                    const manualIssueNumber =
                      "manualIssueNumber" in issueMatch.expectedIssue
                        ? issueMatch.expectedIssue.manualIssueNumber
                        : undefined;
                    const templateIssueId =
                      "templateIssueId" in issueMatch.expectedIssue
                        ? issueMatch.expectedIssue.templateIssueId
                        : undefined;
                    const template = history.find(
                      (receipt) => receipt.externalIssueId === templateIssueId,
                    );
                    const manualNumber = manualIssueNumber
                      ? parseManualExpectedIssueNumber(manualIssueNumber)
                      : null;
                    const externalEditionName = manualNumber
                      ? manualEditions.find((edition) => edition.id === externalEditionId)?.name
                      : template?.externalEditionName;
                    if (!externalEditionName) return { ok: false as const };

                    const issue = manualNumber
                      ? null
                      : await tx.publicationIssue.findUnique({
                          where: { id: issueMatch.publicationIssueId },
                          select: { issueNumber: { select: { canonicalValue: true } } },
                        });

                    const linesByDocument = new Map<number, typeof specialDocuments>();
                    for (const line of specialDocuments) {
                      const lines = linesByDocument.get(line.documentId);
                      if (lines) lines.push(line);
                      else linesByDocument.set(line.documentId, [line]);
                    }

                    expected = [];
                    for (const lines of linesByDocument.values()) {
                      const eligibleLines = lines.filter(
                        (line) =>
                          line._count.externalMatches === 0 &&
                          (manualNumber || !line.autoExpectedIssueDismissed),
                      );
                      if (eligibleLines.length === 0) continue;
                      let number = manualNumber;
                      if (!number && issue && template) {
                        const canonicalIssueNumber = resolveReceiptIssueNumber(
                          issue.issueNumber.canonicalValue,
                          lines,
                          template.externalIssueNumber,
                        );
                        const expectedIssueNumber = createExpectedIssueNumber(
                          canonicalIssueNumber,
                          template.externalIssueNumber,
                        );
                        if (expectedIssueNumber)
                          number = { canonicalIssueNumber, expectedIssueNumber };
                      }
                      if (!number) return { ok: false as const };

                      expected.push({
                        expectation: { externalEditionId, externalEditionName, ...number },
                        candidates: findReceiptIssueCandidates(
                          number.canonicalIssueNumber,
                          history,
                        ),
                        lines: eligibleLines,
                      });
                    }
                  }

                  if (providedDetails.length > 0 && specialDocuments.length !== 1) {
                    return { ok: false as const };
                  }

                  const detailPayloadByDocumentId = new Map<
                    number,
                    DocumentExternalMatchDetailDto[]
                  >();
                  const preservedDocumentMatches: Array<{
                    specialDocumentId: number;
                    externalEditionId: number;
                    externalIssueId: number;
                    externalIssueNumber: string;
                    matchCount: number;
                  }> = [];

                  if (providedDetails.length > 0) {
                    const targetRow = specialDocuments[0];

                    if (
                      !targetRow ||
                      !validateDetailTotalsAgainstRow({ details: providedDetails, row: targetRow })
                    ) {
                      return { ok: false as const };
                    }

                    detailPayloadByDocumentId.set(targetRow.id, providedDetails);
                  } else if (issueMatch.matchedIssue) {
                    for (const row of specialDocuments) {
                      if (row._count.externalMatches > 0) {
                        const primaryMatch = row.externalMatches[0];

                        // A detailed allocation is authoritative and must not be overwritten by a
                        // standard mapping save. If it already agrees with the selected issue, it is
                        // nevertheless a valid confirmation for this document.
                        if (
                          primaryMatch?.externalEditionId ===
                            issueMatch.matchedIssue.externalEditionId &&
                          primaryMatch.externalIssueId ===
                            issueMatch.matchedIssue.externalIssueId &&
                          primaryMatch.externalIssueNumber !== null
                        ) {
                          preservedDocumentMatches.push({
                            specialDocumentId: row.id,
                            externalEditionId: primaryMatch.externalEditionId,
                            externalIssueId: primaryMatch.externalIssueId,
                            externalIssueNumber: primaryMatch.externalIssueNumber,
                            matchCount: row.externalMatches.length,
                          });
                        }

                        continue;
                      }

                      detailPayloadByDocumentId.set(row.id, [
                        buildSingleDetailFromRow({
                          matchedIssue: issueMatch.matchedIssue,
                          row: { ...row, currency: row.document.currency },
                        }),
                      ]);
                    }
                  }

                  try {
                    const writes = Array.from(detailPayloadByDocumentId.entries()).flatMap(
                      ([specialDocumentId, details]) =>
                        details.map((detail) => ({
                          specialDocumentId,
                          externalEditionId: detail.externalEditionId,
                          externalEditionName: detail.externalEditionName,
                          externalIssueId: detail.externalIssueId,
                          externalIssueNumber: detail.externalIssueNumber,
                          quantity: new Prisma.Decimal(detail.quantity),
                          unitPrice: toDecimal(detail.unitPrice),
                          lineBaseAmount: toDecimal(detail.lineBaseAmount),
                          lineVatAmount: toDecimal(detail.lineVatAmount),
                          lineTotalAmount: toDecimal(detail.lineTotalAmount),
                          currency: detail.currency,
                          isPrimary: detail.isPrimary,
                        })),
                    );
                    return {
                      ok: true as const,
                      kind: "save" as const,
                      documentMatchSummaries: Array.from(detailPayloadByDocumentId.entries()).map(
                        ([specialDocumentId, documentDetails]) => ({
                          specialDocumentId,
                          primaryDetail: pickPrimaryDetail(documentDetails),
                          matchCount: documentDetails.length,
                        }),
                      ),
                      specialDocumentIds: expected
                        ? []
                        : providedDetails.length > 0
                          ? specialDocuments.map((row) => row.id)
                          : specialDocuments
                              .filter((row) => row._count.externalMatches === 0)
                              .map((row) => row.id),
                      preservedDocumentMatches,
                      expected,
                      resolvedExpectationIds: specialDocuments.flatMap((row) =>
                        row.expectedIssue && detailPayloadByDocumentId.has(row.id) ? [row.id] : [],
                      ),
                      writes,
                    };
                  } catch {
                    return { ok: false as const };
                  }
                }),
              )
            : [];

        if (preparedIssueMatches.some((result) => result.ok === false)) {
          return false;
        }

        await applyPublicationMappingReplacements({
          replacements: preparedPublicationMappings,
          tx,
        });
        for (const result of preparedIssueMatches) {
          if (!result.ok) {
            continue;
          }

          if (result.kind === "dismiss") {
            if (result.lineIds.length === 0) continue;
            const where = { id: { in: result.lineIds } };
            await tx.specialDocument.updateMany({
              where,
              data: { autoExpectedIssueDismissed: true },
            });
            await tx.expectedPublicationIssue.deleteMany({
              where: { specialDocumentId: where.id },
            });
            continue;
          }

          if (result.specialDocumentIds.length > 0) {
            await tx.specialDocumentExternalMatch.deleteMany({
              where: { specialDocumentId: { in: result.specialDocumentIds } },
            });

            if (result.writes.length > 0) {
              await tx.specialDocumentExternalMatch.createMany({ data: result.writes });
            }

            const summaryBySpecialDocumentId = new Map(
              result.documentMatchSummaries.map((summary) => [summary.specialDocumentId, summary]),
            );

            for (const specialDocumentId of result.specialDocumentIds) {
              const summary = summaryBySpecialDocumentId.get(specialDocumentId);
              const primaryDetail = summary?.primaryDetail ?? null;
              const matchCount = summary?.matchCount ?? 0;

              await tx.specialDocument.update({
                where: { id: specialDocumentId },
                data: {
                  publicationIssueConfirmedAt: primaryDetail ? new Date() : null,
                  matchedExternalEditionId: primaryDetail?.externalEditionId ?? null,
                  matchedExternalIssueId: primaryDetail?.externalIssueId ?? null,
                  matchedExternalIssueNumber: primaryDetail?.externalIssueNumber ?? null,
                  hasMultipleExternalMatches: matchCount > 1,
                  externalMatchCount: matchCount,
                },
              });
            }
          }

          for (const preservedMatch of result.preservedDocumentMatches) {
            await tx.specialDocument.update({
              where: { id: preservedMatch.specialDocumentId },
              data: {
                publicationIssueConfirmedAt: new Date(),
                matchedExternalEditionId: preservedMatch.externalEditionId,
                matchedExternalIssueId: preservedMatch.externalIssueId,
                matchedExternalIssueNumber: preservedMatch.externalIssueNumber,
                hasMultipleExternalMatches: preservedMatch.matchCount > 1,
                externalMatchCount: preservedMatch.matchCount,
              },
            });
          }

          if (result.resolvedExpectationIds.length > 0) {
            await tx.expectedPublicationIssue.deleteMany({
              where: { specialDocumentId: { in: result.resolvedExpectationIds } },
            });
          }
          for (const { lines, expectation, candidates } of result.expected ?? []) {
            for (const line of lines) {
              await saveExpectedIssueForLine({
                tx,
                line,
                expectation,
                candidates,
              });
            }
          }
        }
        return true;
      });
      if (!saved) return { errorKey: "validationFailed" };

      revalidatePath(`/${parsedInput.locale}/dashboard`, "layout");
      if (parsedInput.documentId) {
        revalidatePath(`/${parsedInput.locale}/dashboard/documents/${parsedInput.documentId}`);
        revalidatePath(
          `/${parsedInput.locale}/dashboard/publication-issue-mappings?filter=document-unmatched&documentId=${parsedInput.documentId}`,
        );
      }

      return {
        errorKey: null,
      };
    },
    {
      schema: saveRegistrySchema,
      onInvalidInput: () => ({
        errorKey: "invalidInput",
      }),
    },
  )(input);

export const loadPublicationIssueOccurrences = async (
  input: z.input<typeof loadOccurrencesSchema>,
): Promise<LoadPublicationIssueOccurrencesResult> =>
  withAuthenticatedAction<
    z.input<typeof loadOccurrencesSchema>,
    z.infer<typeof loadOccurrencesSchema>,
    LoadPublicationIssueOccurrencesResult
  >(
    async (parsedInput) => {
      if (!isValidLocale(parsedInput.locale)) {
        return {
          errorKey: "invalidInput",
          occurrences: [],
        };
      }

      return {
        errorKey: null,
        occurrences: await getPublicationIssueOccurrences(parsedInput.publicationIssueId),
      };
    },
    {
      schema: loadOccurrencesSchema,
      onInvalidInput: () => ({
        errorKey: "invalidInput",
        occurrences: [],
      }),
    },
  )(input);

export const searchDocumentAllocationEditions = async (
  input: z.input<typeof searchExternalEditionsSchema>,
): Promise<SearchExternalEditionsResult> =>
  withAuthenticatedAction<
    z.input<typeof searchExternalEditionsSchema>,
    z.infer<typeof searchExternalEditionsSchema>,
    SearchExternalEditionsResult
  >(
    async (parsedInput) => {
      if (!isValidLocale(parsedInput.locale)) {
        return { errorKey: "invalidInput", candidates: [] };
      }

      const candidates = await searchExternalEditions(parsedInput.query ?? "");
      return {
        errorKey: null,
        candidates: candidates.map((candidate) => ({
          externalEditionId: candidate.id,
          externalEditionName: candidate.name,
        })),
      };
    },
    {
      schema: searchExternalEditionsSchema,
      onInvalidInput: () => ({ errorKey: "invalidInput", candidates: [] }),
    },
  )(input);

export const searchDocumentAllocationIssues = async (
  input: z.input<typeof searchExternalIssuesSchema>,
): Promise<SearchExternalIssuesResult> =>
  withAuthenticatedAction<
    z.input<typeof searchExternalIssuesSchema>,
    z.infer<typeof searchExternalIssuesSchema>,
    SearchExternalIssuesResult
  >(
    async (parsedInput) => {
      if (!isValidLocale(parsedInput.locale)) {
        return { errorKey: "invalidInput", candidates: [] };
      }

      const candidates = await searchExternalIssueNumbersByEdition({
        externalEditionId: parsedInput.externalEditionId,
        query: parsedInput.query,
      });
      return {
        errorKey: null,
        candidates: candidates.map((candidate) => ({
          externalIssueId: candidate.id,
          externalIssueNumber: candidate.number,
        })),
      };
    },
    {
      schema: searchExternalIssuesSchema,
      onInvalidInput: () => ({ errorKey: "invalidInput", candidates: [] }),
    },
  )(input);

export const saveDocumentLineAllocations = async (
  input: z.input<typeof saveDocumentLineAllocationsSchema>,
): Promise<SavePublicationIssueMappingRegistryResult> =>
  withAuthenticatedAction<
    z.input<typeof saveDocumentLineAllocationsSchema>,
    z.infer<typeof saveDocumentLineAllocationsSchema>,
    SavePublicationIssueMappingRegistryResult
  >(
    async (parsedInput) => {
      if (!isValidLocale(parsedInput.locale)) {
        return { errorKey: "invalidInput" };
      }

      const sourceIds = parsedInput.allocations.map((allocation) => allocation.specialDocumentId);
      if (new Set(sourceIds).size !== sourceIds.length) {
        return { errorKey: "validationFailed" };
      }

      const allocationPairs = parsedInput.allocations.flatMap((allocation) =>
        allocation.matchDetails.map(({ externalEditionId, externalIssueId }) => ({
          externalEditionId,
          externalIssueId,
        })),
      );
      const [rows, canonicalPairsByKey] = await Promise.all([
        prisma.specialDocument.findMany({
          where: { id: { in: sourceIds }, documentId: parsedInput.documentId },
          select: {
            id: true,
            quantity: true,
            vatRate: true,
            document: { select: { currency: true } },
          },
        }),
        getCanonicalExternalIssuePairs(allocationPairs),
      ]);
      if (rows.length !== parsedInput.allocations.length || !canonicalPairsByKey) {
        return { errorKey: "validationFailed" };
      }

      const rowsById = new Map(rows.map((row) => [row.id, row]));
      const payloads: Array<{
        specialDocumentId: number;
        details: Array<{
          externalEditionId: number;
          externalEditionName: string;
          externalIssueId: number;
          externalIssueNumber: string;
          quantity: Prisma.Decimal;
          unitPrice: Prisma.Decimal;
          lineBaseAmount: Prisma.Decimal;
          lineVatAmount: Prisma.Decimal;
          lineTotalAmount: Prisma.Decimal;
          currency: string;
          isPrimary: boolean;
        }>;
      }> = [];

      for (const allocation of parsedInput.allocations) {
        const row = rowsById.get(allocation.specialDocumentId);
        if (!row) {
          return { errorKey: "validationFailed" };
        }

        if (allocation.matchDetails.length === 0) {
          payloads.push({ specialDocumentId: allocation.specialDocumentId, details: [] });
          continue;
        }

        const targetKeys = new Set<string>();
        let allocatedQuantity = new Prisma.Decimal(0);
        const details = [];

        for (const [index, detail] of allocation.matchDetails.entries()) {
          let quantity: Prisma.Decimal;
          let unitPrice: Prisma.Decimal;
          try {
            quantity = new Prisma.Decimal(detail.quantity);
            unitPrice = new Prisma.Decimal(detail.unitPrice);
          } catch {
            return { errorKey: "validationFailed" };
          }
          const targetKey = `${detail.externalEditionId}:${detail.externalIssueId}`;
          const canonicalPair = canonicalPairsByKey.get(targetKey);
          if (
            !canonicalPair ||
            !quantity.isFinite() ||
            !unitPrice.isFinite() ||
            quantity.lte(0) ||
            unitPrice.lt(0) ||
            targetKeys.has(targetKey)
          ) {
            return { errorKey: "validationFailed" };
          }
          targetKeys.add(targetKey);
          allocatedQuantity = allocatedQuantity.plus(quantity);
          const amounts = calculateAllocationAmounts({
            quantity: detail.quantity,
            unitPrice: detail.unitPrice,
            vatRate: row.vatRate,
          });
          details.push({
            ...detail,
            externalEditionName: canonicalPair.externalEditionName,
            externalIssueNumber: canonicalPair.externalIssueNumber,
            quantity,
            unitPrice,
            lineBaseAmount: new Prisma.Decimal(amounts.lineBaseAmount),
            lineVatAmount: new Prisma.Decimal(amounts.lineVatAmount),
            lineTotalAmount: new Prisma.Decimal(amounts.lineTotalAmount),
            currency: row.document.currency,
            isPrimary: index === 0,
          });
        }

        if (!allocatedQuantity.equals(row.quantity)) {
          return { errorKey: "validationFailed" };
        }
        payloads.push({ specialDocumentId: allocation.specialDocumentId, details });
      }

      const saved = await runMappingTransaction(async (tx) => {
        const document = await tx.document.findUnique({
          where: { id: parsedInput.documentId },
          select: { ocrDraft: true },
        });
        if (!document || document.ocrDraft != null) return false;
        for (const payload of payloads) {
          const primary = payload.details[0];
          await tx.specialDocumentExternalMatch.deleteMany({
            where: { specialDocumentId: payload.specialDocumentId },
          });
          await tx.expectedPublicationIssue.deleteMany({
            where: { specialDocumentId: payload.specialDocumentId },
          });
          if (payload.details.length > 0) {
            await tx.specialDocumentExternalMatch.createMany({
              data: payload.details.map((detail) => ({
                specialDocumentId: payload.specialDocumentId,
                ...detail,
              })),
            });
          }
          await tx.specialDocument.update({
            where: { id: payload.specialDocumentId },
            data: {
              publicationIssueConfirmedAt: primary ? new Date() : null,
              matchedExternalEditionId: primary?.externalEditionId ?? null,
              matchedExternalIssueId: primary?.externalIssueId ?? null,
              matchedExternalIssueNumber: primary?.externalIssueNumber ?? null,
              externalMatchCount: payload.details.length,
              hasMultipleExternalMatches: payload.details.length > 1,
            },
          });
        }
        return true;
      });
      if (!saved) return { errorKey: "validationFailed" };

      revalidatePath(`/${parsedInput.locale}/dashboard`, "layout");
      revalidatePath(`/${parsedInput.locale}/dashboard/documents/${parsedInput.documentId}`);
      revalidatePath(`/${parsedInput.locale}/dashboard/publication-issue-mappings`);
      return { errorKey: null };
    },
    {
      schema: saveDocumentLineAllocationsSchema,
      onInvalidInput: () => ({ errorKey: "invalidInput" }),
    },
  )(input);
