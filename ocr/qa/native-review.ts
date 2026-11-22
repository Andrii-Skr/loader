import { needsInvoiceReview } from "@/lib/pdf/integrity";
import { getRuInvoiceIdentity } from "@/lib/pdf/invoice-ru";
import { hasConsistentPrintedAmount } from "@/lib/pdf/printed-amount";
import { parseOcrCellValue } from "@/lib/pdf/scan-layout";
import { normalizeSpaces } from "@/lib/pdf/shared";
import { isValidRuTaxId } from "@/lib/pdf/tax-id";
import type { ParsedVatInvoice } from "@/lib/pdf/types";
import Decimal from "decimal.js";
import { preserves, tryParse } from "./packet-layout";
import type { LayoutWord, PageLayout } from "./page-layout";

const Money = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
const tableTitle = /^Товары\s*\(работы,\s*услуги\)$/iu;
const headerPattern = /Товары\s*\(работы,\s*услуги\)/giu;
const amountHeading = /^[сc][уy][мm][мm][аa]$/iu;
const ordinal = /^№$/u;
const rowCount = /^Всего\s+наименований\s+([1-9]\d?)(?!\d)/iu;
const subtotalLabel = /^Итого\s*:/iu;
const vatLabel = /^(В том числе|Сумма)\s+НДС\s+(\d+(?:[,.]\d+)?)%\s*:/iu;
const dueLabel = /^Всего\s+к\s+оплате\s*:/iu;
const exactMoney = /^\d+(?:[ \u00a0\u202f]\d{3})*[,.]\d{2}$/u;
const labelText = (row: LayoutWord[]) => row.map((word) => word.text).join(" ");
const center = (word: LayoutWord) => (word.left + word.right) / 2;
const strip = (text: string) =>
  text
    .replaceAll("\u202f", " ")
    .trim()
    .replace(/^[|\[\]]+|[|\[\]]+$/gu, "")
    .trim();
const only = <T>(items: T[]) => (items.length === 1 ? items[0] : undefined);
const at = (rows: LayoutWord[][], match: (row: LayoutWord[]) => boolean) =>
  only(rows.flatMap((row, index) => (match(row) ? [index] : [])));
const strong = (word: LayoutWord) => typeof word.confidence === "number" && word.confidence >= 0.5;

type Proof = { parsed?: ParsedVatInvoice; reason: string };

function physicalHeading(row: LayoutWord[]) {
  const left = only(row.filter((word) => ordinal.test(word.text)));
  const title = only(row.filter((word) => tableTitle.test(word.text)));
  const quantity = only(row.filter((word) => /^Кол(?:[-\s]|ичество)/iu.test(word.text)));
  const price = only(row.filter((word) => /^Цена$/iu.test(word.text)));
  const amount = only(row.filter((word) => amountHeading.test(word.text)));
  if (!left || !title || !quantity || !price || !amount) return null;
  if (
    !(
      left.right < title.left &&
      title.right < quantity.left &&
      quantity.right < price.left &&
      price.right < amount.left
    )
  )
    return null;
  return {
    left,
    quantity,
    priceLeft: (quantity.right + price.left) / 2,
    amountLeft: (center(price) + center(amount)) / 2,
  };
}

function printedMoney(word: LayoutWord): string | null {
  const text = strip(word.text);
  return exactMoney.test(text) ? parseOcrCellValue(text, "amount") : null;
}

function roleProof(layout: PageLayout, head: number, invoice: ParsedVatInvoice): number | null {
  const preamble = layout.rows.slice(0, head);
  const document = at(
    preamble,
    (row) =>
      getRuInvoiceIdentity(labelText(row)) === `${invoice.documentNumber}:${invoice.documentDate}`,
  );
  const supplier = at(preamble, (row) => /^Поставщик(?=[ :]|$)/iu.test(labelText(row)));
  const recipient = at(preamble, (row) => /^Покупатель(?=[ :]|$)/iu.test(labelText(row)));
  if (
    document == null ||
    supplier == null ||
    recipient == null ||
    !(document < supplier && supplier < recipient)
  )
    return null;
  if (invoice.supplier.taxId === invoice.recipient.taxId) return null;
  for (const [party, begin, end] of [
    [invoice.supplier, supplier, recipient],
    [invoice.recipient, recipient, head],
  ] as const) {
    if (!party.name || !party.taxId || !isValidRuTaxId(party.taxId)) return null;
    const block = normalizeSpaces(
      preamble
        .slice(begin, end)
        .map(labelText)
        .join(" ")
        .replace(/\((?:Исполнитель|Заказчик|3аказчик)\)\s*:/giu, " "),
    );
    const ids = [
      ...block.matchAll(
        /(?<![\p{L}\d])ИНН\s*(\d(?:[ \t]?\d){9}(?:(?:[ \t]?\d){2})?)(?![ \t]*\d)/giu,
      ),
    ].map((match) => match[1].replace(/\s/gu, ""));
    if (ids.length !== 1 || ids[0] !== party.taxId || !block.includes(normalizeSpaces(party.name)))
      return null;
    if (party.kpp) {
      const kpp = [...block.matchAll(/(?<![\p{L}\d])КПП\s*(\d{9})(?!\d)/giu)];
      if (kpp.length !== 1 || kpp[0][1] !== party.kpp) return null;
    }
  }
  return document;
}

