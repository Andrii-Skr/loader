import type { Prisma } from "@/generated/prisma/client";
import { normalizeLookupKey } from "@/lib/pdf/parser";
import type { ParsedPublicationIssue } from "@/lib/pdf/types";

export const ensurePublicationIssue = async (
  tx: Prisma.TransactionClient,
  publicationIssue: ParsedPublicationIssue,
  lookupLocale: string,
): Promise<number> => {
  const publication = await tx.publication.upsert({
    where: {
      normalizedName: normalizeLookupKey(publicationIssue.publicationName, lookupLocale),
    },
    update: { displayName: publicationIssue.publicationName },
    create: {
      displayName: publicationIssue.publicationName,
      normalizedName: normalizeLookupKey(publicationIssue.publicationName, lookupLocale),
    },
  });

  const issueNumber = await tx.issueNumber.upsert({
    where: {
      normalizedValue: normalizeLookupKey(publicationIssue.canonicalIssueNumber, lookupLocale),
    },
    update: {
      canonicalValue: publicationIssue.canonicalIssueNumber,
    },
    create: {
      rawValue: publicationIssue.rawIssueNumber,
      canonicalValue: publicationIssue.canonicalIssueNumber,
      normalizedValue: normalizeLookupKey(publicationIssue.canonicalIssueNumber, lookupLocale),
    },
  });

  const publicationIssueRecord = await tx.publicationIssue.upsert({
    where: {
      publicationId_issueNumberId: {
        publicationId: publication.id,
        issueNumberId: issueNumber.id,
      },
    },
    update: {},
    create: {
      publicationId: publication.id,
      issueNumberId: issueNumber.id,
    },
  });

  return publicationIssueRecord.id;
};
