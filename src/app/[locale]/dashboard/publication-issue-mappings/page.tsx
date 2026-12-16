import { getTranslations, setRequestLocale } from "next-intl/server";
import { z } from "zod";

import { auth } from "@/auth";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Link, redirect } from "@/i18n/navigation";
import { type AppLocale, routing } from "@/i18n/routing";
import { enrichCollectionLine } from "@/lib/publication-mappings/collection-presets-service";
import { pickInitialPublicationCandidate } from "@/lib/publication-mappings/editor";
import {
  getDocumentLineAllocations,
  getPublicationIssueRegistry,
} from "@/lib/publication-mappings/queries";
import {
  getInitialIssueNumberOptions,
  searchIssueNumberCandidates,
  searchPublicationCandidates,
} from "@/lib/publication-mappings/service";
import type { PublicationIssueRegistryFilter } from "@/lib/publication-mappings/types";

import { PublicationIssueMappingsTableClient } from "./PublicationIssueMappingsTableClient";

const searchParamsSchema = z.object({
  filter: z.enum(["all", "matched", "unmatched", "document-unmatched"]).optional(),
  documentId: z.coerce.number().int().positive().optional(),
});

const baseFilterValues: PublicationIssueRegistryFilter[] = ["all", "matched", "unmatched"];

export default async function PublicationIssueMappingsPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { locale: rawLocale } = await params;
  const locale = routing.locales.includes(rawLocale as AppLocale)
    ? (rawLocale as AppLocale)
    : routing.defaultLocale;
  setRequestLocale(locale);

  const session = await auth();

  if (!session?.user) {
    redirect({ href: "/login", locale });
  }

  const parsedSearchParams = searchParamsSchema.safeParse(await searchParams);
  const documentId = parsedSearchParams.success ? parsedSearchParams.data.documentId : undefined;
  // In document mode this screen is a resolution queue. Keep completed pairs out of it
  // after a document-level mapping save refreshes the page.
  const filter = parsedSearchParams.success
    ? (parsedSearchParams.data.filter ?? (documentId ? "document-unmatched" : "all"))
    : "all";
  const filterValues = documentId
    ? [...baseFilterValues, "document-unmatched" as const]
    : baseFilterValues;

  const [registry, documentLines, t, common] = await Promise.all([
    getPublicationIssueRegistry(filter, documentId),
    documentId
      ? getDocumentLineAllocations(documentId).then((lines) =>
          Promise.all(lines.map((line) => enrichCollectionLine(line))),
        )
      : Promise.resolve([]),
    getTranslations({ locale, namespace: "PublicationMappings" }),
    getTranslations({ locale, namespace: "Common" }),
  ]);
  const editorEntries = await Promise.all(
    registry.map(async (item) => {
      const mappingDocumentId = documentId ?? item.mappingDocumentId;
      const publicationCandidates = await searchPublicationCandidates({
        publicationIssueId: item.publicationIssueId,
      });
      const autoSelectedPublicationCandidate =
        item.expectedIssue ??
        publicationCandidates.find(
          (candidate) =>
            candidate.externalEditionId === item.savedDocumentIssueMatch?.externalEditionId,
        ) ??
        item.publicationMappings[0] ??
        pickInitialPublicationCandidate(publicationCandidates);
      const canSuggest =
        !item.expectedIssue && (documentId ? !item.hasConfirmedDocumentMatch : !item.fullyMatched);
      const optionsInput = {
        publicationIssueId: item.publicationIssueId,
        externalEditionId: autoSelectedPublicationCandidate?.externalEditionId,
      };
      const { candidates, suggestion } =
        mappingDocumentId && autoSelectedPublicationCandidate && canSuggest
          ? await getInitialIssueNumberOptions({
              publicationIssueId: item.publicationIssueId,
              externalEditionId: autoSelectedPublicationCandidate.externalEditionId,
              documentId: mappingDocumentId,
            })
          : {
              candidates: mappingDocumentId ? await searchIssueNumberCandidates(optionsInput) : [],
              suggestion: undefined,
            };

      return {
        item,
        editorData: {
          publicationCandidates,
          autoSelectedPublicationCandidateId:
            autoSelectedPublicationCandidate?.externalEditionId ?? null,
          initialIssueNumberCandidatesByEditionId: autoSelectedPublicationCandidate
            ? {
                [autoSelectedPublicationCandidate.externalEditionId]: candidates,
              }
            : {},
          initialIssueSuggestionsByEditionId:
            autoSelectedPublicationCandidate && suggestion
              ? { [autoSelectedPublicationCandidate.externalEditionId]: suggestion }
              : undefined,
        },
      };
    }),
  );

  return (
    <div className="grid min-w-0 gap-4 sm:gap-6">
      <Card className="grid min-w-0 gap-4 rounded-[24px] p-4 sm:rounded-[34px] sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <Badge>{t("eyebrow")}</Badge>
            <h1 className="mt-2.5 font-[family-name:var(--font-display)] text-[clamp(1.5rem,6vw,2.3rem)] leading-tight [overflow-wrap:anywhere]">
              {t("title")}
            </h1>
            <p className="muted mt-2.5 max-sm:text-sm">{t("description")}</p>
          </div>
          <Button
            asChild
            variant="outline"
            className="max-sm:h-auto max-sm:min-h-10 max-sm:whitespace-normal"
          >
            <Link href="/dashboard" locale={locale}>
              {common("backToCabinet")}
            </Link>
          </Button>
        </div>

        <div className="flex min-w-0 flex-wrap gap-2">
          {filterValues.map((filterValue) => (
            <Button
              key={filterValue}
              asChild
              className="max-w-full max-sm:h-auto max-sm:min-h-10 max-sm:whitespace-normal max-sm:text-left"
              variant={filterValue === filter ? "default" : "outline"}
            >
              <Link
                aria-current={filterValue === filter ? "page" : undefined}
                href={{
                  pathname: "/dashboard/publication-issue-mappings",
                  query: documentId
                    ? {
                        filter: filterValue,
                        documentId,
                      }
                    : {
                        filter: filterValue,
                      },
                }}
                locale={locale}
              >
                {t(`filters.${filterValue}`)}
              </Link>
            </Button>
          ))}
        </div>
      </Card>

      <Card className="grid min-w-0 gap-4 rounded-[24px] p-3 sm:rounded-[34px] sm:p-6">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <strong className="min-w-0 [overflow-wrap:anywhere]">{t("registryTitle")}</strong>
          <Badge>{common("records", { count: registry.length })}</Badge>
        </div>

        {registry.length === 0 && documentLines.length === 0 ? (
          <p className="muted">{t("emptyRegistry")}</p>
        ) : (
          <PublicationIssueMappingsTableClient
            allocationSaveLabel={t("saveAllocations")}
            documentId={documentId}
            documentLines={documentLines}
            entries={editorEntries}
            locale={locale}
            saveLabel={documentId ? t("saveStandardMappings") : t("saveSubmit")}
            savePendingLabel={t("savePending")}
          />
        )}
      </Card>
    </div>
  );
}