function unambiguousWarnings(
  layout: PageLayout,
  warnings: string[],
  from: number,
  through: number,
) {
  if (warnings.some((warning) => warning !== "low_confidence_text")) return false;
  const all = layout.rows.flat();
  if (all.some((word) => typeof word.confidence !== "number")) return false;
  const hasLow = all.some((word) => !strong(word));
  if (hasLow !== warnings.includes("low_confidence_text")) return false;
  return layout.rows
    .slice(from, through + 1)
    .flat()
    .every(strong);
}

function reconstruct(prior: ParsedVatInvoice, rows: string[][]): string | null {
  const text = prior.rawText;
  const heading = only([...text.matchAll(headerPattern)]);
  if (!heading) return null;
  const start = text.lastIndexOf("\n", heading.index) + 1;
  if (/[^\s№|\[\]_—-]/u.test(text.slice(start, heading.index))) return null;
  const footer = /^\s*Итого\s*:/imu.exec(text.slice(heading.index + heading[0].length));
  if (!footer) return null;
  const end = heading.index + heading[0].length + footer.index;
  return [
    text.slice(0, start).trimEnd(),
    "№ Товары (работы, услуги) Кол-во Ед. Цена Сумма",
    ...rows.map((row) => row.join(" ")),
    text.slice(end).trimStart(),
  ].join("\n");
}

