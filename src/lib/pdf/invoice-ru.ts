import Decimal from "decimal.js";

import { needsInvoiceReview } from "@/lib/pdf/integrity";
import { InvoiceDocumentParseError } from "@/lib/pdf/invoice-document-parser";
import { parseRuInvoiceDate } from "@/lib/pdf/parser-ru";
import { normalizeMoney, normalizeSpaces } from "@/lib/pdf/shared";
import { XLSX } from "@/lib/pdf/spreadsheet";
import type {
  ParsedIncompleteLineItem,
  ParsedLineItem,
  ParsedParty,
  ParsedVatInvoice,
} from "@/lib/pdf/types";
import { allocateFooterVatAmounts } from "./footer-vat";
import { preserveIncompleteRows } from "./incomplete-rows";
import { datedRuPaymentHeader, parseOcrVatPaymentInvoice } from "./ocr-vat-payment-invoice";
import { hasConsistentPrintedAmount } from "./printed-amount";
import { mergeVisibleRuPaymentRows, readRuPaymentLayout } from "./ru-payment-layout";
import { isValidRuTaxId } from "./tax-id";

const ExactDecimal = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

export class UnsupportedRuInvoiceXlsError extends InvoiceDocumentParseError {}

const HEADER =
  /Сч[её]т(?:\s+на\s+оплату)?\s*(?:№|М[оoеe]|N[оoº°9]?)\s*([\p{L}\d./-]+)\s+от\s+(\d{1,2}\s+[а-яё]+\s+\d{4}|\d{1,2}[ \t]*[.,][ \t]*\d{1,2}[ \t]*[.,][ \t]*\d{4})(?!\d)/giu;
