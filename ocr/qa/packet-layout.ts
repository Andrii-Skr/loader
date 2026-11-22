import { getRuInvoiceIdentity } from "@/lib/pdf/invoice-ru";
import {
  financialPageStructureScore,
  getSupportingVatEvidence,
  isInvoiceAttachmentPage,
} from "@/lib/pdf/page-kind";
import { parseRuInvoiceDate } from "@/lib/pdf/parser-ru";
import { detectAndParseDocument } from "@/lib/pdf/registry";
import type { groupInvoicePages } from "@/lib/pdf/split-invoices";
import { isValidRuTaxId } from "@/lib/pdf/tax-id";
import type { ParsedVatInvoice } from "@/lib/pdf/types";
import Decimal from "decimal.js";
import type { PageLayout } from "./page-layout";

type Group = ReturnType<typeof groupInvoicePages>[number];
export type RegroupedPacket = Group & { corroboratedSellerId?: string; paymentPage?: number };
type PageView = { baseline: string; layout: PageLayout };
type Parent = {
  group: RegroupedPacket;
  parsed: ParsedVatInvoice;
  reference: ParsedVatInvoice;
  transportCount: number;
  vatCount: number;
};
type Supporting = {
  number: number;
  text: string;
  orderedBoxes?: string;
  kind: "transport" | "vat";
};
const totalsLabel = /Всего\s+(?:по\s+накладной|отпущено\s+на\s+сумму|к\s+оплате)/iu;
const printedMoney =
  /(?<![\d.,])(?:[+−-][ \t]?)?(?:\d{1,3}(?:[ \u00a0\u202f]\d{3})*|\d+)[,.]\d{2}(?!\d)/gu;
const vatHeading = /^[ \t|\[\]_]*Сч[её]т[\s-]*фактура\s*(?:№|N(?:e|o)?|М[ео])/iu;

