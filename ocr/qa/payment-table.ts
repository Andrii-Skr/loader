import { hasConsistentPrintedAmount } from "@/lib/pdf/printed-amount";
import { parseOcrCellValue } from "@/lib/pdf/scan-layout";
import { normalizeSpaces } from "@/lib/pdf/shared";
import type { ParsedVatInvoice } from "@/lib/pdf/types";
import Decimal from "decimal.js";
import type { LayoutWord, PageLayout } from "./page-layout";

const tableStart = /№[\s|]+Товары\s*\(работы,\s*услуги\)/iu;
const tableEnd = /^Итого:$/iu;
const exactMoney = /^\d+(?:[ \u00a0\u202f]\d{3})*[,.]\d{2}$/u;
const center = (word: LayoutWord) => (word.left + word.right) / 2;
const stripBorders = (value: string) =>
  value.replaceAll("\u202f", " ").replace(/^[\s|\[\]_—]+|[\s|\[\]_—]+$/gu, "");

function only<T>(items: T[]): T | undefined {
  return items.length === 1 ? items[0] : undefined;
}

function paymentHeader(words: LayoutWord[]) {
  const ordinal = only(words.filter(({ text }) => /^№$/u.test(text)));
  const description = only(
    words.filter(({ text }) => /^Товары\s*\(работы,\s*услуги\)$/iu.test(text)),
  );
  const quantity = only(words.filter(({ text }) => /^Кол(?:[-\s]|ичество)/iu.test(text)));
  const price = only(words.filter(({ text }) => /^Цена$/iu.test(text)));
  if (!ordinal || !description || !quantity || !price) return undefined;
  const amount = only(words.filter((word) => word.left > price.right && /\p{L}/u.test(word.text)));
  if (
    !amount ||
    ordinal.right > description.left ||
    description.right > quantity.left ||
    quantity.right > price.left
  )
    return undefined;
  const unitHeading =
    /Ед\.?/iu.test(quantity.text) ||
    words.some(
      (word) =>
        word !== quantity &&
        center(word) > center(quantity) &&
        word.right <= price.left &&
        /^Ед\.?$/iu.test(word.text),
    );
  if (!unitHeading) return undefined;
  // Numeric cells can be right aligned. The price/amount border falls between
  // their header centers, and the subtotal must be under the amount column.
  const priceLeft = (quantity.right + price.left) / 2;
  const amountLeft = (center(price) + center(amount)) / 2;
  return { ordinal, quantity, priceLeft, amountLeft };
}

/** Recover a single payment row only if its own cells and printed footer agree. */
export function repairSinglePaymentRow(
  text: string,
  page: PageLayout,
  parsed: ParsedVatInvoice,
): string | undefined {
  if (/Всего\s+наименований\s+(?!1\b)\d+/iu.test(text)) return undefined;
  const { baseAmount, vatAmount, totalAmount, lineItems, incompleteLineItems } = parsed;
  if (
    !baseAmount ||
    vatAmount === null ||
    lineItems.length ||
    incompleteLineItems?.length ||
    !new Decimal(baseAmount).plus(vatAmount).eq(totalAmount)
  )
    return undefined;
  const headings = page.rows.flatMap((words, index) => {
    const columns = paymentHeader(words);
    return columns ? [{ index, columns }] : [];
  });
  const header = only(headings);
  if (!header) return undefined;
  const { ordinal, quantity, priceLeft, amountLeft } = header.columns;
  const footerIndex = page.rows.findIndex(
    (row, index) => index > header.index && row.some((word) => tableEnd.test(word.text)),
  );
  if (footerIndex <= header.index + 1) return undefined;
  const subtotal = only(
    page.rows[footerIndex].filter(
      (word) => center(word) >= amountLeft && exactMoney.test(stripBorders(word.text)),
    ),
  );
  const subtotalValue = subtotal && parseOcrCellValue(stripBorders(subtotal.text), "amount");
  if (!subtotalValue || !new Decimal(subtotalValue).eq(baseAmount)) return undefined;
  const [main, ...continuation] = page.rows
    .slice(header.index + 1, footerIndex)
    .map((row) => row.filter((word) => /[\p{L}\d]/u.test(word.text)))
    .filter((row) => row.length);
  if (
    !main ||
    continuation.some((row) =>
      row.some((word) => word.left < ordinal.right || center(word) >= quantity.left),
    )
  )
    return undefined;

  const labels = main.filter((word) => center(word) <= ordinal.right);
  if (labels.length !== 1 || stripBorders(labels[0].text) !== "1") return undefined;
  const description = normalizeSpaces(
    [
      ...main.filter((word) => word.left >= ordinal.right && center(word) < quantity.left),
      ...continuation.flat(),
    ]
      .map(({ text }) => stripBorders(text))
      .join(" "),
  );
  if (!/\p{L}/u.test(description)) return undefined;
  const unitBand = main
    .filter((word) => center(word) >= quantity.left && center(word) < priceLeft)
    .map(({ text }) => stripBorders(text))
    .join(" ");
  const countUnit = unitBand.match(/^(\d+(?:[ \u00a0]\d{3})*(?:[,.]\d+)?)[ \t|]*(шт|экз)$/iu);
  if (!countUnit) return undefined;
  const count = parseOcrCellValue(countUnit[1], "quantity");
  const unit = parseOcrCellValue(countUnit[2], "unit");
  const price = only(main.filter((word) => center(word) >= priceLeft && center(word) < amountLeft));
  const amount = only(main.filter((word) => center(word) >= amountLeft));
  const priceText = price && stripBorders(price.text);
  const amountText = amount && stripBorders(amount.text);
  const unitPrice =
    priceText && exactMoney.test(priceText) && parseOcrCellValue(priceText, "unitPrice");
  const lineBase =
    amountText && exactMoney.test(amountText) && parseOcrCellValue(amountText, "amount");
  if (
    !count ||
    !unit ||
    !unitPrice ||
    !lineBase ||
    !new Decimal(lineBase).eq(subtotalValue) ||
    !hasConsistentPrintedAmount(count, unitPrice, lineBase)
  )
    return undefined;

  const heading = /Товары\s*\(работы,\s*услуги\)/iu.exec(text);
  const lineStart = heading ? text.lastIndexOf("\n", heading.index) + 1 : -1;
  const start =
    heading && !/\p{L}/u.test(text.slice(lineStart, heading.index))
      ? lineStart
      : text.search(tableStart);
  const end = text.slice(Math.max(0, start)).search(/\s+Итого:/iu);
  if (start < 0 || end < 0) return undefined;
  const headerText = "№ Товары (работы, услуги) Кол-во Ед. Цена Сумма";
  return [
    text.slice(0, start).trimEnd(),
    headerText,
    [stripBorders(labels[0].text), description, count, unit, unitPrice, lineBase].join(" "),
    text.slice(start + end).trimStart(),
  ].join("\n");
}