const PRELIMINARY_HEADER =
  /Предварительный\s+сч[её]т\s*(?:№|N[Qоo2eе]?)[\s\[|:._=-]*(\d+)[\s\S]{0,300}?Дата[\s\[|:]*(\d{1,2}[.,]\d{1,2}[.,]\d{4})/iu;
const parsePaymentDate = (date: string) =>
  parseRuInvoiceDate(
    /^\d{1,2}[ \t]*[.,]/u.test(date) ? date.replace(/[ \t]/gu, "").replace(/,/gu, ".") : date,
  );
const getRuInvoiceHeader = (text: string): RegExpMatchArray | null => {
  // A reference inside a TTN is not the heading of another invoice.
  const payment = Array.from(text.matchAll(HEADER)).find((match) => {
    const index = match.index ?? 0;
    return /^[\s|_~—-]*$/u.test(text.slice(text.lastIndexOf("\n", index) + 1, index));
  });
  return PRELIMINARY_HEADER.exec(text) ?? datedRuPaymentHeader.exec(text) ?? payment ?? null;
};

export const removeRuInvoiceHeader = (text: string): string => {
  const header = getRuInvoiceHeader(text);
  if (!header || header.index === undefined) return text;
  return text.slice(0, header.index) + text.slice(header.index + header[0].length);
};

export const getRuInvoiceIdentity = (text: string): string | null => {
  const header = getRuInvoiceHeader(text);
  if (!header?.[1] || !header[2]) return null;
  try {
    return `${header[1].replace("–", "-")}:${parsePaymentDate(header[2])}`;
  } catch {
    return null;
  }
};
const MONEY = "(\\d+(?:[ \\u00a0]\\d{3})*[,.]\\d{2})";

export const isRuPaymentInvoice = (text: string): boolean =>
  !/Сч[её]т-фактура\s*№/iu.test(text) &&
  (PRELIMINARY_HEADER.test(normalizeSpaces(text)) ||
    datedRuPaymentHeader.test(text) ||
    /Сч[её]т(?:\s+на\s+оплату)?\s*(?:№|М[оoеe]|N[оoº°9]?)\s*[\p{L}\d./-]+\s+от\s+/iu.test(text));

export const countRuPaymentInvoices = (text: string): number =>
  /Сч[её]т-фактура\s*№/iu.test(text)
    ? 0
    : Array.from(
        text.matchAll(
          /(?<![/\p{L}])(?:Предварительный\s+)?Сч[её]т(?:\s+на\s+оплату)?\s*(?:№|М[оoеe]|N[оoº°9Q2]?)/giu,
        ),
      ).length;

const required = (value: string | undefined, field: string): string => {
  if (!value) throw new InvoiceDocumentParseError(`Field not found: ${field}`);
  return value;
};

const parseParty = (block: string): ParsedParty => ({
  name: normalizeSpaces(block.split(/,?\s*ИНН\s*/iu)[0] ?? ""),
  taxId:
    block
      .match(/ИНН\s*(\d(?:[ \t]?\d){9}(?:(?:[ \t]?\d){2})?)(?![ \t]*\d)/iu)?.[1]
      ?.replace(/\s/gu, "") ?? null,
  kpp: block.match(/КПП\s*(\d{9})(?!\d)/iu)?.[1] ?? null,
});

const normalizeScannedTaxLabels = (text: string) =>
  text
    .replace(
      /(?<![\p{L}\d])И[НH]{2}[ \t]*\/[ \t]*[КK]ПП[ \t]*(\d{12}|\d{10})[ \t]*\/[ \t]*(\d{9})(?!\d)/giu,
      "ИНН/КПП $1/$2",
    )
    .replace(/(?<![\p{L}\d])И[НH]{2}(?=[ \t]*(?:\d{12}|\d{10})(?!\d))/giu, "ИНН")
    .replace(/(?<![\p{L}\d])KПП(?=[ \t]*\d{9}(?!\d))/giu, "КПП");

const invalidPartyTaxId = (party: ParsedParty): boolean =>
  party.taxId !== null && !isValidRuTaxId(party.taxId);

const lineItem = (input: {
  lineNo: number;
  description: string;
  quantity: string;
  unitName: string | null;
  unitPrice: string;
  amount: string;
  vatRate: string | null;
  vat: string;
  vatIncluded: boolean;
  rawRowText: string;
}): ParsedLineItem => {
  const amount = new ExactDecimal(normalizeMoney(input.amount));
  const vat = new ExactDecimal(input.vat);
  return {
    lineNo: input.lineNo,
    description: normalizeSpaces(input.description),
    quantity: normalizeMoney(input.quantity),
    unitName: input.unitName,
    unitPrice: normalizeMoney(input.unitPrice),
    vatRate: input.vatRate,
    lineBaseAmount: (input.vatIncluded ? amount.minus(vat) : amount).toFixed(2),
    lineVatAmount: vat.toFixed(2),
    lineTotalAmount: (input.vatIncluded ? amount : amount.plus(vat)).toFixed(2),
    rawRowText: normalizeSpaces(input.rawRowText),
    sourceRowCode: null,
    serviceCode: null,
    itemTypeCode: null,
    unitCode: null,
    benefitCode: null,
    exciseAmount: null,
    countryCode: null,
    countryName: null,
    customsDeclarationNumber: null,
  };
};

const allocateFooterVat = (
  rows: RegExpMatchArray[],
  subtotal: string,
  vatAmount: string,
  vatRate: string | null,
  vatIncluded: boolean,
) => {
  // These layouts print VAT only in the footer. Allocate it proportionally,
  // retaining the footer's rounding on the final row only for complete tables.
  const { shares, complete } = allocateFooterVatAmounts(
    rows.map((row) => normalizeMoney(row[6] ?? "0")),
    subtotal,
    vatAmount,
  );
  const lineItems = rows.map((row, index) => {
    const amount = normalizeMoney(row[6] ?? "0");
    return lineItem({
      lineNo: Number(row[1]),
      description: row[2] ?? "",
      quantity: row[3] ?? "0",
      unitName: row[4] ?? "",
      unitPrice: row[5] ?? "0",
      amount,
      vatRate,
      vat: shares[index],
      vatIncluded,
      rawRowText: row[0],
    });
  });
  return { lineItems, complete };
};

export const parseRuPaymentInvoice = (
  rawText: string,
  { visiblePdfText = false } = {},
): ParsedVatInvoice => {
  const positionedVatPayment = rawText.includes("\t")
    ? parseOcrVatPaymentInvoice(rawText, getRuInvoiceHeader(rawText), parsePaymentDate)
    : null;
  if (positionedVatPayment) return positionedVatPayment;
  const legacy = /Платель[щш]ик/iu.test(rawText) && !/Покупатель/iu.test(rawText);
  const compatible = rawText
    .split("\n")
    .map((line) => {
      const cells = line.split("\t");
      if (cells.length !== 6 || !/^\d{1,3}$/u.test(cells[0].trim())) return line;
      const [ordinal, description, unit, count, price, amount] = cells;
      return legacy
        ? `${ordinal} ${description} ${unit} ${count} ${price} ${amount}`
        : `${ordinal} ${description} ${count} ${unit} ${price} ${amount}`;
    })
    .join("\n");
  let parsed: ParsedVatInvoice;
  try {
    parsed = { ...parseRuPaymentInvoiceComplete(compatible), rawText };
  } catch (error) {
    if (
      legacy ||
      PRELIMINARY_HEADER.test(normalizeSpaces(compatible)) ||
      !(error instanceof InvoiceDocumentParseError) ||
      !/^Field not found: (?:supplier|recipient|subtotal|totalAmount|VAT summary)$/u.test(
        error.message,
      )
    )
      throw error;
    const alternate = parseRuPaymentAlternate(compatible, visiblePdfText);
    if (!alternate) throw error;
    return { ...alternate, rawText };
  }
  const observed = preserveIncompleteRows(
    parsed,
    rawText,
    scanRows(rawText),
    legacy || /В том числе/iu.test(rawText),
    legacy ? "unit-first" : "quantity-first",
  );
  if (
    !legacy &&
    observed.reviewRequired &&
    !observed.lineItems.length &&
    !observed.incompleteLineItems?.length
  ) {
    const alternate = parseRuPaymentAlternate(compatible, visiblePdfText, observed);
    if (alternate) return { ...alternate, rawText };
  }
  return observed;
};

/** Recover the rows of a reviewed digital invoice from its visible text coordinates. */
export const recoverVisibleRuPaymentRows = (text: string, positioned: string): string | null => {
  if (text === positioned) return null;
  try {
    const prior = parseRuPaymentInvoice(text);
    if (!prior.reviewRequired) return null;
    const candidate = mergeVisibleRuPaymentRows(text, positioned);
    if (!candidate || prior.lineItems.length >= candidate.rowCount) return null;
    const next = parseRuPaymentInvoice(candidate.text);
    if (
      !next.reviewRequired ||
      next.lineItems.length !== candidate.rowCount ||
      needsInvoiceReview(next)
    )
      return null;

    const header = [
      "documentType",
      "documentNumber",
      "documentDate",
      "totalAmount",
      "baseAmount",
      "vatAmount",
    ] as const;
    if (header.some((key) => prior[key] !== next[key])) return null;
    const roles = ["supplier", "recipient"] as const;
    const partyFields = ["name", "taxId", "kpp"] as const;
    if (roles.some((role) => partyFields.some((key) => prior[role][key] !== next[role][key])))
      return null;
    if (
      prior.lineItems.some((row) => {
        const updated = next.lineItems[row.lineNo - 1];
        return (
          !updated ||
          (Object.keys(row) as Array<keyof ParsedLineItem>).some(
            (key) => key !== "rawRowText" && row[key] !== updated[key],
          )
        );
      })
    )
      return null;

    const observedFields = [
      "quantity",
      "unitName",
      "unitPrice",
      "vatRate",
      "lineBaseAmount",
      "lineVatAmount",
      "lineTotalAmount",
    ] as const;
    if (
      prior.incompleteLineItems?.some((row) => {
        // A displaced cell can appear as a duplicate or out-of-range ordinal.
        if (row.sourceLineNo !== undefined && row.sourceLineNo !== row.lineNo) return false;
        const updated = next.lineItems[row.lineNo - 1];
        return (
          updated && observedFields.some((key) => row[key] !== null && row[key] !== updated[key])
        );
      })
    )
      return null;

    return candidate.text;
  } catch {
    return null;
  }
};

const parseRuPaymentAlternate = (
  rawText: string,
  visiblePdfText: boolean,
  prior?: ParsedVatInvoice,
): ParsedVatInvoice | null => {
  const header = getRuInvoiceHeader(rawText);
  if (!header || header.index === undefined) return null;
  const source = readRuPaymentLayout(
    rawText.slice(0, header.index),
    rawText.slice(header.index + header[0].length),
  );
  if (!source) return null;
  const footerVat = source.vat;
  const baseAmount =
    footerVat && source.subtotal !== null
      ? (footerVat.included
          ? new ExactDecimal(source.total).minus(footerVat.amount)
          : new ExactDecimal(source.subtotal)
        ).toFixed(2)
      : null;
  const vatAmount = footerVat?.amount ?? null;
  const documentDate = parsePaymentDate(header[2]);
  if (
    prior &&
    (!source.heading.hasCode ||
      !source.rows.length ||
      prior.documentNumber !== header[1] ||
      prior.documentDate !== documentDate ||
      prior.totalAmount !== source.total ||
      prior.baseAmount !== baseAmount ||
      prior.vatAmount !== vatAmount)
  )
    return null;
  const availableAmounts = source.rows.flatMap((row) => (row.amount === null ? [] : [row.amount]));
  const shares =
    footerVat && source.subtotal !== null
      ? allocateFooterVatAmounts(availableAmounts, source.subtotal, footerVat.amount).shares
      : [];
  const incompleteLineItems: ParsedIncompleteLineItem[] = [];
  const lineItems: ParsedLineItem[] = [];
  let amountIndex = 0;
  for (const row of source.rows) {
    const vat = row.amount !== null && footerVat ? (shares[amountIndex++] ?? null) : null;
    if (row.quantity && row.unitPrice && row.amount && footerVat && vat !== null) {
      lineItems.push({
        ...lineItem({
          lineNo: row.lineNo,
          description: row.description,
          quantity: row.quantity,
          unitName: row.unitName,
          unitPrice: row.unitPrice,
          amount: row.amount,
          vatRate: footerVat.rate,
          vat,
          vatIncluded: footerVat.included,
          rawRowText: row.raw,
        }),
        sourceRowCode: row.code,
      });
      continue;
    }
    const printed = row.amount === null ? null : new ExactDecimal(row.amount);
    incompleteLineItems.push({
      lineNo: row.lineNo,
      sourceLineNo: row.sourceLineNo,
      description: row.description,
      unitName: row.unitName,
      quantity: row.quantity,
      unitPrice: row.unitPrice,
      vatRate: footerVat?.rate ?? null,
      lineBaseAmount:
        printed && footerVat && vat !== null
          ? (footerVat.included ? printed.minus(vat) : printed).toFixed(2)
          : null,
      lineVatAmount: vat,
      lineTotalAmount:
        printed &&
        (footerVat && vat !== null
          ? (footerVat.included ? printed : printed.plus(vat)).toFixed(2)
          : source.total === source.subtotal
            ? printed.toFixed(2)
            : null),
      rawRowText: row.raw,
    });
  }
  const invoice = prior ?? {
    documentType: /на\s+оплату/iu.test(header[0]) ? "Счет на оплату" : "Счет",
    documentNumber: header[1],
    documentDate,
    supplier: source.supplier,
    recipient: source.recipient,
    totalAmount: source.total,
    baseAmount,
    vatAmount,
    rawText,
  };
  const amounts = {
    lineItems,
    baseAmount,
    vatAmount,
    totalAmount: source.total,
    incompleteLineItems,
  };
  const verifiedTextTable =
    visiblePdfText &&
    source.subtotal !== null &&
    source.count === lineItems.length &&
    [invoice.supplier, invoice.recipient].every(
      (party) => party.name && party.taxId && !invalidPartyTaxId(party),
    ) &&
    source.rows.every((row, index) => row.sourceLineNo === index + 1) &&
    !needsInvoiceReview(amounts);
  return {
    ...invoice,
    lineItems,
    ...(incompleteLineItems.length ? { incompleteLineItems } : {}),
    reviewRequired: !verifiedTextTable,
  };
};

const parseRuPaymentInvoiceComplete = (rawText: string): ParsedVatInvoice => {
  if (PRELIMINARY_HEADER.test(normalizeSpaces(rawText))) return parseRuPreliminaryInvoice(rawText);
  if (/Платель[щш]ик/iu.test(rawText) && !/Покупатель/iu.test(rawText))
    return parseRuLegacyInvoice(rawText);
  const text = normalizeSpaces(rawText).replace(
    /\((?:Исполнитель|Заказчик|3аказчик)\)\s*:/giu,
    " ",
  );
  const headers = Array.from(text.matchAll(HEADER));
  if (headers.length !== 1) throw new InvoiceDocumentParseError("Expected one RU payment invoice");
  const header = headers[0];
  const supplierBlock = text.match(
    /Поставщик\s*(?:\(Исполнитель\))?\s*:?\s*(.*?)\s+Покупатель/iu,
  )?.[1];
  const recipientBlock = text.match(
    /Покупатель\s*(?:\(Заказчик\))?\s*:?\s*(.*?)\s+(?:Основание\s*:|№\s+Товары)/iu,
  )?.[1];
  const supplier = parseParty(required(supplierBlock, "supplier"));
  const recipient = parseParty(required(recipientBlock, "recipient"));
  const subtotal = required(text.match(new RegExp(`Итого:\\s*${MONEY}`, "iu"))?.[1], "subtotal");
  const totalAmount = normalizeMoney(
    required(text.match(new RegExp(`Всего\\s+к\\s*оплате:\\s*${MONEY}`, "iu"))?.[1], "totalAmount"),
  );
  const vatMatch = text.match(
    new RegExp(`(В том числе|Сумма)\\s+НДС\\s+(\\d+(?:[,.]\\d+)?)%:\\s*${MONEY}`, "iu"),
  );
  const withoutVat = /(?:Без\s+НДС|НДС\s+не\s+облагается)/iu.test(text);
  if (!vatMatch && !withoutVat) throw new InvoiceDocumentParseError("Field not found: VAT summary");
  const vatAmount = vatMatch?.[3] ? normalizeMoney(vatMatch[3]) : "0.00";
  const vatRate = vatMatch?.[2] ? normalizeMoney(vatMatch[2]) : null;
  const vatIncluded = /^В том числе/iu.test(vatMatch?.[1] ?? "");
  const baseAmount = (
    vatIncluded
      ? new ExactDecimal(totalAmount).minus(vatAmount)
      : new ExactDecimal(normalizeMoney(subtotal))
  ).toFixed(2);
  const tableSection =
    rawText.match(/№[\s|]+Товары\s*\(работы,\s*услуги\)([\s\S]*?)\s+Итого:/iu)?.[1] ?? "";
  // Scanned table borders are often returned as pipes/brackets between numeric cells.
  // Restrict cleanup to the table, preserving party names and original source text.
  const table =
    tableSection
      .replace(/[|\]—_]/gu, " ")
      .replace(/[ \t]+/gu, " ")
      .match(/Кол-во\s+(?:Ед|En)\.?\s+Цена\s+Сумма\s+([\s\S]*)/iu)?.[1]
      ?.trim() ?? "";
  const rowChunks = table.includes("\n")
    ? table.split(/(?=\n[ \t]*\d+\s+[\p{L}«"])/u)
    : table.split(/(?<=\d[,.]\d{2})\s+(?=\d+\s+[\p{L}«"])/u);
  const rows = rowChunks.flatMap((chunk) => {
    const match = normalizeSpaces(chunk).match(
      new RegExp(
        `^(\\d+)\\s+(.*?[^№\\s])\\s+(\\d+(?:\\s+\\d{3})*(?:[,.]\\d+)?)\\s+((?:10\\^3\\s+)?[\\p{L}.]+)\\s+${MONEY}\\s+${MONEY}(.*?)$`,
        "iu",
      ),
    );
    return match ? [match] : [];
  });
  for (const row of rows) row[2] = normalizeSpaces(`${row[2]} ${row[7] ?? ""}`);
  const { lineItems, complete } = allocateFooterVat(
    rows,
    normalizeMoney(subtotal),
    vatAmount,
    vatRate,
    vatIncluded,
  );
  const expectedRows = Number(text.match(/Всего наименований\s+(\d+)/iu)?.[1] ?? lineItems.length);
  const amounts = { lineItems, baseAmount, vatAmount, totalAmount };
  return {
    documentType: /на\s+оплату/iu.test(header?.[0] ?? "") ? "Счет на оплату" : "Счет",
    documentNumber: required(header?.[1], "documentNumber"),
    documentDate: parsePaymentDate(required(header?.[2], "documentDate")),
    supplier,
    recipient,
    ...amounts,
    rawText,
    reviewRequired:
      !supplier.name ||
      !recipient.name ||
      invalidPartyTaxId(supplier) ||
      invalidPartyTaxId(recipient) ||
      expectedRows !== lineItems.length ||
      !complete ||
      rows.some(
        (row) =>
          !hasConsistentPrintedAmount(
            normalizeMoney(row[3]),
            normalizeMoney(row[5]),
            normalizeMoney(row[6]),
          ),
      ) ||
      needsInvoiceReview(amounts),
  };
};

export const parseRuInvoiceXls = (buffer: Buffer): ParsedVatInvoice => {
  const workbook = XLSX.read(buffer, { type: "buffer", codepage: 1251 });
  const sheet = workbook.Sheets[workbook.SheetNames[0] ?? ""];
  if (!sheet) throw new InvoiceDocumentParseError("XLS workbook does not contain a sheet");
  const rows = XLSX.utils
    .sheet_to_json<unknown[]>(sheet, { header: 1, defval: "" })
    .map((row) => row.map((cell) => String(cell ?? "").trim()));
  const rawText = rows.map((row) => row.join(" ")).join("\n");
  const header = Array.from(rawText.matchAll(HEADER));
  if (header.length !== 1)
    throw new UnsupportedRuInvoiceXlsError("Unsupported RU XLS invoice header");
  const labelValue = (label: RegExp): string | undefined => {
    for (const row of rows) {
      const column = row.findIndex((cell) => label.test(cell));
      if (column >= 0) return row.slice(column + 1).find(Boolean);
    }
    return undefined;
  };
  const supplier = parseParty(required(labelValue(/^Поставщик\s*:/iu), "supplier"));
  const supplierIds = labelValue(/^ИНН\/КПП\s*:/iu)?.split("/");
  supplier.taxId = supplierIds?.[0] ?? null;
  supplier.kpp = supplierIds?.[1] ?? null;
  const recipient = parseParty(required(labelValue(/^Платель[щш]ик\s*:/iu), "recipient"));
  const tableStart = rows.findIndex((row) => row.includes("ПРЕДМЕТ СЧЕТА"));
  if (tableStart < 0) throw new InvoiceDocumentParseError("Unsupported RU XLS invoice table");
  const columns = (rows[tableStart] ?? []).flatMap((value, index) => (value ? [index] : []));
  const cells = rows.slice(tableStart + 1).map((row) => columns.map((column) => row[column] ?? ""));
  const lineItems: ParsedLineItem[] = [];
  for (const row of cells) {
    if (/^ИТОГО/iu.test(row[0] ?? "")) break;
    if (!/^\d+$/u.test(row[0] ?? "") || !/\p{L}/u.test(row[1] ?? "")) continue;
    lineItems.push(
      lineItem({
        lineNo: Number(row[0]),
        description: (row[1] ?? "").replace(/^\d+\s+/u, ""),
        unitName: row[2] ?? "",
        quantity: required(row[3], "quantity"),
        unitPrice: required(row[4], "unitPrice"),
        vatRate: row[5]?.replace("%", "") ?? null,
        vat: normalizeMoney(required(row[6], "lineVatAmount")),
        amount: required(row[7], "lineTotalAmount"),
        vatIncluded: true,
        rawRowText: row.join(" | "),
      }),
    );
  }
  const totals = cells.find((row) => /^ИТОГО/iu.test(row[0] ?? ""));
  const vatAmount = new ExactDecimal(normalizeMoney(required(totals?.[6], "vatAmount"))).toFixed(2);
  const totalAmount = new ExactDecimal(
    normalizeMoney(required(totals?.[7], "totalAmount")),
  ).toFixed(2);
  const baseAmount = new ExactDecimal(totalAmount).minus(vatAmount).toFixed(2);
  const amounts = { lineItems, vatAmount, totalAmount, baseAmount };
  return {
    documentType: "Счет",
    documentNumber: required(header[0]?.[1], "documentNumber"),
    documentDate: parsePaymentDate(required(header[0]?.[2], "documentDate")),
    supplier,
    recipient,
    ...amounts,
    rawText,
    reviewRequired:
      invalidPartyTaxId(supplier) || invalidPartyTaxId(recipient) || needsInvoiceReview(amounts),
  };
};

// Older unit-first forms are often scans. Preserve readable fields, but require
// review: the OCR can omit whole rows even when the footer remains readable.
const parseRuLegacyInvoice = (rawText: string): ParsedVatInvoice => {
  const text = normalizeSpaces(rawText);
  const headers = Array.from(text.matchAll(HEADER));
  if (headers.length !== 1) throw new InvoiceDocumentParseError("Expected one RU payment invoice");
  const header = headers[0];
  const supplierName =
    text.match(/Продавец\s+(.*?)\s+Адрес/iu)?.[1] ?? text.split(/\s+Адрес\s*:/iu)[0];
  const supplier = parseParty(required(supplierName, "supplier"));
  const supplierRequisites = normalizeScannedTaxLabels(text.slice(0, header?.index));
  supplier.taxId =
    supplierRequisites.match(/ИНН\s*(\d{12}|\d{10})(?!\d)/iu)?.[1] ??
    supplierRequisites.match(/ИНН\/КПП\s*(\d{12}|\d{10})\//iu)?.[1] ??
    null;
  supplier.kpp =
    supplierRequisites.match(/КПП\s*(\d{9})(?!\d)/iu)?.[1] ??
    supplierRequisites.match(/ИНН\/КПП\s*\d+\/(\d{9})(?!\d)/iu)?.[1] ??
    null;
  const recipient = parseParty(
    normalizeScannedTaxLabels(
      required(
        text.match(/Платель[щш]ик\s*[:—-]?\s*(.*?)\s+(?:Грузополучатель|Адрес)/iu)?.[1],
        "recipient",
      ),
    ),
  );
  const money = "(\\d+(?:[ '\\u00a0]\\d{3})*\\s*\\s*[.,-]\\s*\\d{2})";
  const amount = (value: string | undefined, field: string) =>
    normalizeMoney(
      required(value, field)
        .replace(/'/gu, "")
        .replace(/-(\d{2})$/u, ".$1"),
    );
  const separatedTotals = text.match(
    new RegExp(
      `Итого:\\s*Итого НДС:\\s*Всего\\s+к\\s*оплате:\\s*${money}\\s+${money}\\s+${money}`,
      "iu",
    ),
  );
  const columnTotals = text.match(
    new RegExp(`${money}\\s+${money}\\s*[\\]|]?\\s*Всего\\s+[пn][оo]\\s+счету`, "iu"),
  );
  const vatAmount = amount(
    text.match(new RegExp(`Итого НДС:\\s*${money}`, "iu"))?.[1] ??
      separatedTotals?.[2] ??
      columnTotals?.[1],
    "vatAmount",
  );
  const totalAmount = amount(
    text.match(new RegExp(`Всего\\s+к\\s*оплате:\\s*[.~|_—]*\\s*${money}`, "iu"))?.[1] ??
      separatedTotals?.[3] ??
      columnTotals?.[2],
    "totalAmount",
  );
  const baseAmount = new ExactDecimal(totalAmount).minus(vatAmount).toFixed(2);
  const tableRows = Array.from(
    text.matchAll(
      new RegExp(
        `(?:^|\\s)(\\d+)\\s*\\|?\\s*(Печать.*?)\\s+(шт|экз)\\s+(\\d+(?:\\s+\\d{3})*)\\s+${money}\\s+${money}`,
        "giu",
      ),
    ),
  );
  // Reorder the unit-first columns into the same shape as the modern form.
  const orderedRows = tableRows.map(
    (row) =>
      [
        row[0],
        row[1],
        row[2],
        row[4],
        row[3],
        amount(row[5], "unitPrice"),
        amount(row[6], "lineTotalAmount"),
      ] as RegExpMatchArray,
  );
  const parsedRows = parseRuScanRows(rawText);
  const originalRows = parsedRows.length ? parsedRows : orderedRows;
  const explicitRows = explicitRuScanRows(rawText);
  const recoveredExplicit =
    !explicitRows.length && !originalRows.length
      ? recoverSingleRuVatRow(rawText, totalAmount, vatAmount)
      : null;
  const printedCount = text.match(/Всего наименований\s+(\d+)/iu)?.[1];
  const recovered =
    !explicitRows.length && printedCount && originalRows.length < Number(printedCount)
      ? recoverRuScanRows(rawText, originalRows, Number(printedCount), totalAmount)
      : null;
  const { lineItems: allocated } = allocateFooterVat(
    recovered ?? originalRows,
    totalAmount,
    vatAmount,
    null,
    true,
  );
  const resolvedLines = recoveredExplicit
    ? [recoveredExplicit]
    : explicitRows.length
      ? explicitRows
      : allocated;
  return {
    documentType: "Счет",
    documentNumber: required(header?.[1], "documentNumber"),
    documentDate: parsePaymentDate(required(header?.[2], "documentDate")),
    supplier,
    recipient,
    baseAmount,
    vatAmount,
    totalAmount,
    lineItems: resolvedLines,
    rawText,
    reviewRequired:
      recoveredExplicit !== null ||
      recovered !== null ||
      needsInvoiceReview({ lineItems: resolvedLines, baseAmount, vatAmount, totalAmount }) ||
      !supplier.taxId ||
      invalidPartyTaxId(supplier) ||
      invalidPartyTaxId(recipient) ||
      resolvedLines.some((line) => {
        // Printed unit prices may be rounded to kopecks; apply the same bound as cell OCR.
        const printedAmount = explicitRows.length ? line.lineBaseAmount : line.lineTotalAmount;
        return !hasConsistentPrintedAmount(
          line.quantity,
          line.unitPrice,
          printedAmount ?? line.lineBaseAmount,
        );
      }) ||
      Number(printedCount ?? resolvedLines.length) !== resolvedLines.length,
  };
};

const SCAN_UNIT = "(?:[шw][тtгr]|[eе][tт]|экз|TM)";
const SCAN_COUNT = "(\\d+(?:[ \\t]+\\d{3})*(?:[.,]\\d+)?)";
const SCAN_MONEY = "(\\d+(?:[ \\u00a0]\\d{3})*\\s*[.,-]\\s*\\d{2})";
const scanAmount = (value: string) => normalizeMoney(value).replace(/-(\d{2})$/u, ".$1");
const scanRows = (rawText: string): Array<{ lineNo: number; body: string }> => {
  const text = rawText
    .replace(/\r/gu, "")
    .replace(/(^|\n)[ \t|_.,„—-]*З(?=\s+(?:\d{2,}\s+)?(?:Печать|Журнал|Газета))/giu, "$13");
  const starts = Array.from(
    text.matchAll(
      /(?:^|\n)[ \t|_.,„—-]*(\d{1,3})[.| _—-]*\s*(?=(?:\d{2,}\s+)?(?:Печать|Журнал|Газета))/giu,
    ),
  );
  return starts.map((match, index) => ({
    lineNo: Number(match[1]),
    body:
      text
        .slice((match.index ?? 0) + match[0].length, starts[index + 1]?.index ?? text.length)
        .split(/(?:Итого|Всего\s+(?:к|по))/iu)[0] ?? "",
  }));
};
function parseRuScanRow({
  lineNo,
  body,
}: ReturnType<typeof scanRows>[number]): RegExpMatchArray | null {
  const match = body.match(
    new RegExp(
      `^([\\s\\S]*?)\\s+(${SCAN_UNIT})\\s+(\\d+(?:\\s+\\d{3})*(?:[.,]\\d+)?)\\s+${SCAN_MONEY}\\s*[|]?\\s*${SCAN_MONEY}([\\s\\S]*)$`,
      "iu",
    ),
  );
  if (!match) return null;
  const description = normalizeSpaces(`${match[1]} ${match[6] ?? ""}`).replace(/^\d+\s+/u, "");
  return [
    body,
    String(lineNo),
    description,
    match[3],
    "шт",
    scanAmount(match[4] ?? "0"),
    scanAmount(match[5] ?? "0"),
  ] as RegExpMatchArray;
}

const parseRuScanRows = (rawText: string): RegExpMatchArray[] =>
  scanRows(rawText).flatMap((fragment) => {
    const row = parseRuScanRow(fragment);
    return row ? [row] : [];
  });

function recoverRuScanRows(
  rawText: string,
  existing: RegExpMatchArray[],
  count: number,
  total: string,
): RegExpMatchArray[] | null {
  const text = rawText.replace(/\r/gu, "");
  const heading = text.search(/^[ \t|]*(?:№[ \t|]+)?Наименование(?=[ \t|]|$)/imu);
  if (heading < 0) return null;
  const section = text.slice(heading);
  const footer = new RegExp(`^[ \\t|]*Итого:[ \\t|]*${SCAN_MONEY}[ \\t|]*$`, "imu").exec(section);
  if (!footer || scanAmount(footer[1]) !== total) return null;
  const table = section.slice(0, footer.index);
  if (!/Единица/iu.test(table) || !/Цена[ \t]+Сумма/iu.test(table)) return null;

  const fragments = scanRows(table);
  if (fragments[0]?.lineNo === 2) {
    const second = /^[ \t|]*2[.| \t—-]*(?=(?:Печать|Журнал|Газета))/imu.exec(table);
    const first = second && table.slice(0, second.index).trimEnd().split("\n").at(-1)?.trim();
    if (first && /^(?:Печать|Журнал|Газета)\s/iu.test(first))
      fragments.unshift({ lineNo: 1, body: first });
  }
  if (fragments.length !== count) return null;
  const wrapped = new RegExp(
    `^([^\\n]*№)[ \\t]+${SCAN_COUNT}[ \\t]+${SCAN_MONEY}[ \\t]*\\n[ \\t]*(\\d{1,4})[ \\t]+(${SCAN_UNIT})[ \\t]+${SCAN_MONEY}$`,
    "iu",
  );
  const recovered: RegExpMatchArray[] = [];
  for (const [index, fragment] of fragments.entries()) {
    if (fragment.lineNo !== index + 1) return null;
    let row = parseRuScanRow(fragment);
    if (!row) {
      const match = wrapped.exec(fragment.body.trim());
      if (!match) return null;
      const [, description, quantity, price, issue, unit, amount] = match;
      row = parseRuScanRow({
        ...fragment,
        body: `${description} ${issue} ${unit} ${quantity} ${price} ${amount}`,
      });
      if (row) row[0] = fragment.body;
    }
    if (!row || !hasConsistentPrintedAmount(normalizeMoney(row[3]), row[5], row[6])) return null;
    recovered.push(row);
  }
  // A missing ordinal or a split description is safe to rebuild only if the
  // existing rows, the printed count and all independently read amounts agree.
  if (
    existing.some((row) =>
      row.slice(1, 7).some((value, index) => recovered[Number(row[1]) - 1]?.[index + 1] !== value),
    )
  )
    return null;
  const sum = recovered.reduce((value, row) => value.plus(row[6]), new ExactDecimal(0));
  return sum.eq(total) ? recovered : null;
}
const explicitRuScanRows = (rawText: string): ParsedLineItem[] =>
  scanRows(rawText).flatMap(({ lineNo, body }) => {
    const match = body.match(
      new RegExp(
        `^([\\s\\S]*?)\\s+${SCAN_UNIT}\\s+(\\d+(?:\\s+\\d{3})*(?:[.,]\\d+)?)\\s+${SCAN_MONEY}\\s+(\\d{1,2})(?:%|8)\\s*[—|]?\\s*${SCAN_MONEY}\\s*[|]?\\s*${SCAN_MONEY}([\\s\\S]*)$`,
        "iu",
      ),
    );
    if (!match) return [];
    return [
      lineItem({
        lineNo,
        description: normalizeSpaces(
          `${match[1]} ${/[\p{L}\d]/u.test(match[7] ?? "") ? match[7] : ""}`,
        )
          .replace(/^\d+\s+/u, "")
          .replace(/[|\]]+$/u, "")
          .trim(),
        unitName: "шт",
        quantity: match[2] ?? "0",
        unitPrice: scanAmount(match[3] ?? "0"),
        vatRate: match[4] ?? null,
        vat: scanAmount(match[5] ?? "0"),
        amount: scanAmount(match[6] ?? "0"),
        vatIncluded: true,
        rawRowText: body,
      }),
    ];
  });

function recoverSingleRuVatRow(rawText: string, total: string, vat: string): ParsedLineItem | null {
  if (!/ПРЕДМЕТ[ \t]+СЧЕТА[^\r\n]*[ЕE][дd]\.[^\r\n]*Цена[^\r\n]*Сумма[ \t]+НДС/iu.test(rawText))
    return null;
  const footerRates = Array.from(rawText.matchAll(/^\s*В том числе НДС[ \t]+(\d{1,2})[ \t]*%/gimu));
  const fragments = scanRows(rawText);
  if (footerRates.length !== 1 || fragments.length !== 1 || fragments[0].lineNo !== 1) return null;
  const { body } = fragments[0];
  const match = new RegExp(
    `^([^\\n]+?)\\s+(${SCAN_UNIT}|W)[ \\t]+${SCAN_COUNT}[ \\t]+${SCAN_MONEY}[ \\t]+(\\d{1,2})[ \\t]*[%68][ \\t]+${SCAN_MONEY}[ \\t]+${SCAN_MONEY}$`,
    "iu",
  ).exec(body.trim());
  if (!match || match[5] !== footerRates[0][1]) return null;
  const [, description, unit, quantity, price, rate, rowVat, rowTotal] = match;
  const unitPrice = scanAmount(price);
  const gross = new ExactDecimal(total);
  const taxRate = new ExactDecimal(rate);
  const base = gross.minus(vat);
  // The footer independently confirms the rate and both money columns.
  if (
    scanAmount(rowVat) !== vat ||
    scanAmount(rowTotal) !== total ||
    !gross.times(taxRate).div(taxRate.plus(100)).toDecimalPlaces(2).eq(vat) ||
    !hasConsistentPrintedAmount(normalizeMoney(quantity), unitPrice, base.toFixed(2))
  )
    return null;
  return lineItem({
    lineNo: 1,
    description,
    quantity,
    unitName: /^экз$/iu.test(unit) ? "экз" : "шт",
    unitPrice,
    amount: total,
    vat,
    vatRate: rate,
    vatIncluded: true,
    rawRowText: body,
  });
}

const preliminaryFooterLabel = /Всего\s+к\s*оплате:/iu;
const preliminaryPayerLine = /(?:^|\n)[ \t|]*Платель[щш]ик[ \t:—-]+([^\r\n]*)/iu;
const preliminaryTableLabel = /(?:^|\s)(?:Наименование заказа|Тираж|Всего к оплате)(?=\s|:|$)/iu;
function readPreliminaryPayer(rawText: string, normalized: string): string | undefined {
  const line = preliminaryPayerLine.exec(rawText);
  if (line?.[1].trim() && !preliminaryTableLabel.test(line[1])) {
    const following = rawText
      .slice(line.index + line[0].length)
      .match(/^(?:\r?\n[ \t|]*(?:ИНН|[КK]ПП)[ \t:]+\d{9,12}(?!\d)[^\r\n]*)+/iu)?.[0];
    return normalizeSpaces(`${line[1]} ${following ?? ""}`).replace(
      /([\p{L}\d]["»”])(?=\p{L})/gu,
      "$1 ",
    );
  }
  return normalized.match(/Платель[щш]ик\s+([\s\S]*?)\s+№\s+/iu)?.[1];
}

function readClippedPreliminaryFooter(rawText: string, rows: RegExpMatchArray[]) {
  const footers = [...rawText.matchAll(/^[ \t|]*Всего[ \t]+к[ \t]*оплате:[ \t|]*([^\r\n]+)$/gimu)];
  if (footers.length !== 1 || rows.length !== 1) return null;
  const amountColumns = `${MONEY}[ \t|]+${MONEY}[ \t|]+(.+)`;
  const footer = new RegExp(`^${amountColumns}$`, "u").exec(footers[0][1].trim());
  const [row] = rows;
  if (!footer || !/[\p{L}]/u.test(row[2])) return null;
  const quantity = new ExactDecimal(row[3]).times(row[4]).toFixed(0);
  if (quantity === "0") return null;
  const detail = new RegExp(
    `^${quantity.split("").join("[ \\t]*")}[ \\t|]+${amountColumns}$`,
    "u",
  ).exec(row[5].trim());
  if (!detail) return null;
  const base = normalizeMoney(footer[1]);
  const vat = normalizeMoney(footer[2]);
  if (base !== normalizeMoney(detail[1]) || vat !== normalizeMoney(detail[2])) return null;
  const gross = new ExactDecimal(base).plus(vat).toFixed(2);
  const [units, cents] = gross.split(".");
  const matchesGross = (value: string, digits: number) => {
    const visible = /^(\d+(?:[ \t]\d{3})*)(?:[,.](\d{0,2}))?$/u.exec(value.trim());
    return (
      visible !== null &&
      visible[1].replace(/\s/gu, "") === units &&
      (visible[2]?.length ?? 0) <= digits &&
      cents.startsWith(visible[2] ?? "")
    );
  };
  // The printed integer part must be fully visible in both places. Only supply
  // cropped cents that agree with the repeated base and VAT; always require review.
  return matchesGross(footer[3], 1) && matchesGross(detail[3], 2) ? { base, vat, gross } : null;
}

const parseRuPreliminaryInvoice = (rawText: string): ParsedVatInvoice => {
  const text = normalizeSpaces(rawText);
  const header = PRELIMINARY_HEADER.exec(text);
  const buyerStart = text.search(/(?:Заказчик|Платель[щш]ик)\s*[:—-]?\s+/iu);
  const supplierText = text.slice(0, buyerStart >= 0 ? buyerStart : (header?.index ?? 0));
  const supplierName = supplierText.match(/(Акционерное общество[\s\S]+?)\s+\d{6}/iu)?.[1] ?? "";
  const supplier: ParsedParty = {
    ...parseParty(normalizeScannedTaxLabels(supplierText)),
    name: supplierName,
  };
  const recipient = parseParty(
    normalizeScannedTaxLabels(required(readPreliminaryPayer(rawText, text), "recipient")),
  );
  const tableRaw = text.slice(text.search(/Платель[щш]ик/iu));
  const tableText = tableRaw.replace(
    /(?:^|\s)([\dОоOЗз]{2,})\s*[XХxх]\s*(\d+)(?=\s)/gu,
    (_match, count: string, copies: string) =>
      ` ${count.replace(/[ОоO]/gu, "0").replace(/[Зз]/gu, "3")}X${copies}`,
  );
  // Do not read a cropped integer in the last column as an order number
  // followed by the first word of the footer.
  const tableBody = tableText.split(preliminaryFooterLabel, 1)[0];
  const rows = Array.from(
    tableBody.matchAll(
      /(?:^|\s)(\d{5,8})(?!\d)\s*[—|]?\s*(.*?)\s+(\d+)\s*[XХxх]\s*(\d+)\s*[—|]?\s*(.*?)(?=\s+\d{5,8}\s+[\p{L}]|$)/giu,
    ),
  );
  const footer = text.match(
    new RegExp(
      `${preliminaryFooterLabel.source}[\\s|—]*${MONEY}[\\s|\\]_.—]+${MONEY}[\\s|\\]_.—]+${MONEY}`,
      "iu",
    ),
  );
  const recovered = footer ? null : readClippedPreliminaryFooter(rawText, rows);
  const baseAmount = recovered?.base ?? normalizeMoney(required(footer?.[1], "baseAmount"));
  const vatAmount = recovered?.vat ?? normalizeMoney(required(footer?.[2], "vatAmount"));
  const totalAmount = recovered?.gross ?? normalizeMoney(required(footer?.[3], "totalAmount"));
  let uncertainNumbers = recovered !== null || tableRaw !== tableText;
  const incompleteLineItems: ParsedIncompleteLineItem[] = [];
  const lineItems = rows.flatMap((row, index) => {
    const expectedQuantity = new ExactDecimal(row[3]).times(row[4]).toFixed(0);
    const numericColumns = (row[5] ?? "").replace(
      /((?:\d{1,3}(?:\s+\d{3})+|\d+))\s+[oо]{2}(?=\W|$)/giu,
      "$1,00",
    );
    uncertainNumbers ||= numericColumns !== row[5];
    if (new ExactDecimal(expectedQuantity).lte(0)) return [];
    let columns = numericColumns.match(
      new RegExp(
        `^${expectedQuantity.split("").join("\\s*")}\\s+${MONEY}[\\s|\\]_.—)!]+${MONEY}[\\s|\\]_.—)!]+${MONEY}`,
        "u",
      ),
    );
    if (!columns) {
      // A missing gross total can be calculated from the printed base and VAT.
      // Keep the original row and require review rather than treating it as read.
      const amounts = numericColumns.match(
        new RegExp(
          `^${expectedQuantity.split("").join("\\s*")}\\s+${MONEY}[\\s|\\]_.—)!]+${MONEY}`,
          "u",
        ),
      );
      if (!amounts) {
        const readableTail = numericColumns.match(
          new RegExp(`(?:^|[\\s|])${MONEY}[\\s|\\]_.—)!]+${MONEY}[\\s|\\]_.—)!]*$`, "u"),
        );
        incompleteLineItems.push({
          lineNo: index + 1,
          sourceLineNo: null,
          description: row[2]?.trim() ?? "",
          unitName: "шт",
          quantity: expectedQuantity,
          unitPrice: null,
          vatRate: null,
          lineBaseAmount: null,
          lineVatAmount: readableTail ? normalizeMoney(readableTail[1]) : null,
          lineTotalAmount: readableTail ? normalizeMoney(readableTail[2]) : null,
          rawRowText: row[0],
        });
        uncertainNumbers = true;
        return [];
      }
      const calculated = new ExactDecimal(normalizeMoney(amounts[1]))
        .plus(normalizeMoney(amounts[2]))
        .toFixed(2);
      columns = [amounts[0], amounts[1], amounts[2], calculated] as RegExpMatchArray;
      uncertainNumbers = true;
    }
    uncertainNumbers ||= !new ExactDecimal(normalizeMoney(columns[1]))
      .plus(normalizeMoney(columns[2]))
      .eq(normalizeMoney(columns[3]));
    return [
      {
        ...lineItem({
          lineNo: index + 1,
          description: row[2] ?? "",
          quantity: expectedQuantity,
          unitName: "шт",
          unitPrice: new ExactDecimal(normalizeMoney(columns[1]))
            .div(expectedQuantity)
            .toDecimalPlaces(10)
            .toString(),
          amount: columns[3],
          vat: normalizeMoney(columns[2]),
          vatRate: null,
          vatIncluded: true,
          rawRowText: row[0],
        }),
        sourceRowCode: row[1],
      },
    ];
  });
  return {
    documentType: "Предварительный счет",
    documentNumber: required(header?.[1], "documentNumber"),
    documentDate: parseRuInvoiceDate(required(header?.[2], "documentDate").replace(/,/gu, ".")),
    supplier,
    recipient,
    baseAmount,
    vatAmount,
    totalAmount,
    lineItems,
    ...(incompleteLineItems.length ? { incompleteLineItems } : {}),
    rawText,
    reviewRequired:
      !supplierName ||
      !supplier.taxId ||
      invalidPartyTaxId(supplier) ||
      invalidPartyTaxId(recipient) ||
      uncertainNumbers ||
      needsInvoiceReview({ lineItems, baseAmount, vatAmount, totalAmount }),
  };
};
