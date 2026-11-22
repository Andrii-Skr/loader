import { normalizePartyName } from "@/lib/documents/party-name";
import { getStoredPartyTaxId } from "@/lib/documents/party-tax-id";
import { isValidRuTaxId } from "@/lib/pdf/tax-id";
import type { DocumentContour, ParsedParty } from "@/lib/pdf/types";
import type { PartyOption } from "./schema";

export const partyNameKey = (name: string) =>
  normalizePartyName(name)
    .replace(/["«»„“”]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase("uk-UA");
export const isSyntheticTaxId = (value: string) => value.startsWith("name:");
export const hasInvalidSourceTaxId = (party: ParsedParty, contour: DocumentContour) =>
  contour === "RU" && Boolean(party.taxId && !isValidRuTaxId(party.taxId));
export const sourceTaxId = (party: ParsedParty, contour: DocumentContour) =>
  party.taxId && !hasInvalidSourceTaxId(party, contour)
    ? getStoredPartyTaxId({ contour, taxId: party.taxId, kpp: party.kpp })
    : null;
export const hasTaxConflict = (source: string | null, target: string) =>
  Boolean(source && !isSyntheticTaxId(target) && source !== target);

const scanPartyName = (name: string) => {
  const text = normalizePartyName(name.normalize("NFKC"))
    .replace(/["«»„“”]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .toLocaleLowerCase("ru-RU")
    .replace(/^общество с ограниченной ответственностью /u, "ооо ")
    .replace(/^индивидуальный предприниматель /u, "ип ")
    .replace(/^[oо0]{3}(?=\s)/u, "ооо")
    .replace(/\s+[oо0]{3}$/u, " ооо");
  const form = /^(ооо|ао|зао|пао|оао|ип)\s+|\s+(ооо|ао|зао|пао|оао|ип)$/u.exec(text);
  return { name: form ? text.replace(form[0], "") : text, form: form?.[1] ?? form?.[2] };
};

type PartyTaxDetails = { taxId: string; kpp?: string | null };

const ruIdentity = ({ taxId, kpp }: PartyTaxDetails) => {
  const [inn, storedKpp, ...extra] = taxId.split("/");
  if (
    extra.length ||
    !isValidRuTaxId(inn) ||
    (storedKpp !== undefined && !/^\d{9}$/u.test(storedKpp)) ||
    (kpp != null && (!/^\d{9}$/u.test(kpp) || (storedKpp !== undefined && storedKpp !== kpp)))
  )
    return null;
  return { inn, kpp: storedKpp ?? kpp ?? null };
};

/** A compatible RU branch requires an explicit choice unless the stored key is exact. */
export function partyTaxRelation(
  source: string | null,
  target: PartyTaxDetails,
  contour: DocumentContour,
): "exact" | "compatible" | "promote" | "conflict" {
  if (!source) return "compatible";
  if (isSyntheticTaxId(target.taxId)) return "promote";
  if (contour !== "RU") return hasTaxConflict(source, target.taxId) ? "conflict" : "exact";
  const incoming = ruIdentity({ taxId: source });
  const stored = ruIdentity(target);
  if (
    !incoming ||
    !stored ||
    incoming.inn !== stored.inn ||
    (incoming.kpp && stored.kpp && incoming.kpp !== stored.kpp)
  )
    return "conflict";
  if (incoming.kpp && target.taxId === stored.inn) return "promote";
  return source === target.taxId && incoming.kpp === stored.kpp ? "exact" : "compatible";
}

/** Identifiers win; a name never overrides conflicting tax details. */
export const matchParty = ({
  party,
  contour,
  options,
  alias,
  scanned = false,
}: {
  party: ParsedParty;
  contour: DocumentContour;
  options: (PartyOption & PartyTaxDetails)[];
  alias?: PartyOption | null;
  scanned?: boolean;
}): PartyOption | null => {
  const invalidTaxId = hasInvalidSourceTaxId(party, contour);
  if (invalidTaxId && !scanned) return null;
  const taxId = sourceTaxId(party, contour);
  if (taxId) {
    const exact = options.find(
      (option) => option.taxId === taxId && partyTaxRelation(taxId, option, contour) === "exact",
    );
    if (exact) return exact;
  }
  if (scanned && contour === "RU") {
    const sourceName = scanPartyName(party.name);
    if (!sourceName.name) return null;
    const compatible = options.filter((option) => {
      const stored = ruIdentity(option);
      if (taxId && (!stored || partyTaxRelation(taxId, option, contour) === "conflict"))
        return false;
      if (invalidTaxId && !stored && !isSyntheticTaxId(option.taxId)) return false;
      return !party.kpp || !stored?.kpp || stored.kpp === party.kpp;
    });
    const knownAlias = alias && compatible.find((option) => option.id === alias.id);
    if (knownAlias && !taxId) return knownAlias;
    const exactNames = compatible.filter((option) => {
      const candidate = scanPartyName(option.name);
      return (
        sourceName.name === candidate.name &&
        (!sourceName.form || !candidate.form || sourceName.form === candidate.form)
      );
    });
    return exactNames.length === 1 ? exactNames[0] : null;
  }
  if (taxId) return null;
  if (alias) return alias;
  const exact = options.filter((option) => partyNameKey(option.name) === partyNameKey(party.name));
  return exact.length === 1 ? exact[0] : null;
};
