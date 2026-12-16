"use client";

import { ChevronUp, Hourglass, PencilLine, Plus, Trash2 } from "lucide-react";
import { useTranslations } from "next-intl";
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useTransition,
} from "react";

import {
  loadPublicationIssueOccurrences,
  searchIssueNumberMappingCandidates,
  searchPublicationMappingCandidates,
} from "@/app/actions/publication-issue-mappings";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { TableCell, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Link } from "@/i18n/navigation";
import type { AppLocale } from "@/i18n/routing";
import {
  applyInitialIssueSuggestions,
  buildSavedMappingRows,
  collectSelectionIdsFromRows,
  createDraftMappingRow,
  getRowExternalEditionId,
  pickInitialIssueCandidate,
  pickInitialPublicationCandidate,
  toIssueDraftSelection,
} from "@/lib/publication-mappings/editor";
import {
  getOccurrenceDocumentLabel,
  getOccurrenceRawText,
} from "@/lib/publication-mappings/tooltip";
import type {
  DocumentLineAllocationDto,
  ExpectedIssueSuggestion,
  IssueNumberCandidateDto,
  LoadPublicationIssueEditorData,
  PublicationCandidateDto,
  PublicationIssueDocumentOccurrence,
  PublicationIssueMappingRow,
  PublicationIssueRegistryItem,
  ReceiptIssueCandidate,
  SavePublicationIssueMappingRegistryInput,
} from "@/lib/publication-mappings/types";
import { cn } from "@/lib/utils";

import { DocumentLineAllocationsClient } from "./DocumentLineAllocationsClient";
import { ExpectedIssueNumberEditor } from "./ExpectedIssueNumberEditor";

const mobileMappingRow =
  "max-lg:grid max-lg:grid-cols-[minmax(0,1fr)_auto_auto] max-lg:items-center max-lg:gap-3 max-lg:p-3";
const mobileParsedPublicationCell =
  "max-lg:col-start-1 max-lg:row-start-1 max-lg:min-w-0 max-lg:p-0";
const mobileParsedIssueCell = "max-lg:col-start-2 max-lg:row-start-1 max-lg:max-w-28 max-lg:p-0";
const mobileMappingField = "max-lg:col-span-full max-lg:min-w-0 max-lg:p-0";
const mobileMappingActions = "max-lg:col-start-3 max-lg:row-start-1 max-lg:w-auto max-lg:p-0";

export type PublicationIssueMappingEditorHandle = {
  getSelections: () => {
    publicationIssueId: number;
    publicationId: number;
    matchedIssue: {
      externalEditionId: number;
      externalEditionName: string;
      externalIssueId: number;
      externalIssueNumber: string;
    } | null;
    expectedIssue?: SavePublicationIssueMappingRegistryInput["issueMatches"][number]["expectedIssue"];
    expectedIssueDocumentId?: number;
    publicationSelectionIds: number[];
  } | null;
};

const toPublicationOption = (candidate: PublicationCandidateDto): ComboboxOption => ({
  value: candidate.externalEditionId,
  label: candidate.externalEditionName,
  score: candidate.score,
});

const toIssueNumberOption = (candidate: IssueNumberCandidateDto): ComboboxOption => ({
  value: candidate.externalIssueId,
  label: candidate.externalIssueNumber,
  score: candidate.score,
});