export function tryParse(text: string): ParsedVatInvoice | null {
  try {
    return detectAndParseDocument(text).parsed;
  } catch {
    return null;
  }
}
function exactValue(old: unknown, next: unknown): boolean {
  return (
    old == null ||
    old === "" ||
    (typeof old === "string" && typeof next === "string"
      ? old.replace(/\s+/gu, " ").trim() === next.replace(/\s+/gu, " ").trim()
      : old === next)
  );
}
function samePayment(prior: ParsedVatInvoice, next: ParsedVatInvoice): boolean {
  const keys = [
    "documentType",
    "documentNumber",
    "documentDate",
    "totalAmount",
    "vatAmount",
    "baseAmount",
  ] as const;
  return (
    keys.every((key) => exactValue(prior[key], next[key])) &&
    (["supplier", "recipient"] as const).every(
      (role) => !prior[role].taxId || !next[role].taxId || prior[role].taxId === next[role].taxId,
    )
  );
}
export function preserves(prior: ParsedVatInvoice, next: ParsedVatInvoice): boolean {
  const knownKeys = [
    "documentType",
    "documentNumber",
    "documentDate",
    "totalAmount",
    "vatAmount",
    "baseAmount",
  ] as const;
  if (!knownKeys.every((key) => exactValue(prior[key], next[key]))) return false;
  if (
    !(["supplier", "recipient"] as const).every((role) =>
      (["name", "taxId", "kpp"] as const).every((key) =>
        exactValue(prior[role][key], next[role][key]),
      ),
    )
  )
    return false;
  const unmatched = [...next.lineItems, ...(next.incompleteLineItems ?? [])];
  return [...prior.lineItems, ...(prior.incompleteLineItems ?? [])].every((row) => {
    const index = unmatched.findIndex(
      (candidate) =>
        candidate.lineNo === row.lineNo &&
        Object.entries(row).every(
          ([key, value]) => key === "rawRowText" || exactValue(value, Reflect.get(candidate, key)),
        ),
    );
    if (index < 0) return false;
    unmatched.splice(index, 1);
    return true;
  });
}
function exactPartyIds(text: string): string[] {
  return [...text.matchAll(/(?<!\d)\d{10}(?:\d{2})?(?!\d)/gu)]
    .map((match) => match[0])
    .filter(isValidRuTaxId);
}
function money(text: string): string[] {
  return [...text.matchAll(printedMoney)].map((match) =>
    match[0].replace(/\s/gu, "").replace(",", ".").replace("−", "-"),
  );
}
function sameAmount(actual: string, expected: string): boolean {
  return new Decimal(actual).eq(expected);
}
function unique<T>(items: T[]): T | null {
  return items.length === 1 ? items[0] : null;
}
function matchTransport(text: string, parents: Parent[]): Parent | null {
  const rows = text.split("\n");
  const ids = new Set(rows.flatMap((row) => (/ИНН/iu.test(row) ? exactPartyIds(row) : [])));
  const gross = new Set(rows.flatMap((row) => (totalsLabel.test(row) ? money(row).slice(-1) : [])));
  if (gross.size !== 1) return null;
  return unique(
    parents.filter(
      ({ reference: parsed }) =>
        parsed.supplier.taxId &&
        ids.has(parsed.supplier.taxId) &&
        [...gross].some((value) => sameAmount(value, parsed.totalAmount)),
    ),
  );
}
function dateKey(date: string): string {
  return date.split(".").reverse().join("");
}
function dateFromVat(text: string): string | null {
  const rows = text.split("\n");
  const title = rows.findIndex((row) => vatHeading.test(row));
  if (title < 0) return null;
  const datesIn = (row: string) =>
    [
      ...row.matchAll(
        /(?<!\d)(?:\d{1,2}\s*[.,/]\s*\d{1,2}\s*[.,/]\s*\d{4}|\d{1,2}\s+[а-яё]+\s+\d{4})(?!\d)/giu,
      ),
    ].flatMap((match) => {
      const cleaned = match[0].replace(/\s*[.,/]\s*/gu, ".");
      try {
        return [parseRuInvoiceDate(cleaned)];
      } catch {
        return [];
      }
    });
  const headingBoxes = rows.slice(title, title + 5);
  const end = headingBoxes.findIndex((box, index) => index > 0 && /^\s*\(\d+\)/u.test(box));
  const heading = headingBoxes.slice(0, end < 0 ? headingBoxes.length : end).join(" ");
  return unique([...new Set(datesIn(heading))]);
}
function roleIds(rows: string[], role: RegExp): Set<string> {
  return new Set(
    rows.flatMap((row, index) => {
      if (!role.test(row)) return [];
      const band = [rows[index - 1] ?? "", row, rows[index + 1] ?? ""].join("\n");
      return /ИНН|КПП/iu.test(band) ? exactPartyIds(band) : [];
    }),
  );
}
function matchesTriplet(values: string[], parsed: ParsedVatInvoice): boolean {
  const { baseAmount, vatAmount, totalAmount } = parsed;
  if (
    baseAmount === null ||
    vatAmount === null ||
    !new Decimal(baseAmount).plus(vatAmount).eq(totalAmount)
  )
    return false;
  return values.some(
    (value, index) =>
      index + 2 < values.length &&
      sameAmount(value, baseAmount) &&
      sameAmount(values[index + 1], vatAmount) &&
      sameAmount(values[index + 2], totalAmount),
  );
}

function matchesVatTable(rows: string[], parsed: ParsedVatInvoice): boolean {
  const signature = rows.findIndex((row) =>
    /Руководитель|Главный\s+бухгалтер|Индивидуальный\s+предприниматель/iu.test(row),
  );
  if (signature < 3) return false;
  const table = rows.slice(0, signature);
  // A damaged totals label still needs two independent printed observations:
  // an item in the VAT table and a three-amount footer immediately before signatures.
  const header = table.reduce(
    (last, row, index) =>
      /Стоимость|Налоговая|Сумма\s+налога|Наименование|Без\s+налога/iu.test(row) ? index : last,
    -1,
  );
  if (header < 0) return false;
  const band = table.slice(header + 1).map(money);
  return band.some(
    (values, index) =>
      values.length === 3 &&
      band.length - index <= 2 &&
      matchesTriplet(values, parsed) &&
      band.slice(0, index).some((items) => items.length >= 4 && matchesTriplet(items, parsed)),
  );
}

function matchVat(text: string, raw: string, parents: Parent[]): Parent | null {
  const exact = getSupportingVatEvidence(text);
  const rows = text.split("\n");
  const sellerIds = roleIds(rows, /продавца/iu);
  const buyerIds = roleIds(rows, /покупателя/iu);
  const date = exact?.date ?? dateFromVat(raw);
  if (!date) return null;
  return unique(
    parents.filter(({ reference: parsed, transportCount }) => {
      if (!parsed.supplier.taxId || dateKey(date) < dateKey(parsed.documentDate)) return false;
      if (exact)
        return (
          parsed.supplier.taxId === exact.seller &&
          (!parsed.recipient.taxId || parsed.recipient.taxId === exact.buyer) &&
          (!parsed.supplier.kpp || !exact.sellerKpp || parsed.supplier.kpp === exact.sellerKpp) &&
          (!parsed.recipient.kpp || !exact.buyerKpp || parsed.recipient.kpp === exact.buyerKpp) &&
          (Boolean(parsed.recipient.taxId) || transportCount > 0) &&
          matchesTriplet([exact.base, exact.vat, exact.gross], parsed)
        );
      if (!sellerIds.has(parsed.supplier.taxId)) return false;
      if (parsed.recipient.taxId ? !buyerIds.has(parsed.recipient.taxId) : transportCount === 0)
        return false;
      return matchesVatTable(rows, parsed);
    }),
  );
}

