import Decimal from "decimal.js";
import { z } from "zod";
import { allocateFooterVatAmounts } from "./footer-vat";
import { hasConsistentPrintedAmount } from "./printed-amount";
import { parseOcrCellValue } from "./scan-layout";
import type { ParsedIncompleteLineItem, ParsedVatInvoice } from "./types";

const numeric = (decimals: number, whole: number) =>
  z
    .string()
    .transform((value) =>
      value
        .trim()
        .replace(/\s/gu, "")
        .replace(",", ".")
        .replace(/-(\d{2})$/u, ".$1"),
    )
    .pipe(z.string().regex(new RegExp(`^\\d{1,${whole}}(?:\\.\\d{1,${decimals}})?$`, "u")));
const price = z
  .string()
  .trim()
  .regex(/^\d+(?:[ \u00a0]\d{3})*[.,-]\d{2}$/u)
  .pipe(numeric(2, 13));
const quantity = numeric(3, 12);
const known = (schema: z.ZodTypeAny, value: string): string | null => {
  const result = schema.safeParse(value);
  return result.success ? (result.data as string) : null;
};

const readIncompleteRows = (
  rawText: string,
  fragments: Array<{ lineNo: number; body: string }>,
  existing: Set<number>,
  vatIncluded: boolean,
  rowOrder: "unit-first" | "quantity-first",
): ParsedIncompleteLineItem[] => {
  const canonicalRows = rawText.split("\n").flatMap((line) => {
    const cells = line.split("\t");
    if (cells.length !== 6) return [];
    const sourceLineNo = /^[1-9]\d{0,2}$/u.test(cells[0].trim()) ? Number(cells[0]) : null;
    return [{ sourceLineNo, cells, raw: line }];
  });
  // Unreadable or repeated printed ordinals must not overwrite a different physical row.
  const reserved = new Set([
    ...existing,
    ...fragments.map((row) => row.lineNo),
    ...canonicalRows.flatMap((row) => (row.sourceLineNo === null ? [] : [row.sourceLineNo])),
  ]);
  let nextLineNo = Math.max(0, ...reserved) + 1;
  const seenOrdinals = new Set<number>();
  const followsPhysicalOrder =
    canonicalRows.some(({ sourceLineNo }) => sourceLineNo !== null) &&
    canonicalRows.every(
      ({ sourceLineNo }, index) => sourceLineNo === null || sourceLineNo === index + 1,
    );
  const tabRows = canonicalRows.map((row, index) => {
    const lineNo = followsPhysicalOrder
      ? index + 1
      : row.sourceLineNo !== null && !seenOrdinals.has(row.sourceLineNo)
        ? row.sourceLineNo
        : nextLineNo++;
    if (row.sourceLineNo !== null) seenOrdinals.add(row.sourceLineNo);
    return { ...row, lineNo };
  });
  const observed = new Map<
    number,
    { cells: string[]; raw: string; sourceLineNo?: number | null }
  >();
  for (const row of tabRows) observed.set(row.lineNo, row);
  for (const fragment of fragments) {
    if (observed.has(fragment.lineNo)) continue;
    // Decode the declared column order; never consume a price as a missing quantity.
    const unitPattern = "([шw][тtгr]|[еe][tт]|экз|TM)";
    const countPattern = "(\\d+(?:\\s+\\d{3})*(?:[.,]\\d+)?)";
    const legacy = fragment.body.match(
      new RegExp(`^([\\s\\S]*?)\\s+${unitPattern}\\s+${countPattern}\\s+([\\s\\S]*)$`, "iu"),
    );
    const modern = fragment.body.match(
      new RegExp(`^([\\s\\S]*?)\\s+${countPattern}\\s+${unitPattern}\\s+([\\s\\S]*)$`, "iu"),
    );
    const match = rowOrder === "unit-first" ? legacy : modern;
    if (!match) {
      observed.set(fragment.lineNo, {
        cells: [String(fragment.lineNo), fragment.body.trim(), "", "", "", ""],
        raw: `${fragment.lineNo} ${fragment.body}`,
      });
      continue;
    }
    const tail = match[4].trim();
    const total = /(?:^|\s)(\d+(?:[ \u00a0]\d{3})*[.,-]\d{2})[\s|\].]*$/u.exec(tail);
    const rawPrice = total
      ? tail
          .slice(0, total.index ?? 0)
          .replace(/[|\[\]]/gu, "")
          .trim()
      : tail.split(/\s+/u)[0];
    observed.set(fragment.lineNo, {
      cells: [
        String(fragment.lineNo),
        match[1],
        rowOrder === "unit-first" ? match[2] : match[3],
        rowOrder === "unit-first" ? match[3] : match[2],
        rawPrice,
        total?.[1] ?? "",
      ],
      raw: `${fragment.lineNo} ${fragment.body}`,
    });
  }
  const rows: ParsedIncompleteLineItem[] = [];
  for (const [lineNo, row] of observed) {
    if (existing.has(lineNo)) continue;
    const [, description, unitName, count, unitPrice, amount] = row.cells;
    const total = known(price, amount);
    const parsedCount = known(quantity, count);
    const parsedPrice = known(price, unitPrice);
    // In Russian scans a period before three digits may replace a thousands space.
    // Leave it unknown unless independently read price/amount support its decimal meaning.
    const ambiguousCount =
      /^\d{1,3}\.\d{3}$/u.test(count.trim()) &&
      (!parsedCount ||
        !parsedPrice ||
        !total ||
        !hasConsistentPrintedAmount(parsedCount, parsedPrice, total));
    rows.push({
      lineNo,
      ...(row.sourceLineNo !== undefined ? { sourceLineNo: row.sourceLineNo } : {}),
      description: description.trim(),
      unitName: parseOcrCellValue(unitName, "unit") ?? (unitName.trim() || null),
      quantity: ambiguousCount ? null : parsedCount,
      unitPrice: parsedPrice,
      vatRate: null,
      // These rows can have footer-only VAT; preserve the unknown allocation for review.
      lineBaseAmount: vatIncluded ? null : total,
      lineVatAmount: null,
      lineTotalAmount: vatIncluded ? total : null,
      rawRowText: row.raw,
    });
  }
  return rows;
};