const buildInitialRows = ({
  autoSelectedPublicationCandidateId,
  initialIssueNumberCandidatesByEditionId,
  publicationCandidates,
  selectedItem,
}: {
  autoSelectedPublicationCandidateId: number | null;
  initialIssueNumberCandidatesByEditionId: Record<number, IssueNumberCandidateDto[]>;
  publicationCandidates: PublicationCandidateDto[];
  selectedItem: PublicationIssueRegistryItem;
}): PublicationIssueMappingRow[] => {
  const initialPublicationCandidate =
    selectedItem.expectedIssue ??
    publicationCandidates.find(
      (candidate) => candidate.externalEditionId === autoSelectedPublicationCandidateId,
    ) ??
    pickInitialPublicationCandidate(publicationCandidates);
  const savedRows = buildSavedMappingRows({
    parsedPublicationName: selectedItem.publicationName,
    parsedIssueNumber: selectedItem.parsedIssueNumber,
    publicationMappings: selectedItem.publicationMappings,
  });
  const savedIssueMatch = selectedItem.savedDocumentIssueMatch;

  if (savedRows.length === 0) {
    const initialIssueNumberCandidate = initialPublicationCandidate
      ? pickInitialIssueCandidate(
          initialIssueNumberCandidatesByEditionId[initialPublicationCandidate.externalEditionId] ??
            [],
        )
      : null;
    const savedIssueSelection =
      savedIssueMatch &&
      savedIssueMatch.externalEditionId === initialPublicationCandidate?.externalEditionId
        ? toIssueDraftSelection(savedIssueMatch)
        : null;

    return [
      {
        ...createDraftMappingRow({
          parsedPublicationName: selectedItem.publicationName,
          parsedIssueNumber: selectedItem.parsedIssueNumber,
          rowId: `base-${selectedItem.publicationIssueId}`,
        }),
        draftPublicationSelection: initialPublicationCandidate
          ? {
              externalEditionId: initialPublicationCandidate.externalEditionId,
              externalEditionName: initialPublicationCandidate.externalEditionName,
            }
          : null,
        draftIssueSelection:
          savedIssueSelection ??
          (initialIssueNumberCandidate ? toIssueDraftSelection(initialIssueNumberCandidate) : null),
      },
    ];
  }

  return savedRows.map((row) => ({
    ...row,
    draftPublicationSelection:
      row.savedPublicationMapping === null && initialPublicationCandidate
        ? {
            externalEditionId: initialPublicationCandidate.externalEditionId,
            externalEditionName: initialPublicationCandidate.externalEditionName,
          }
        : null,
    draftIssueSelection:
      row.savedPublicationMapping !== null
        ? savedIssueMatch &&
          savedIssueMatch.externalEditionId === row.savedPublicationMapping.externalEditionId
          ? toIssueDraftSelection(savedIssueMatch)
          : (() => {
              const initialIssueNumberCandidate = pickInitialIssueCandidate(
                initialIssueNumberCandidatesByEditionId[
                  row.savedPublicationMapping.externalEditionId
                ] ?? [],
              );

              return initialIssueNumberCandidate
                ? toIssueDraftSelection(initialIssueNumberCandidate)
                : null;
            })()
        : initialPublicationCandidate
          ? (() => {
              const initialIssueNumberCandidate = pickInitialIssueCandidate(
                initialIssueNumberCandidatesByEditionId[
                  initialPublicationCandidate.externalEditionId
                ] ?? [],
              );

              if (initialIssueNumberCandidate) {
                return toIssueDraftSelection(initialIssueNumberCandidate);
              }

              return savedIssueMatch &&
                savedIssueMatch.externalEditionId === initialPublicationCandidate.externalEditionId
                ? toIssueDraftSelection(savedIssueMatch)
                : null;
            })()
          : row.draftIssueSelection,
  }));
};

const buildEditorRows = (
  editorData: LoadPublicationIssueEditorData,
  selectedItem: PublicationIssueRegistryItem,
) => {
  const rows = buildInitialRows({ ...editorData, selectedItem });
  const expected = selectedItem.expectedIssue;
  if (
    expected &&
    !rows.some((row) => getRowExternalEditionId(row) === expected.externalEditionId)
  ) {
    rows.push({
      ...createDraftMappingRow({
        parsedPublicationName: selectedItem.publicationName,
        parsedIssueNumber: selectedItem.parsedIssueNumber,
        rowId: `expected-${selectedItem.publicationIssueId}`,
      }),
      draftPublicationSelection: {
        externalEditionId: expected.externalEditionId,
        externalEditionName: expected.externalEditionName,
      },
    });
  }

  return applyInitialIssueSuggestions(
    rows,
    editorData.initialIssueSuggestionsByEditionId,
    expected,
  );
};

export const PublicationIssueMappingEditor = forwardRef<
  PublicationIssueMappingEditorHandle,
  {
    allowExpectedIssue: boolean;
    allocationSaveLabel: string;
    editorData: LoadPublicationIssueEditorData;
    documentId?: number;
    allocationLines?: DocumentLineAllocationDto[];
    locale: AppLocale;
    selectedItem: PublicationIssueRegistryItem;
  }
