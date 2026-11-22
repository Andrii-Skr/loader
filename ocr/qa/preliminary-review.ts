import { normalizeSpaces } from "@/lib/pdf/shared";
import { isValidRuTaxId } from "@/lib/pdf/tax-id";
import type { ParsedVatInvoice } from "@/lib/pdf/types";

import type { LayoutWord, PageLayout } from "./page-layout";

export const preliminaryGrossReread = "preliminary_gross_rechecked";
const title = /^Предварительный\s+сч[её]т(?=[\s№]|$)/iu;
const role = {
  customer: /^Заказчик\s*:?$/iu,
  payer: /^Платель[щш]ик\s*:?$/iu,
};
const tableHeader = /Наименование\s+заказа|(?<![\p{L}])Тираж(?=\s|$)/iu;
const kppPattern = /^ИНН\s+(\d{10}|\d{12})\s*[,;/]\s*[КK]ПП\s+(\d{9})(?!\d)/u;
const strong = (word: LayoutWord) => typeof word.confidence === "number" && word.confidence >= 0.5;
const only = <T>(items: T[]) => (items.length === 1 ? items[0] : undefined);

function roleLine(rows: LayoutWord[][], label: RegExp) {
  return only(
    rows.flatMap((row, index) => {
      const [heading, value] = row;
      if (
        row.length !== 2 ||
        !label.test(heading.text) ||
        heading.right >= value.left ||
        !row.every(strong)
      )
        return [];
      const name = normalizeSpaces(value.text);
      if (!/\p{L}{3}/u.test(name) || /(?<![\p{L}])(?:ИНН|КПП)(?![\p{L}])/iu.test(name)) return [];
      return [{ index, name, value }];
    }),
  );
}

/** Confirm the two role labels and tax fields after a physical gross-cell reread. */
export function provePreliminaryReview(
  invoice: ParsedVatInvoice,
  page: PageLayout,
  warnings: string[],
): ParsedVatInvoice | undefined {
  if (
    invoice.documentType !== "Предварительный счет" ||
    invoice.reviewRequired ||
    invoice.lineItems.length !== 1 ||
    invoice.incompleteLineItems?.length ||
    !invoice.supplier.name ||
    !invoice.supplier.taxId ||
    !isValidRuTaxId(invoice.supplier.taxId) ||
    invoice.recipient.taxId !== null ||
    invoice.recipient.kpp !== null
  ) {
    return undefined;
  }
  if (
    !warnings.includes(preliminaryGrossReread) ||
    warnings.some(
      (warning) => warning !== preliminaryGrossReread && warning !== "low_confidence_text",
    )
  )
    return undefined;
  const allWords = page.rows.flat();
  if (
    allWords.some((word) => typeof word.confidence !== "number") ||
    allWords.some((word) => !strong(word)) !== warnings.includes("low_confidence_text")
  )
    return undefined;

  const titleIndex = only(
    page.rows.flatMap((row, index) => (row.some((word) => title.test(word.text)) ? [index] : [])),
  );
  if (titleIndex === undefined) return undefined;
  const tableIndex = page.rows.findIndex(
    (row, index) => index > titleIndex && row.some((word) => tableHeader.test(word.text)),
  );
  if (tableIndex < 0) return undefined;
  const footer = only(
    page.rows.flatMap((row, index) =>
      index > tableIndex && row.some((word) => /^Всего\s+к\s*оплате\s*:/iu.test(word.text))
        ? [index]
        : [],
    ),
  );
  if (
    footer === undefined ||
    page.rows
      .slice(0, footer + 1)
      .flat()
      .some((word) => /[\p{L}\d]/u.test(word.text) && !strong(word))
  )
    return undefined;
  const roles = page.rows.slice(titleIndex + 1, tableIndex);
  const customer = roleLine(roles, role.customer);
  const payer = roleLine(roles, role.payer);
  if (
    !customer ||
    !payer ||
    payer.index !== customer.index + 1 ||
    customer.name !== payer.name ||
    Math.abs(customer.value.left - payer.value.left) > payer.value.height
  ) {
    return undefined;
  }
  const priorName = normalizeSpaces(invoice.recipient.name);
  if (priorName !== payer.name) {
    const extra = priorName.startsWith(`${payer.name} `) ? priorName.slice(payer.name.length) : "";
    if (!tableHeader.test(extra)) return undefined;
  }

  const headingWords = page.rows.slice(0, titleIndex).flat();
  const ids = headingWords.flatMap((word) => {
    if (!strong(word)) return [];
    const match = word.text.match(kppPattern);
    return match?.[1] === invoice.supplier.taxId ? [match[2]] : [];
  });
  const kpp = only(ids);
  if (!kpp || (invoice.supplier.kpp && invoice.supplier.kpp !== kpp)) return undefined;
  return {
    ...invoice,
    supplier: { ...invoice.supplier, kpp },
    recipient: { ...invoice.recipient, name: payer.name },
  };
}