export const readCanonicalPaymentRows = (rawText: string, vatIncluded: boolean) =>
  readIncompleteRows(rawText, [], new Set(), vatIncluded, "unit-first").map((row, index) => ({
    ...row,
    lineNo: index + 1,
  }));

/** Retain a printed row even if one cell cannot be decoded. */
export const preserveIncompleteRows = (
  invoice: ParsedVatInvoice,
  rawText: string,
  fragments: Array<{ lineNo: number; body: string }>,
  vatIncluded = true,
  rowOrder: "unit-first" | "quantity-first" = "unit-first",
): ParsedVatInvoice => {
  const existing = new Set(invoice.lineItems.map((row) => row.lineNo));
  const rows = readIncompleteRows(rawText, fragments, existing, vatIncluded, rowOrder);
  if (!rows.length) return invoice;
  // A missing unit price does not erase VAT allocation from an independently read row amount.
  const fullRows = invoice.lineItems.map((row) => ({ ...row }));
  const allRows = [...fullRows, ...rows].sort((a, b) => a.lineNo - b.lineNo);
  const amountField = vatIncluded ? "lineTotalAmount" : "lineBaseAmount";
  const amounts = allRows.map((row) => row[amountField]);
  const subtotal = vatIncluded ? invoice.totalAmount : invoice.baseAmount;
  if (subtotal !== null && invoice.vatAmount !== null && amounts.every((value) => value !== null)) {
    const { shares } = allocateFooterVatAmounts(amounts as string[], subtotal, invoice.vatAmount);
    allRows.forEach((row, index) => {
      row.lineVatAmount = shares[index];
      if (vatIncluded)
        row.lineBaseAmount = new Decimal(row.lineTotalAmount as string)
          .minus(shares[index])
          .toFixed(2);
      else
        row.lineTotalAmount = new Decimal(row.lineBaseAmount as string)
          .plus(shares[index])
          .toFixed(2);
    });
  }
  return {
    ...invoice,
    lineItems: fullRows,
    incompleteLineItems: rows.sort((a, b) => a.lineNo - b.lineNo),
    reviewRequired: true,
  };
};