/** Reparse a complete table proven by source coordinates and independently printed totals. */
export function proveNativeReview(
  prior: ParsedVatInvoice,
  layout: PageLayout,
  warnings: string[],
): Proof {
  if (
    !prior.reviewRequired ||
    prior.lineItems.length ||
    !prior.incompleteLineItems?.length ||
    !["Счет", "Счет на оплату"].includes(prior.documentType) ||
    prior.baseAmount === null ||
    prior.vatAmount === null
  )
    return { reason: "not-incomplete-native" };
  const rows = layout.rows;
  const header = only(
    rows.flatMap((row, index) => {
      const columns = physicalHeading(row);
      return columns ? [{ index, columns }] : [];
    }),
  );
  if (!header) return { reason: "table-heading" };
  const roles = roleProof(layout, header.index, prior);
  if (roles === null) return { reason: "role-evidence" };

  const footer = at(rows, (row) => subtotalLabel.test(labelText(row)));
  const vat = at(rows, (row) => vatLabel.test(labelText(row)));
  const due = at(rows, (row) => dueLabel.test(labelText(row)));
  const count = at(rows, (row) => rowCount.test(labelText(row)));
  if (
    footer == null ||
    vat == null ||
    due == null ||
    count == null ||
    !(header.index < footer && footer < vat && vat < due && due < count)
  )
    return { reason: "footer-order" };
  if (!unambiguousWarnings(layout, warnings, roles, count))
    return { reason: "warning-in-evidence" };
  const footerAmount = (index: number) =>
    only(
      rows[index].flatMap((word) => {
        const value = printedMoney(word);
        return value !== null && center(word) >= header.columns.amountLeft ? [value] : [];
      }),
    );
  const subtotal = footerAmount(footer);
  const printedVat = footerAmount(vat);
  const printedDue = footerAmount(due);
  const rate = vatLabel.exec(labelText(rows[vat]));
  const included = rate?.[1].toLowerCase() === "в том числе";
  const countMatch = rowCount.exec(labelText(rows[count]));
  const printedCount = Number(countMatch?.[1] ?? 0);
  if (!subtotal || !printedVat || !printedDue || !rate || !printedCount)
    return { reason: "literal-footer" };

  const dueAmount = new Money(printedDue);
  const subtotalAmount = new Money(subtotal);
  const vatAmount = new Money(printedVat);
  const printedRate = new Money(rate[2].replace(",", "."));
  const rateBase = included ? dueAmount : subtotalAmount;
  const denominator = included ? printedRate.plus(100) : new Money(100);
  const vatByRate = rateBase.times(printedRate).div(denominator).toDecimalPlaces(2);
  if (
    !dueAmount.eq(prior.totalAmount) ||
    !vatAmount.eq(prior.vatAmount) ||
    !subtotalAmount.eq(included ? dueAmount : prior.baseAmount) ||
    !new Money(prior.baseAmount).plus(vatAmount).eq(dueAmount)
  )
    return { reason: "footer-reconciliation" };

  const physicalRows: string[][] = [];
  let sum = new Money(0);
  let rowRoundedVat = new Money(0);
  for (const source of rows.slice(header.index + 1, footer)) {
    const words = source.filter((word) => /[\p{L}\d]/u.test(word.text));
    if (!words.length) continue;
    const { left, quantity, priceLeft, amountLeft } = header.columns;
    const order = only(words.filter((word) => center(word) <= left.right));
    const descriptionWords = words.filter(
      (word) => word.left >= left.right && center(word) < quantity.left,
    );
    if (!order) {
      // Only a continuation physically confined to the description column is admissible.
      const previous = physicalRows.at(-1);
      if (!previous || words.length !== descriptionWords.length)
        return { reason: "unassigned-row-region" };
      previous[1] = `${previous[1]} ${descriptionWords.map(({ text }) => strip(text)).join(" ")}`;
      continue;
    }
    const line = physicalRows.length + 1;
    const unitBand = words.filter(
      (word) => center(word) >= quantity.left && center(word) < priceLeft,
    );
    const countUnit = unitBand
      .map(({ text }) => strip(text))
      .join(" ")
      .match(/^(\d+(?:[ \u00a0]\d{3})*(?:[,.]\d{1,3})?)[ \t]*(шт|экз)$/iu);
    const price = only(
      words.filter((word) => center(word) >= priceLeft && center(word) < amountLeft),
    );
    const amount = only(words.filter((word) => center(word) >= amountLeft));
    const priceValue = price && printedMoney(price);
    const amountValue = amount && printedMoney(amount);
    const countValue = countUnit && parseOcrCellValue(countUnit[1], "quantity");
    if (
      strip(order.text) !== String(line) ||
      !descriptionWords.length ||
      !countUnit ||
      !countValue ||
      !priceValue ||
      !amountValue ||
      !hasConsistentPrintedAmount(countValue, priceValue, amountValue) ||
      1 + descriptionWords.length + unitBand.length + 2 !== words.length
    )
      return { reason: "physical-row" };
    const description = normalizeSpaces(descriptionWords.map(({ text }) => strip(text)).join(" "));
    if (!/\p{L}/u.test(description)) return { reason: "row-description" };
    sum = sum.plus(amountValue);
    rowRoundedVat = rowRoundedVat.plus(
      new Money(amountValue).times(printedRate).div(denominator).toDecimalPlaces(2),
    );
    physicalRows.push([
      String(line),
      description,
      countValue,
      countUnit[2],
      priceValue,
      amountValue,
    ]);
  }
  if (physicalRows.length !== printedCount || !sum.eq(subtotalAmount))
    return { reason: "row-count-or-subtotal" };
  // This verifies the literal printed tax under aggregate or per-row rounding.
  // It never generates a replacement amount or asserts printed VAT on each line.
  if (!vatByRate.eq(vatAmount) && !rowRoundedVat.eq(vatAmount))
    return { reason: "vat-rate-reconciliation" };

  const composed = reconstruct(prior, physicalRows);
  const next = composed ? tryParse(composed) : null;
  if (
    !next ||
    next.reviewRequired ||
    needsInvoiceReview(next) ||
    next.lineItems.length !== printedCount
  )
    return { reason: "parser-still-reviews" };
  if (!preserves(prior, next)) return { reason: "changes-observed-fields" };
  return { parsed: { ...next, rawText: prior.rawText }, reason: "confirmed-physical-native" };
}