>(function PublicationIssueMappingEditor(
  {
    allowExpectedIssue,
    allocationLines = [],
    allocationSaveLabel,
    documentId,
    editorData,
    locale,
    selectedItem,
  },
  ref,
) {
  const t = useTranslations("PublicationMappings");
  const [serverMessage, setServerMessage] = useState<string | null>(null);
  const [isAllocationExpanded, setIsAllocationExpanded] = useState(false);
  const [dismissExpectedIssue, setDismissExpectedIssue] = useState(false);
  const draftRowCounterRef = useRef(0);
  const issueSelectionRevision = useRef(0);
  const [issueNumberCandidatesByEditionId, setIssueNumberCandidatesByEditionId] = useState<
    Record<number, IssueNumberCandidateDto[]>
  >(() => editorData.initialIssueNumberCandidatesByEditionId);
  const [issueSuggestionsByEditionId, setIssueSuggestionsByEditionId] = useState<
    Record<number, ExpectedIssueSuggestion>
  >(() => editorData.initialIssueSuggestionsByEditionId ?? {});
  const [rows, setRows] = useState<PublicationIssueMappingRow[]>(() =>
    buildEditorRows(editorData, selectedItem),
  );

  const publicationOptions = useMemo(
    () => editorData.publicationCandidates.map(toPublicationOption),
    [editorData.publicationCandidates],
  );
  useEffect(() => {
    draftRowCounterRef.current = 0;
    issueSelectionRevision.current += 1;
    setIssueNumberCandidatesByEditionId(editorData.initialIssueNumberCandidatesByEditionId);
    setIssueSuggestionsByEditionId(editorData.initialIssueSuggestionsByEditionId ?? {});
    setRows(buildEditorRows(editorData, selectedItem));
    setDismissExpectedIssue(false);
    setServerMessage(null);
    setIsAllocationExpanded(false);
  }, [editorData, selectedItem]);

  const updateRow = (
    rowId: string,
    updater: (row: PublicationIssueMappingRow) => PublicationIssueMappingRow,
  ) => {
    setRows((currentRows) => currentRows.map((row) => (row.rowId === rowId ? updater(row) : row)));
  };

  const loadIssueNumberOptions = async ({
    externalEditionId,
    query,
  }: {
    externalEditionId: number;
    query?: string;
  }) => {
    const result = await searchIssueNumberMappingCandidates({
      publicationIssueId: selectedItem.publicationIssueId,
      documentId,
      locale,
      externalEditionId,
      query,
      includeExpected: allowExpectedIssue && !query?.trim(),
    });

    if (result.errorKey) {
      setServerMessage(t(`messages.${result.errorKey}`));
      return { candidates: [], suggestion: undefined };
    }

    setServerMessage(null);
    if (!query?.trim()) {
      setIssueNumberCandidatesByEditionId((current) => ({
        ...current,
        [externalEditionId]: result.candidates,
      }));
      const { suggestion } = result;
      if (suggestion) {
        setIssueSuggestionsByEditionId((current) => ({
          ...current,
          [externalEditionId]: suggestion,
        }));
      }
    }

    return result;
  };

  const appendDraftRow = () => {
    draftRowCounterRef.current += 1;
    setRows((currentRows) => [
      ...currentRows,
      createDraftMappingRow({
        parsedPublicationName: selectedItem.publicationName,
        parsedIssueNumber: selectedItem.parsedIssueNumber,
        rowId: `draft-${selectedItem.publicationIssueId}-${draftRowCounterRef.current}`,
      }),
    ]);
  };

  const handleAddRow = () => {
    if (documentId && allocationLines.length > 0) {
      setIsAllocationExpanded(true);
      return;
    }

    appendDraftRow();
  };

  const removeDraftRow = (rowId: string) => {
    setRows((currentRows) => currentRows.filter((row) => row.rowId !== rowId));
  };

  const getExcludedPublicationIds = (rowId: string) =>
    new Set(
      rows.flatMap((row) => {
        if (row.rowId === rowId) {
          return [];
        }

        return [
          row.savedPublicationMapping?.externalEditionId,
          row.draftPublicationSelection?.externalEditionId,
        ].filter((value): value is number => Number.isInteger(value));
      }),
    );

  const getExcludedIssueNumberIds = (rowId: string) =>
    new Set(
      rows.flatMap((row) => {
        if (row.rowId === rowId) {
          return [];
        }

        return [row.draftIssueSelection?.externalIssueId].filter((value): value is number =>
          Number.isInteger(value),
        );
      }),
    );

  useImperativeHandle(
    ref,
    () => ({
      getSelections: () => {
        if (isAllocationExpanded) {
          return null;
        }

        const { publicationSelectionIds } = collectSelectionIdsFromRows(rows);
        const selectedIssueRow =
          rows.find(
            (row) => row.draftIssueSelection !== null && getRowExternalEditionId(row) !== null,
          ) ?? null;

        const expectedRow = rows.find((row) => row.draftExpectedIssue);
        const expectedEditionId = expectedRow ? getRowExternalEditionId(expectedRow) : null;
        const draftExpectedIssue = expectedRow?.draftExpectedIssue;
        const canSaveExpectedIssue = allowExpectedIssue && !selectedIssueRow;
        let expectedIssue: SavePublicationIssueMappingRegistryInput["issueMatches"][number]["expectedIssue"];
        let expectedIssueDocumentId: number | undefined;
        if (canSaveExpectedIssue && expectedEditionId !== null && draftExpectedIssue) {
          if ("templateIssueId" in draftExpectedIssue) {
            expectedIssue = {
              externalEditionId: expectedEditionId,
              templateIssueId: draftExpectedIssue.templateIssueId,
            };
          } else {
            expectedIssue = {
              externalEditionId: expectedEditionId,
              manualIssueNumber: draftExpectedIssue.expectedIssueNumber,
            };
            expectedIssueDocumentId = documentId;
          }
        } else if (canSaveExpectedIssue && dismissExpectedIssue) {
          expectedIssue = null;
          expectedIssueDocumentId = documentId;
        }

        return {
          publicationIssueId: selectedItem.publicationIssueId,
          publicationId: selectedItem.publicationId,
          matchedIssue:
            documentId && selectedIssueRow?.draftIssueSelection
              ? {
                  externalEditionId: getRowExternalEditionId(selectedIssueRow) as number,
                  externalEditionName:
                    selectedIssueRow.savedPublicationMapping?.externalEditionName ??
                    selectedIssueRow.draftPublicationSelection?.externalEditionName ??
                    "",
                  externalIssueId: selectedIssueRow.draftIssueSelection.externalIssueId,
                  externalIssueNumber: selectedIssueRow.draftIssueSelection.externalIssueNumber,
                }
              : null,
          expectedIssue,
          expectedIssueDocumentId,
          publicationSelectionIds,
        };
      },
    }),
    [
      allowExpectedIssue,
      dismissExpectedIssue,
      documentId,
      isAllocationExpanded,
      rows,
      selectedItem.publicationId,
      selectedItem.publicationIssueId,
    ],
  );

  const renderPublicationCell = (row: PublicationIssueMappingRow) => {
    if (row.savedPublicationMapping) {
      return (
        <LockedValueCell
          label={row.savedPublicationMapping.externalEditionName}
          onRemove={() =>
            updateRow(row.rowId, (currentRow) => ({
              ...currentRow,
              savedPublicationMapping: null,
            }))
          }
          removeLabel={t("removePublication")}
        />
      );
    }

    return (
      <Combobox
        contentClassName="w-[min(34rem,max(18rem,var(--radix-popover-trigger-width)))] max-w-[var(--radix-popover-content-available-width)] lg:w-[min(34rem,max(28rem,var(--radix-popover-trigger-width)))]"
        excludedValues={getExcludedPublicationIds(row.rowId)}
        initialOptions={publicationOptions}
        messages={{
          clear: t("clearSelection"),
          empty: t("emptyPublicationCandidates"),
          searching: t("searchPending"),
          searchPlaceholder: t("publicationSearchPlaceholder"),
        }}
        onSearch={async (query) => {
          const result = await searchPublicationMappingCandidates({
            publicationIssueId: selectedItem.publicationIssueId,
            locale,
            query,
          });

          if (result.errorKey) {
            setServerMessage(t(`messages.${result.errorKey}`));
            return [];
          }

          return result.candidates.map(toPublicationOption);
        }}
        onSelect={async (option) => {
          const revision = ++issueSelectionRevision.current;
          const nextPublicationSelection = option
            ? {
                externalEditionId: option.value,
                externalEditionName: option.label,
              }
            : null;

          updateRow(row.rowId, (currentRow) => ({
            ...currentRow,
            draftPublicationSelection: nextPublicationSelection,
            draftIssueSelection: null,
            draftExpectedIssue: null,
            expectedEditionOnly: false,
          }));
          if (!nextPublicationSelection || !documentId) return;

          const { externalEditionId } = nextPublicationSelection;
          const cachedCandidates = issueNumberCandidatesByEditionId[externalEditionId];
          const cachedSuggestion = issueSuggestionsByEditionId[externalEditionId];
          const { candidates, suggestion } =
            cachedCandidates && (cachedSuggestion || pickInitialIssueCandidate(cachedCandidates))
              ? { candidates: cachedCandidates, suggestion: cachedSuggestion }
              : await loadIssueNumberOptions({ externalEditionId });
          if (!allowExpectedIssue || issueSelectionRevision.current !== revision) return;
          const candidate = pickInitialIssueCandidate(candidates);
          const preview =
            !dismissExpectedIssue && !candidate && suggestion?.kind === "expected"
              ? suggestion.preview
              : null;
          if (!candidate && !preview) return;

          setRows((currentRows) => {
            const currentRow = currentRows.find((entry) => entry.rowId === row.rowId);
            if (
              !currentRow ||
              getRowExternalEditionId(currentRow) !== externalEditionId ||
              currentRow.draftIssueSelection
            )
              return currentRows;
            return currentRows.map((entry) => ({
              ...entry,
              draftIssueSelection:
                entry === currentRow && candidate ? toIssueDraftSelection(candidate) : null,
              draftExpectedIssue: entry === currentRow ? preview : null,
            }));
          });
        }}
        placeholder={t("publicationComboboxPlaceholder")}
        selectedOption={
          row.draftPublicationSelection
            ? {
                value: row.draftPublicationSelection.externalEditionId,
                label: row.draftPublicationSelection.externalEditionName,
              }
            : null
        }
        widthClassName="min-w-0 lg:min-w-[16rem]"
      />
    );
  };

  const selectActualIssue = (rowId: string, selection: ReceiptIssueCandidate | null) => {
    issueSelectionRevision.current += 1;
    setRows((currentRows) =>
      currentRows.map((currentRow) => {
        if (currentRow.rowId === rowId) {
          return { ...currentRow, draftIssueSelection: selection, draftExpectedIssue: null };
        }
        return selection
          ? { ...currentRow, draftIssueSelection: null, draftExpectedIssue: null }
          : currentRow;
      }),
    );
  };

  const hasActualIssueSelection = rows.some((row) => row.draftIssueSelection);
  const hasManualExpectedIssue = rows.some(
    (row) => row.draftExpectedIssue && !("templateIssueId" in row.draftExpectedIssue),
  );

  const setExpectedIssueNumber = (rowId: string, number: string | null) => {
    issueSelectionRevision.current += 1;
    setDismissExpectedIssue(number === null);
    setRows((currentRows) =>
      currentRows.map((row) => ({
        ...row,
        draftIssueSelection: null,
        draftExpectedIssue: row.rowId === rowId && number ? { expectedIssueNumber: number } : null,
      })),
    );
  };

  const renderIssueNumberCell = (row: PublicationIssueMappingRow) => {
    const externalEditionId = getRowExternalEditionId(row);
    const candidates =
      externalEditionId === null ? [] : (issueNumberCandidatesByEditionId[externalEditionId] ?? []);
    const suggestion =
      externalEditionId === null ? undefined : issueSuggestionsByEditionId[externalEditionId];
    const savedExpectedIssue =
      !dismissExpectedIssue &&
      !hasManualExpectedIssue &&
      selectedItem.expectedIssue?.externalEditionId === externalEditionId
        ? selectedItem.expectedIssue
        : undefined;
    const expectedIssueNumber =
      row.draftExpectedIssue?.expectedIssueNumber ?? savedExpectedIssue?.expectedIssueNumber;
    const receiptStatus = row.draftExpectedIssue
      ? { label: t("receipt.preview"), icon: <PencilLine className="size-3.5" /> }
      : savedExpectedIssue &&
          !row.draftIssueSelection &&
          savedExpectedIssue.receiptCandidates.length === 0
        ? { label: t("receipt.waiting"), icon: <Hourglass className="size-3.5" /> }
        : undefined;
    const receivedCandidates = suggestion?.kind === "received" ? suggestion.candidates : [];
    const issueNumberOptions = [
      ...candidates.map(toIssueNumberOption),
      ...receivedCandidates
        .filter(
          (receipt) =>
            !candidates.some((candidate) => candidate.externalIssueId === receipt.externalIssueId),
        )
        .map((receipt) => ({
          value: receipt.externalIssueId,
          label: receipt.externalIssueNumber,
        })),
    ];

    return (
      <div className="grid min-w-0 gap-1.5">
        <div className="flex min-w-0 items-center gap-1">
          <Combobox
            contentClassName="w-[min(30rem,max(18rem,var(--radix-popover-trigger-width)))] max-w-[var(--radix-popover-content-available-width)] lg:w-[min(30rem,max(26rem,var(--radix-popover-trigger-width)))]"
            disabled={externalEditionId === null || Boolean(savedExpectedIssue?.reviewDocumentId)}
            excludedValues={getExcludedIssueNumberIds(row.rowId)}
            initialOptions={issueNumberOptions}
            messages={{
              clear: t("clearSelection"),
              empty: t("emptyIssueNumberCandidates"),
              searching: t("searchPending"),
              searchPlaceholder: t("issueNumberSearchPlaceholder"),
            }}
            normalizedClientFilter
            onSearch={async (query) => {
              if (externalEditionId === null) {
                return [];
              }

              const { candidates } = await loadIssueNumberOptions({
                externalEditionId,
                query,
              });

              return candidates.map(toIssueNumberOption);
            }}
            onSelect={(option) =>
              selectActualIssue(
                row.rowId,
                option
                  ? {
                      externalIssueId: option.value,
                      externalIssueNumber: option.label,
                    }
                  : null,
              )
            }
            placeholder={expectedIssueNumber ?? t("issueNumberComboboxPlaceholder")}
            selectedOption={
              row.draftIssueSelection
                ? {
                    value: row.draftIssueSelection.externalIssueId,
                    label: row.draftIssueSelection.externalIssueNumber,
                  }
                : null
            }
            status={receiptStatus}
            widthClassName="min-w-0 flex-1"
          />
          {allowExpectedIssue &&
          externalEditionId !== null &&
          (!selectedItem.hasConfirmedDocumentMatch || selectedItem.expectedIssue) &&
          !hasActualIssueSelection &&
          !selectedItem.expectedIssue?.reviewDocumentId ? (
            <ExpectedIssueNumberEditor
              number={expectedIssueNumber}
              onChange={(number) => setExpectedIssueNumber(row.rowId, number)}
            />
          ) : null}
        </div>
        {savedExpectedIssue?.receiptCandidates.length ? (
          <div className="grid min-w-0 gap-1.5 text-sm [overflow-wrap:anywhere]">
            <Badge className="w-fit">{t("receipt.review")}</Badge>
            <p>{t("receipt.expected", { number: savedExpectedIssue.expectedIssueNumber })}</p>
            <p className="font-medium">{t("receipt.received")}</p>
            {savedExpectedIssue.receiptCandidates.map((receipt) => {
              const label =
                savedExpectedIssue.receiptCandidates.length > 1
                  ? t("receipt.numberWithCode", {
                      number: receipt.externalIssueNumber,
                      code: receipt.externalIssueId,
                    })
                  : receipt.externalIssueNumber;
              return savedExpectedIssue.reviewDocumentId ? (
                <p key={receipt.externalIssueId}>{label}</p>
              ) : (
                <Button
                  key={receipt.externalIssueId}
                  type="button"
                  size="sm"
                  className="max-lg:h-auto max-lg:min-h-11 max-lg:justify-start max-lg:py-2 max-lg:text-left max-lg:whitespace-normal"
                  variant={
                    row.draftIssueSelection?.externalIssueId === receipt.externalIssueId
                      ? "default"
                      : "outline"
                  }
                  aria-pressed={
                    row.draftIssueSelection?.externalIssueId === receipt.externalIssueId
                  }
                  onClick={() => selectActualIssue(row.rowId, receipt)}
                >
                  {label}
                </Button>
              );
            })}
          </div>
        ) : null}
        {savedExpectedIssue?.reviewDocumentId ? (
          <Link
            className="w-fit underline underline-offset-4 max-lg:flex max-lg:min-h-11 max-lg:items-center"
            href={{
              pathname: "/dashboard/publication-issue-mappings",
              query: {
                filter: "document-unmatched",
                documentId: savedExpectedIssue.reviewDocumentId,
              },
              hash: `publication-issue-${selectedItem.publicationIssueId}`,
            }}
            locale={locale}
          >
            {t("receipt.openDocument")}
          </Link>
        ) : null}
        {!row.draftIssueSelection &&
        !expectedIssueNumber &&
        !dismissExpectedIssue &&
        suggestion?.kind === "unavailable" ? (
          <p className="muted text-sm">{t("receipt.templateUnavailable")}</p>
        ) : null}
      </div>
    );
  };

  return (
    <>
      {isAllocationExpanded ? (
        <TableRow
          className={mobileMappingRow}
          id={`publication-issue-${selectedItem.publicationIssueId}`}
        >
          <TableCell className={mobileParsedPublicationCell}>
            <ParsedValuePopover
              label={selectedItem.publicationName}
              locale={locale}
              publicationIssueId={selectedItem.publicationIssueId}
              occurrences={selectedItem.documentOccurrences}
              occurrenceCount={selectedItem.documentOccurrenceCount}
            />
          </TableCell>
          <TableCell className={mobileParsedIssueCell}>
            <ParsedValuePopover
              label={selectedItem.parsedIssueNumber}
              locale={locale}
              publicationIssueId={selectedItem.publicationIssueId}
              occurrences={selectedItem.documentOccurrences}
              occurrenceCount={selectedItem.documentOccurrenceCount}
            />
          </TableCell>
          <TableCell className={cn("muted", mobileMappingField)} colSpan={2}>
            {t("allocationMode")}
          </TableCell>
          <TableCell className={cn("text-center", mobileMappingActions)}>
            <Button
              aria-expanded={true}
              aria-label={t("collapseAllocation")}
              className="max-lg:size-11"
              onClick={() => setIsAllocationExpanded(false)}
              size="icon-sm"
              type="button"
              variant="outline"
            >
              <ChevronUp className="size-4" />
            </Button>
          </TableCell>
        </TableRow>
      ) : (
        rows.map((row, index) => (
          <TableRow
            className={mobileMappingRow}
            key={row.rowId}
            id={index === 0 ? `publication-issue-${selectedItem.publicationIssueId}` : undefined}
          >
            <TableCell className={cn(mobileParsedPublicationCell, index > 0 && "max-lg:hidden")}>
              {index === 0 ? (
                <ParsedValuePopover
                  label={selectedItem.publicationName}
                  locale={locale}
                  publicationIssueId={selectedItem.publicationIssueId}
                  occurrences={selectedItem.documentOccurrences}
                  occurrenceCount={selectedItem.documentOccurrenceCount}
                />
              ) : null}
            </TableCell>
            <TableCell className={cn(mobileParsedIssueCell, index > 0 && "max-lg:hidden")}>
              {index === 0 ? (
                <ParsedValuePopover
                  label={selectedItem.parsedIssueNumber}
                  locale={locale}
                  publicationIssueId={selectedItem.publicationIssueId}
                  occurrences={selectedItem.documentOccurrences}
                  occurrenceCount={selectedItem.documentOccurrenceCount}
                />
              ) : null}
            </TableCell>
            <TableCell className={mobileMappingField}>
              <span
                className="mb-1 block text-xs font-medium text-[color:var(--ink-soft)] lg:hidden"
                aria-hidden="true"
              >
                {t("registryTable.externalPublication")}
              </span>
              {renderPublicationCell(row)}
            </TableCell>
            <TableCell className={mobileMappingField}>
              <span
                className="mb-1 block text-xs font-medium text-[color:var(--ink-soft)] lg:hidden"
                aria-hidden="true"
              >
                {t("registryTable.externalIssueNumber")}
              </span>
              {documentId ? renderIssueNumberCell(row) : <span className="muted">—</span>}
            </TableCell>
            <TableCell
              className={cn(
                "w-[7.5rem] text-center align-middle",
                mobileMappingActions,
                index > 0 && row.kind !== "draft" && "max-lg:hidden",
              )}
            >
              {index === 0 ? (
                <div className="flex justify-center">
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          aria-expanded={
                            documentId && allocationLines.length > 0 ? false : undefined
                          }
                          aria-label={t("addRow")}
                          className="max-lg:size-11"
                          onClick={handleAddRow}
                          size="icon-sm"
                          type="button"
                          variant="outline"
                        >
                          <Plus className="size-4" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>
                        <span>{t("addRow")}</span>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
              ) : row.kind === "draft" && !row.expectedEditionOnly ? (
                <div className="flex justify-center">
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Button
                          aria-label={t("removeRow")}
                          className="max-lg:size-11"
                          onClick={() => removeDraftRow(row.rowId)}
                          size="icon-sm"
                          type="button"
                          variant="ghost"
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      </TooltipTrigger>
                      <TooltipContent>
                        <span>{t("removeRow")}</span>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
              ) : (
                <span />
              )}
            </TableCell>
          </TableRow>
        ))
      )}
      {serverMessage ? (
        <TableRow className="max-lg:block">
          <TableCell className="max-lg:block max-lg:p-3" colSpan={5}>
            <p className="text-sm text-[color:var(--accent-strong)]" role="alert">
              {serverMessage}
            </p>
          </TableCell>
        </TableRow>
      ) : null}
      {isAllocationExpanded && documentId ? (
        <TableRow className="max-lg:block">
          <TableCell className="max-lg:block max-lg:p-3" colSpan={5}>
            <DocumentLineAllocationsClient
              documentId={documentId}
              lines={allocationLines}
              locale={locale}
              saveLabel={allocationSaveLabel}
            />
          </TableCell>
        </TableRow>
      ) : null}
    </>
  );
});