export function regroupPacket(views: PageView[], baseline: Group[]): RegroupedPacket[] | null {
  if (views.length < 3 || !views.some((page) => financialPageStructureScore(page.layout.text) > 0))
    return null;
  if (baseline.every((group) => !group.reviewRequired && tryParse(group.text))) return null;
  const parents: Parent[] = [];
  const supporting: Supporting[] = [];
  for (const [index, view] of views.entries()) {
    const { text } = view.layout;
    const number = index + 1;
    if (isInvoiceAttachmentPage(text)) {
      supporting.push({ number, text, kind: "transport" });
      continue;
    }
    if (financialPageStructureScore(text) > 0) {
      const orderedBoxes = view.layout.rows
        .flat()
        .map((word) => word.text)
        .join("\n");
      supporting.push({ number, text, orderedBoxes, kind: "vat" });
      continue;
    }
    const identity = getRuInvoiceIdentity(text);
    const originalIdentity = getRuInvoiceIdentity(view.baseline);
    if (
      !identity ||
      (originalIdentity && identity !== originalIdentity) ||
      parents.some((parent) => parent.group.identity === identity)
    )
      return null;
    const original = originalIdentity ? tryParse(view.baseline) : null;
    const parsed = tryParse(text);
    const useUpright = parsed && (!original || preserves(original, parsed));
    const chosen = useUpright ? parsed : original;
    if (!chosen) return null;
    parents.push({
      group: {
        pageNumbers: [number],
        identity,
        text: useUpright ? text : view.baseline,
        reviewRequired: true,
      },
      parsed: chosen,
      reference: parsed && (!original || samePayment(original, parsed)) ? parsed : chosen,
      transportCount: 0,
      vatCount: 0,
    });
  }
  if (!parents.length || !supporting.some((page) => page.kind === "vat")) return null;
  for (const page of supporting.filter((p) => p.kind === "transport")) {
    const target = matchTransport(page.text, parents);
    if (!target) return null;
    target.group.pageNumbers.push(page.number);
    target.transportCount++;
  }
  for (const page of supporting.filter((p) => p.kind === "vat")) {
    const target = matchVat(page.text, page.orderedBoxes ?? page.text, parents);
    if (!target) return null;
    target.group.pageNumbers.push(page.number);
    target.vatCount++;
  }
  // Never discard observations from a previously parsed group to recover an orphan page.
  for (const old of baseline) {
    const parsed = tryParse(old.text);
    if (!parsed) continue;
    const same = unique(
      parents.filter(
        (parent) =>
          parent.group.identity === old.identity &&
          parent.group.pageNumbers.some((n) => old.pageNumbers.includes(n)),
      ),
    );
    if (!same || !preserves(parsed, same.parsed)) return null;
    if (!old.reviewRequired && !parsed.reviewRequired && !parsed.incompleteLineItems?.length) {
      // Keep any previously eligible group verbatim. Attachment evidence can
      // only replace groups which were already unparsed or under review.
      if (
        same.group.pageNumbers.length !== old.pageNumbers.length ||
        !same.group.pageNumbers.every((number) => old.pageNumbers.includes(number))
      )
        return null;
      same.group = old;
    }
  }
  for (const parent of parents) {
    const [paymentPage] = parent.group.pageNumbers;
    parent.group = {
      ...parent.group,
      pageNumbers: parent.group.pageNumbers.slice().sort((a, b) => a - b),
    };
    if (parent.group.reviewRequired && parent.transportCount > 0 && parent.vatCount > 0) {
      parent.group.paymentPage = paymentPage;
    }
    const seller = parent.reference.supplier.taxId;
    if (
      !parent.parsed.supplier.taxId &&
      seller &&
      isValidRuTaxId(seller) &&
      parent.group.paymentPage
    ) {
      parent.group.corroboratedSellerId = seller;
    }
  }
  return parents.map((parent) => parent.group).sort((a, b) => a.pageNumbers[0] - b.pageNumbers[0]);
}
