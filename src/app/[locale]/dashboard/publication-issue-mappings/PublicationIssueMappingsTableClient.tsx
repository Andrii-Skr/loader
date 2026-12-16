"use client";

import { Plus, Save } from "lucide-react";
import { useTranslations } from "next-intl";
import { Fragment, useRef, useState, useTransition } from "react";

import { savePublicationIssueMappingRegistry } from "@/app/actions/publication-issue-mappings";
import { Button } from "@/components/ui/button";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableShell,
} from "@/components/ui/table";
import { useRouter } from "@/i18n/navigation";
import type { AppLocale } from "@/i18n/routing";
import type {
  DocumentLineAllocationDto,
  LoadPublicationIssueEditorData,
  PublicationIssueRegistryItem,
  SavePublicationIssueMappingRegistryInput,
} from "@/lib/publication-mappings/types";

import { DocumentLineAllocationsClient } from "./DocumentLineAllocationsClient";
import {
  PublicationIssueMappingEditor,
  type PublicationIssueMappingEditorHandle,
} from "./PublicationIssueMappingEditor";

type Entry = {
  editorData: LoadPublicationIssueEditorData;
  item: PublicationIssueRegistryItem;
};

export function PublicationIssueMappingsTableClient({
  allocationSaveLabel,
  documentId,
  documentLines = [],
  entries,
  locale,
  saveLabel,
  savePendingLabel,
}: {
  allocationSaveLabel: string;
  documentId?: number;
  documentLines?: DocumentLineAllocationDto[];
  entries: Entry[];
  locale: AppLocale;
  saveLabel: string;
  savePendingLabel: string;
}) {
  const t = useTranslations("PublicationMappings");
  const router = useRouter();
  const [isSavingAll, startSaveAllTransition] = useTransition();
  const [serverMessage, setServerMessage] = useState<{
    error: string | null;
    success: string | null;
  }>({
    error: null,
    success: null,
  });
  const editorRefs = useRef<Record<number, PublicationIssueMappingEditorHandle | null>>({});
  const [expandedUnparsedLineId, setExpandedUnparsedLineId] = useState<number | null>(null);
  const unparsedLines = documentLines.filter((line) => line.publicationIssueId === null);
  const saveFeedback = serverMessage.error ? (
    <p className="text-sm text-[color:var(--accent-strong)]" role="alert">
      {serverMessage.error}
    </p>
  ) : serverMessage.success ? (
    <output className="text-sm text-[color:var(--success)]">{serverMessage.success}</output>
  ) : null;

  const handleSaveAll = () => {
    startSaveAllTransition(async () => {
      try {
        setServerMessage({ error: null, success: null });

        const publicationSelections = new Map<number, Set<number>>();
        const issueMatches: SavePublicationIssueMappingRegistryInput["issueMatches"] = [];

        for (const { item } of entries) {
          const handle = editorRefs.current[item.publicationIssueId];

          if (!handle) {
            continue;
          }

          const selectionState = handle.getSelections();

          if (!selectionState) {
            continue;
          }
          const publicationSelectionSet =
            publicationSelections.get(selectionState.publicationId) ?? new Set<number>();

          for (const selectionId of selectionState.publicationSelectionIds) {
            publicationSelectionSet.add(selectionId);
          }

          publicationSelections.set(selectionState.publicationId, publicationSelectionSet);
          issueMatches.push({
            publicationIssueId: selectionState.publicationIssueId,
            documentId: documentId ?? selectionState.expectedIssueDocumentId,
            matchedIssue: selectionState.matchedIssue,
            expectedIssue: selectionState.expectedIssue,
          });
        }

        const result = await savePublicationIssueMappingRegistry({
          documentId,
          locale,
          publicationSelections: Array.from(publicationSelections.entries()).map(
            ([publicationId, selectionIds]) => ({
              publicationId,
              selectionIds: Array.from(selectionIds),
            }),
          ),
          issueMatches,
        });
        if (result.errorKey) {
          setServerMessage({ error: t(`messages.${result.errorKey}`), success: null });
          return;
        }

        setServerMessage({ error: null, success: t("messages.saved") });
        if (entries.length > 0) {
          router.refresh();
        }
      } catch {
        setServerMessage({ error: t("messages.requestFailed"), success: null });
      }
    });
  };

  return (
    <div className="grid min-w-0 gap-3 lg:gap-4">
      {entries.length > 0 ? (
        <div className="hidden lg:block">
          <SaveAllButton
            isSavingAll={isSavingAll}
            label={isSavingAll ? savePendingLabel : saveLabel}
            onClick={handleSaveAll}
          />
        </div>
      ) : null}

      {saveFeedback ? <div className="hidden lg:block">{saveFeedback}</div> : null}

      <TableShell className="max-lg:overflow-visible max-lg:rounded-[20px]">
        <Table className="max-lg:block">
          <TableHeader className="max-lg:sr-only">
            <TableRow>
              <TableHead className="w-[22%] min-w-[13rem]" scope="col">
                {t("registryTable.parsedPublication")}
              </TableHead>
              <TableHead className="w-[11%] min-w-[8rem]" scope="col">
                {t("registryTable.parsedIssueNumber")}
              </TableHead>
              <TableHead className="w-[28%] min-w-[16rem]" scope="col">
                {t("registryTable.externalPublication")}
              </TableHead>
              <TableHead className="w-[22%] min-w-[12rem]" scope="col">
                {t("registryTable.externalIssueNumber")}
              </TableHead>
              <TableHead className="w-[17%] min-w-[8.5rem] text-center" scope="col">
                {t("registryTable.actions")}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody className="max-lg:block">
            {entries.map(({ item, editorData }) => (
              <PublicationIssueMappingEditor
                allowExpectedIssue={
                  documentId !== undefined ||
                  (item.mappingDocumentId !== null && !item.fullyMatched)
                }
                allocationLines={documentLines.filter(
                  (line) => line.publicationIssueId === item.publicationIssueId,
                )}
                allocationSaveLabel={allocationSaveLabel}
                documentId={documentId ?? item.mappingDocumentId ?? undefined}
                key={item.publicationIssueId}
                editorData={editorData}
                locale={locale}
                ref={(handle) => {
                  editorRefs.current[item.publicationIssueId] = handle;
                }}
                selectedItem={item}
              />
            ))}
            {unparsedLines.map((line) => {
              const isExpanded = expandedUnparsedLineId === line.specialDocumentId;

              return (
                <Fragment key={line.specialDocumentId}>
                  <TableRow className="max-lg:grid max-lg:grid-cols-[minmax(0,1fr)_auto] max-lg:items-center max-lg:gap-x-3 max-lg:p-3">
                    <TableCell className="max-lg:min-w-0 max-lg:p-0 [overflow-wrap:anywhere]">
                      <strong>{line.description}</strong>
                    </TableCell>
                    <TableCell className="muted max-lg:col-start-1 max-lg:p-0 max-lg:text-sm">
                      {t("unparsedLine")}
                    </TableCell>
                    <TableCell className="muted max-lg:hidden">—</TableCell>
                    <TableCell className="muted max-lg:hidden">—</TableCell>
                    <TableCell className="text-center max-lg:col-start-2 max-lg:row-span-2 max-lg:row-start-1 max-lg:p-0">
                      <Button
                        aria-expanded={isExpanded}
                        aria-label={t("addRow")}
                        className="max-lg:size-11"
                        onClick={() => setExpandedUnparsedLineId(line.specialDocumentId)}
                        size="icon-sm"
                        type="button"
                        variant="outline"
                      >
                        <Plus className="size-4" />
                      </Button>
                    </TableCell>
                  </TableRow>
                  {isExpanded && documentId ? (
                    <TableRow className="max-lg:block">
                      <TableCell className="max-lg:block max-lg:p-3" colSpan={5}>
                        <DocumentLineAllocationsClient
                          documentId={documentId}
                          lines={[line]}
                          locale={locale}
                          saveLabel={allocationSaveLabel}
                        />
                      </TableCell>
                    </TableRow>
                  ) : null}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </TableShell>

      {entries.length > 0 || saveFeedback ? (
        <div className="max-lg:sticky max-lg:bottom-[max(0.5rem,env(safe-area-inset-bottom))] max-lg:z-10 max-lg:grid max-lg:gap-2 max-lg:rounded-[20px] max-lg:border max-lg:border-[color:var(--line)] max-lg:bg-[color:var(--panel-strong)] max-lg:p-2 max-lg:shadow-[var(--shadow)]">
          {saveFeedback ? <div className="px-2 lg:hidden">{saveFeedback}</div> : null}
          {entries.length > 0 ? (
            <SaveAllButton
              isSavingAll={isSavingAll}
              label={isSavingAll ? savePendingLabel : saveLabel}
              onClick={handleSaveAll}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SaveAllButton({
  isSavingAll,
  label,
  onClick,
}: {
  isSavingAll: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <div className="flex justify-end">
      <Button
        className="max-lg:h-auto max-lg:min-h-11 max-lg:w-full max-lg:whitespace-normal"
        disabled={isSavingAll}
        onClick={onClick}
        type="button"
      >
        <Save className="size-4" />
        {label}
      </Button>
    </div>
  );
}
