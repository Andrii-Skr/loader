import Decimal from "decimal.js";
import { z } from "zod";
import { getRuInvoiceIdentity } from "./invoice-ru";
import { parseRuInvoiceDate } from "./parser-ru";
import { isValidRuTaxId } from "./tax-id";

const vatTitle = /(?:^|\n)[\s|\[\]_]*Сч[её]т[\s-]*фактура\s*(?:№|N(?:e|o)?|М[ео])/iu;

export const isInvoiceAttachmentPage = (text: string): boolean => {
  const heading =
    /(?:^|\n)[ \t]*(?:товарно[\s-]*транспортная|транспортная|товарная)\s+накладная(?=[ \t]|$)/imu.exec(
      text,
    );
  // An attachment title must precede any invoice heading; references in notes are not titles.
  return heading !== null && getRuInvoiceIdentity(text.slice(0, heading.index)) === null;
};

/** Orientation evidence only; a VAT invoice remains an independent document by default. */
export const financialPageStructureScore = (text: string): number => {
  const heading = vatTitle.exec(text);
  if (!heading || getRuInvoiceIdentity(text.slice(0, heading.index))) return 0;
  const seller = /ИНН\s*\/\s*КПП\s+продавца[: ]+\d{10,12}/iu.test(text);
  const buyer = /ИНН\s*\/\s*КПП\s+покупателя[: ]+\d{10,12}/iu.test(text);
  const footer = /Всего\s+к\s*оплате[^\n]*(?:\d[.,]\d{2}[^\n]*){3}/iu.test(text);
  return 3 + Number(seller) + Number(buyer) + Number(footer) * 2;
};

export const isRuTransferDocumentPage = (text: string): boolean => {
  if (financialPageStructureScore(text) > 0) return true;
  // In a UPD, OCR can put the first word of the left column on the same line as the fiscal heading.
  const heading =
    /(?:^|\n)[ \t|]*Универсальный(?:[ \t]+Сч[её]т[ \t\-–—‑]*фактура[ \t]*(?:№|N(?:e|o)?|М[ео])|\s+передаточный\s+документ)(?=\s|\d|$)/iu.exec(
      text,
    );
  return heading !== null && getRuInvoiceIdentity(text.slice(0, heading.index)) === null;
};

export const isRuTransferContinuationPage = (text: string): boolean =>
  /(?:^|\n)[ \t|]*Наименование\s+экономического\s+субъекта\s*[-–—]\s*составителя\s+документа/iu.test(
    text,
  ) && /\[(?:14|19)\]|М\.[ \t]*П\./iu.test(text);

const vatEvidenceSchema = z
  .object({
    seller: z.string().refine(isValidRuTaxId),
    buyer: z.string().refine(isValidRuTaxId),
    sellerKpp: z
      .string()
      .regex(/^\d{9}$/u)
      .optional(),
    buyerKpp: z
      .string()
      .regex(/^\d{9}$/u)
      .optional(),
    date: z.string(),
    base: z.string().regex(/^\d{1,13}\.\d{2}$/u),
    vat: z.string().regex(/^\d{1,13}\.\d{2}$/u),
    gross: z.string().regex(/^\d{1,13}\.\d{2}$/u),
  })
  .refine((value) => new Decimal(value.base).plus(value.vat).eq(value.gross));

const vatPartySchema = z.object({
  taxId: z
    .string()
    .regex(/^(?:\d{10}|\d{12})$/u)
    .refine(isValidRuTaxId),
  kpp: z
    .string()
    .regex(/^\d{9}$/u)
    .optional(),
});
const readVatParty = (text: string, role: "продавца" | "покупателя") => {
  const fields = [...text.matchAll(new RegExp(`ИНН\\s*\\/\\s*КПП\\s+${role}[: ]+`, "giu"))];
  if (!fields.length) return null;
  const parties = fields.map((field) => {
    if (field.index === undefined) return null;
    const value = text.slice(field.index + field[0].length).split("\n", 1)[0];
    const match = value.match(
      /^[ \t'"‚‘’«»“”]*([\d \t]+)(?![ \t]*\d)(?:[ \t]*\/[ \t]*(\d{9})(?![\p{L}\d])|(?![\p{L}\d]|[ \t]*\/))/u,
    );
    if (!match) return null;
    const parsed = vatPartySchema.safeParse({
      taxId: match[1].replace(/[ \t]/gu, ""),
      kpp: match[2],
    });
    return parsed.success ? parsed.data : null;
  });
  if (parties.some((party) => party === null)) return null;
  const values = new Set(parties.map((party) => JSON.stringify(party)));
  return values.size === 1 ? parties[0] : null;
};

/** Explicit printed VAT totals and party roles, used only within payment-invoice bundles. */
export const getSupportingVatEvidence = (text: string) => {
  if (!financialPageStructureScore(text)) return null;
  const titles = [...text.matchAll(new RegExp(vatTitle.source, "giu"))];
  if (titles.length !== 1) return null;
  const [title] = titles;
  const header = text
    .slice(title.index + title[0].length)
    .match(/^\s*\d+\s+(?:от|or)\s+(\d{1,2}\s+[а-яё]+\s+\d{4}|\d{1,2}\.\d{1,2}\.\d{4})(?!\d)/iu);
  const seller = readVatParty(text, "продавца");
  const buyer = readVatParty(text, "покупателя");
  const footers = [...text.matchAll(/Всего\s+к\s*оплате(?:\s*\(9\))?([^\n]*)/giu)];
  if (!header || !seller || !buyer || footers.length !== 1) return null;
  const footer = footers[0][1].replace(/[|\[\]]/gu, " ").trim();
  const token = "(\\d+(?:[ \\u00a0]\\d{3})*[.,]\\d{2})";
  const amounts = footer.match(
    new RegExp(`^${token}\\s+(?:[ХXxх]+|[Жж][оo]?)?\\s*${token}\\s+${token}\\s*$`, "u"),
  );
  if (!amounts) return null;
  try {
    const result = vatEvidenceSchema.safeParse({
      seller: seller.taxId,
      buyer: buyer.taxId,
      sellerKpp: seller.kpp,
      buyerKpp: buyer.kpp,
      date: parseRuInvoiceDate(header[1]),
      ...Object.fromEntries(
        ["base", "vat", "gross"].map((key, index) => [
          key,
          amounts[index + 1].replace(/\s/gu, "").replace(",", "."),
        ]),
      ),
    });
    return result.success ? result.data : null;
  } catch {
    return null;
  }
};