function ParsedValuePopover({
  label,
  locale,
  publicationIssueId,
  occurrences,
  occurrenceCount,
}: {
  label: string;
  locale: AppLocale;
  publicationIssueId: number;
  occurrences: PublicationIssueDocumentOccurrence[];
  occurrenceCount: number;
}) {
  const t = useTranslations("PublicationMappings");
  const [isLoadingAll, startLoadingAllTransition] = useTransition();
  const [allOccurrences, setAllOccurrences] = useState(occurrences);
  const [loadErrorKey, setLoadErrorKey] = useState<string | null>(null);
  const hiddenOccurrenceCount = Math.max(occurrenceCount - allOccurrences.length, 0);

  useEffect(() => {
    setAllOccurrences(occurrences);
    setLoadErrorKey(null);
  }, [occurrences]);

  const handleLoadAll = () => {
    startLoadingAllTransition(async () => {
      try {
        setLoadErrorKey(null);

        const result = await loadPublicationIssueOccurrences({
          locale,
          publicationIssueId,
        });

        if (result.errorKey) {
          setLoadErrorKey(result.errorKey);
          return;
        }

        setAllOccurrences(result.occurrences);
      } catch {
        setLoadErrorKey("requestFailed");
      }
    });
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          className="max-w-full cursor-help text-left underline decoration-dotted underline-offset-3 [overflow-wrap:anywhere] max-lg:min-h-10"
          type="button"
        >
          {label}
        </button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={t("tooltip.title")}
        className="max-h-[min(26rem,var(--radix-popover-content-available-height))] w-[min(32rem,var(--radix-popover-content-available-width))] overflow-y-auto p-3"
      >
        <div className="grid gap-3">
          <div className="grid gap-1">
            <span className="text-[0.7rem] font-semibold uppercase tracking-[0.08em] text-[color:var(--ink-soft)]">
              {t("tooltip.title")}
            </span>
            <span className="text-sm [overflow-wrap:anywhere]">{label}</span>
          </div>
          <div className="grid gap-2">
            {allOccurrences.map((occurrence, index) => (
              <div
                className="grid gap-1 rounded-[12px] border border-[color:var(--line)] bg-[color:var(--panel)] px-3 py-2"
                key={`${occurrence.sourceFileName}-${occurrence.documentNumber ?? "no-doc"}-${index}`}
              >
                <span className="text-[0.7rem] font-semibold uppercase tracking-[0.08em] text-[color:var(--ink-soft)]">
                  {t("tooltip.documentNumberLabel")}
                </span>
                <span className="text-sm font-medium">
                  {getOccurrenceDocumentLabel(occurrence)}
                </span>
                <span className="text-[0.7rem] font-semibold uppercase tracking-[0.08em] text-[color:var(--ink-soft)]">
                  {t("tooltip.rawDataLabel")}
                </span>
                <span className="whitespace-pre-wrap break-words text-sm">
                  {getOccurrenceRawText(occurrence)}
                </span>
              </div>
            ))}
            {hiddenOccurrenceCount > 0 ? (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-xs font-medium text-[color:var(--ink-soft)]">
                  {t("tooltip.occurrenceSummary", {
                    shown: allOccurrences.length,
                    total: occurrenceCount,
                  })}
                </span>
                <Button
                  className="h-7 max-lg:h-auto max-lg:min-h-10 max-lg:whitespace-normal"
                  disabled={isLoadingAll}
                  onClick={handleLoadAll}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {isLoadingAll ? t("tooltip.loadMorePending") : t("tooltip.loadMore")}
                </Button>
              </div>
            ) : null}
            {loadErrorKey ? (
              <span className="text-xs text-[color:var(--accent-strong)]">
                {t(`messages.${loadErrorKey}`)}
              </span>
            ) : null}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function LockedValueCell({
  label,
  onRemove,
  removeLabel,
}: {
  label: string;
  onRemove: () => void;
  removeLabel: string;
}) {
  return (
    <div className="flex min-h-11 items-start justify-between gap-3 rounded-[18px] border border-[color:var(--line)] bg-[color:var(--panel-strong)] px-3 py-2">
      <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              aria-label={removeLabel}
              className="max-lg:size-9"
              onClick={onRemove}
              size="icon-xs"
              type="button"
              variant="ghost"
            >
              <Trash2 className="size-3.5" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>
            <span>{removeLabel}</span>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    </div>
  );
}
