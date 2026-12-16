import { scoreTextSimilarity } from "@/lib/publication-mappings/matching";
import { isUndatedEarlyIssueAtYearEnd } from "./issue-year";
import { parsePublicationIssueDescriptionRuV1 } from "./parser-ru";
import { parsePublicationIssueDescriptionUaV1 } from "./parser-ua";
import type { DocumentContour, ParsedVatInvoice } from "./types";

type Edition = { id: number; name: string };
const orderPrefix = /^Заказ\s+(?:№\s*)?\d{4}[-–]\d{3,8},\s*/iu;
const issueMarker = /(^|\s)[NН][oо°º]?[ \t]*(?=[0-9OОЗIl])/u;
const twins = new Map([
  ...Array.from("ABCEHKMOPTXY", (letter, index) => [letter, "АВСЕНКМОРТХУ"[index]] as const),
  ["o", "о"],
  ["c", "с"],
  ["p", "р"],
  ["x", "х"],
]);
const issueTwins = new Map([
  ["O", "0"],
  ["О", "0"],
  ["З", "3"],
  ["I", "1"],
  ["l", "1"],
]);
const titleKey = (value: string) => {
  const normalized = value.normalize("NFKC").replace(/^(?:Журнал|Газета)\s+периодич\.\s*/iu, "");
  const cyrillic = /\p{Script=Cyrillic}/u.test(normalized);
  return (
    cyrillic
      ? normalized.replace(/[ABCEHKMOPTXYocpx]/gu, (char) => twins.get(char) ?? char)
      : normalized
  )
    .toLocaleLowerCase("ru-RU")
    .replace(/ё/gu, "е")
    .replace(/[^\p{L}\p{N}+&]+/gu, " ")
    .trim();
};

const lookupNumber = (value: string) => value.trim().toLocaleLowerCase("ru-RU");
const numberKeys = (numbers: string[]) => [
  ...new Set(
    numbers.flatMap((number) => {
      const key = lookupNumber(number);
      return [key, key.replace(/^0+(?=\d)/u, "")];
    }),
  ),
];
const issuesInDigits = /^[\dOОЗIl]+(?:\/[\dOОЗIl]+)?(?:-[\dOОЗIl]{2})?$/u;
const titleIdentifiers = (title: string) => (title.match(/\d+|[+&]/gu) ?? []).join(" ");

function resolveTitle(name: string, editions: (Edition & { key: string })[]): Edition | null {
  const key = titleKey(name);
  if (!key || key.length > 120) return null;
  const exact = editions.filter((edition) => edition.key === key);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  if (key.length < 10) return null;
  const identifiers = titleIdentifiers(key);
  const ranked = editions.flatMap((edition) => {
    const length = Math.max(key.length, edition.key.length);
    if (
      Math.abs(key.length - edition.key.length) > Math.min(5, length * 0.17) ||
      identifiers !== titleIdentifiers(edition.key) ||
      !/[\p{L}]/u.test(edition.key)
    )
      return [];
    const score = scoreTextSimilarity(key, edition.key);
    return score >= 0.76 ? [{ edition, score }] : [];
  });
  ranked.sort((a, b) => b.score - a.score);
  const [best, runnerUp] = ranked;
  return best && best.score >= 0.86 && best.score - (runnerUp?.score ?? 0) >= 0.07
    ? best.edition
    : null;
}

/** Match against the original catalogue before the data enters the review or typed rows. */
export async function enrichScannedPublications<
  T extends Pick<ParsedVatInvoice, "documentDate" | "lineItems" | "incompleteLineItems">,
>(invoice: T, contour: DocumentContour): Promise<T> {
  const parse =
    contour === "RU" ? parsePublicationIssueDescriptionRuV1 : parsePublicationIssueDescriptionUaV1;
  const candidates = new Map(
    [...invoice.lineItems, ...(invoice.incompleteLineItems ?? [])].flatMap(({ description }) => {
      const prefix = orderPrefix.exec(description)?.[0] ?? "";
      const base = description.slice(prefix.length).replace(issueMarker, "$1№");
      const issue = parse(base, invoice.documentDate);
      if (!issue) return [];
      const repaired = issuesInDigits.test(issue.rawIssueNumber)
        ? issue.rawIssueNumber.replace(/[OОЗIl]/gu, (char) => issueTwins.get(char) ?? char)
        : issue.rawIssueNumber;
      const canonical = parse(
        `${issue.publicationName} №${repaired}`,
        invoice.documentDate,
      )?.canonicalIssueNumber;
      // Leave the year open for receipt matching when the source may refer to next year's issue.
      const keepYearOpen = isUndatedEarlyIssueAtYearEnd(repaired, invoice.documentDate);
      return [
        [
          description,
          {
            prefix,
            issue,
            keys: numberKeys([
              issue.rawIssueNumber,
              repaired,
              ...(keepYearOpen
                ? []
                : [issue.canonicalIssueNumber, ...(canonical ? [canonical] : [])]),
            ]),
          },
        ] as const,
      ];
    }),
  );
  if (!candidates.size) return invoice;

  try {
    const catalogue = await import("@/lib/publication-mappings/external-repository");
    const editions = (await catalogue.listExternalEditionsForOcr()).map((edition) => ({
      ...edition,
      key: titleKey(edition.name),
    }));
    const byName = new Map<string, Edition | null>();
    const matches = [...candidates].flatMap(([description, candidate]) => {
      const { publicationName } = candidate.issue;
      if (!byName.has(publicationName))
        byName.set(publicationName, resolveTitle(publicationName, editions));
      const edition = byName.get(publicationName);
      return edition ? [{ description, candidate, edition }] : [];
    });
    if (!matches.length) return invoice;
    const issues = await catalogue
      .findExternalIssuesForOcr(
        matches.flatMap(({ edition, candidate }) =>
          candidate.keys.map((number) => ({ editionId: edition.id, number })),
        ),
      )
      .catch(() => []);
    const corrected = new Map(
      matches.map(({ description, candidate, edition }) => {
        const numbers = issues.filter(
          (row) =>
            row.editionId === edition.id && candidate.keys.includes(lookupNumber(row.number)),
        );
        const number =
          numbers.length === 1 ? numbers[0].number.trim() : candidate.issue.rawIssueNumber;
        return [description, `${candidate.prefix}${edition.name} №${number}`] as const;
      }),
    );
    const apply = <T extends { description: string }>(row: T): T => {
      const description = corrected.get(row.description);
      return description ? { ...row, description } : row;
    };
    return {
      ...invoice,
      lineItems: invoice.lineItems.map(apply),
      ...(invoice.incompleteLineItems
        ? { incompleteLineItems: invoice.incompleteLineItems.map(apply) }
        : {}),
    };
  } catch {
    // Catalogue availability must never prevent storing the source table.
    return invoice;
  }
}
