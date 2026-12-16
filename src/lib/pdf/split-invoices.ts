import { createHash } from "node:crypto";
import Decimal from "decimal.js";
import { PDFDocument } from "pdf-lib";

import { ocrPreviewMaxBytes } from "@/lib/documents/ocr-preview";
import { getOcrFileFormat } from "@/lib/files/ocr-file-format";
import {
  PdfExtractionError,
  type PdfPageDetails,
  extractPdfPageDetails,
  extractVisiblePdfPages,
} from "./extract-pdf-text";
import { needsInvoiceReview } from "./integrity";
import { getRuInvoiceIdentity, removeRuInvoiceHeader } from "./invoice-ru";
import { invoiceOcrEnabled } from "./ocr-config";
import {
  financialPageStructureScore,
  getSupportingVatEvidence,
  isInvoiceAttachmentPage,
  isRuTransferContinuationPage,
  isRuTransferDocumentPage,
} from "./page-kind";
import {
  corroboratesPaymentOrder,
  getPaymentOrderEvidence,
  isPaymentOrderPage,
} from "./payment-order";
import { detectAndParseDocument } from "./registry";
import { isValidRuTaxId } from "./tax-id";

type ExtractionSource = "rust" | "legacy" | "text";
type ExtractedPages = { pages: PdfPageDetails[]; source: ExtractionSource };

// Counterparty confirmation resubmits the source file. Reuse OCR and in-flight work.
const pageCache = new Map<string, { expiresAt: number; extraction: Promise<ExtractedPages> }>();
const getCachedPages = async (
  bytes: Uint8Array,
  engine: ExtractionSource,
  load: () => Promise<ExtractedPages>,
): Promise<ExtractedPages> => {
  const key = `${engine}:${createHash("sha256").update(bytes).digest("hex")}`;
  const now = Date.now();
  for (const [hash, entry] of pageCache) {
    if (entry.expiresAt <= now) pageCache.delete(hash);
  }
  const cached = pageCache.get(key);
  if (cached) return cached.extraction;
  while (pageCache.size >= 4) {
    const oldest = pageCache.keys().next().value;
    if (oldest !== undefined) pageCache.delete(oldest);
  }
  const entry = { expiresAt: now + 10 * 60 * 1000, extraction: load() };
  pageCache.set(key, entry);
  try {
    const extraction = await entry.extraction;
    if (
      extraction.pages.reduce((length, page) => length + page.text.length, 0) > 1_000_000 &&
      pageCache.get(key) === entry
    )
      pageCache.delete(key);
    return extraction;
  } catch (error) {
    if (pageCache.get(key) === entry) pageCache.delete(key);
    throw error;
  }
};

type InvoicePages = {
  pageNumbers: number[];
  text: string;
  identity: string | null;
  reviewRequired?: true;
};

/** Split at invoice headers and associate supporting pages without parsing them as invoice text. */
export const groupInvoicePages = (pages: string[], details?: PdfPageDetails[]): InvoicePages[] => {
  const groups: InvoicePages[] = [];
  const vatPages: Array<{ page: number; text: string }> = [];
  const paymentOrders: Array<{ page: number; text: string }> = [];
  const resolvedAttachments = new Set<number>();
  const paymentBundle = pages.some(
    (text) =>
      getRuInvoiceIdentity(text) !== null &&
      !isInvoiceAttachmentPage(text) &&
      !isPaymentOrderPage(text),
  );
  const attachments: Array<{ page: number; text: string; owner: InvoicePages }> = [];
  for (const [index, text] of pages.entries()) {
    const paymentOrder = isPaymentOrderPage(text);
    if (paymentBundle && paymentOrder) {
      paymentOrders.push({ page: index + 1, text });
      continue;
    }
    if (paymentBundle && financialPageStructureScore(text) > 0) {
      vatPages.push({ page: index + 1, text });
      continue;
    }
    const attachment = isInvoiceAttachmentPage(text);
    const identity = attachment || paymentOrder ? null : getRuInvoiceIdentity(text);
    let current = groups.at(-1);
    if (!current || (identity && current.identity && identity !== current.identity)) {
      current = { pageNumbers: [], text: "", identity };
      groups.push(current);
    }
    current.pageNumbers.push(index + 1);
    if (attachment) attachments.push({ page: index + 1, text, owner: current });
    if (!attachment) {
      // Repeated headers identify the same invoice, rather than another document.
      const continuation =
        identity && identity === current.identity && current.text
          ? removeRuInvoiceHeader(text)
          : text;
      current.text = [current.text, continuation].filter(Boolean).join("\n\n");
      current.identity ??= identity;
    }
  }
  const identities = groups.flatMap((group) => {
    try {
      const { parsed } = detectAndParseDocument(group.text);
      return [{ group, parsed, supplier: parsed.supplier.taxId, total: parsed.totalAmount }];
    } catch {
      return [];
    }
  });
  for (const attachment of attachments) {
    const ids = new Set(
      Array.from(attachment.text.matchAll(/ИНН\s*(\d{12}|\d{10})(?!\d)/giu), (match) => match[1]),
    );
    const amounts = new Set<string>();
    for (const footer of attachment.text.matchAll(
      /Всего\s+(?:по\s+накладной|отпущено\s+на\s+сумму|к\s+оплате)[^\n]*/giu,
    )) {
      const money = Array.from(
        footer[0].matchAll(/(?<![\d.,])(?:\d{1,3}(?:[ \u00a0]\d{3})*|\d+)[,.]\d{2}(?!\d)/gu),
      );
      const gross = money.at(-1)?.[0];
      if (gross) amounts.add(gross.replace(/\s/gu, "").replace(",", "."));
    }
    const matches = identities.filter(
      (item) =>
        item.supplier &&
        isValidRuTaxId(item.supplier) &&
        ids.has(item.supplier) &&
        amounts.size === 1 &&
        amounts.has(item.total),
    );
    if (matches.length === 1) {
      const target = matches[0].group;
      if (target !== attachment.owner) {
        attachment.owner.pageNumbers = attachment.owner.pageNumbers.filter(
          (number) => number !== attachment.page,
        );
        target.pageNumbers.push(attachment.page);
      }
    } else {
      // Keep the source pages recoverable, but prevent automatic acceptance of an
      // association that cannot be established from both printed INN and total.
      attachment.owner.reviewRequired = true;
      const following = groups.find(
        (group) => group.identity && Math.min(...group.pageNumbers) > attachment.page,
      );
      if (following) following.reviewRequired = true;
    }
  }
  const dateKey = (date: string) => date.split(".").reverse().join("");
  for (const page of vatPages) {
    const evidence = getSupportingVatEvidence(page.text);
    const matches = evidence
      ? identities.filter(
          ({ parsed }) =>
            parsed.supplier.taxId === evidence.seller &&
            parsed.recipient.taxId === evidence.buyer &&
            isValidRuTaxId(parsed.supplier.taxId) &&
            isValidRuTaxId(parsed.recipient.taxId) &&
            (!parsed.supplier.kpp ||
              !evidence.sellerKpp ||
              parsed.supplier.kpp === evidence.sellerKpp) &&
            (!parsed.recipient.kpp ||
              !evidence.buyerKpp ||
              parsed.recipient.kpp === evidence.buyerKpp) &&
            dateKey(evidence.date) >= dateKey(parsed.documentDate) &&
            parsed.baseAmount !== null &&
            parsed.vatAmount !== null &&
            new Decimal(parsed.baseAmount).eq(evidence.base) &&
            new Decimal(parsed.vatAmount).eq(evidence.vat) &&
            new Decimal(parsed.totalAmount).eq(evidence.gross),
        )
      : [];
    if (matches.length === 1) {
      matches[0].group.pageNumbers.push(page.page);
      resolvedAttachments.add(page.page);
    } else {
      // A supporting page with incomplete or conflicting evidence is not assigned by proximity.
      // Without trustworthy role/totals evidence its possible parent cannot be narrowed safely.
      // Keep every payment candidate in this bundle under review as well as the isolated page.
      for (const candidate of identities) candidate.group.reviewRequired = true;
      groups.push({
        pageNumbers: [page.page],
        text: page.text,
        identity: null,
        reviewRequired: true,
      });
    }
  }
  if (paymentOrders.length) {
    const invoiceGroups = groups.filter((group) => group.identity);
    const onlyInvoice = invoiceGroups.length === 1 ? invoiceGroups[0] : null;
    for (const order of paymentOrders) {
      const evidence = getPaymentOrderEvidence(order.text);
      const reference = evidence ? `${evidence.number}:${evidence.date}` : null;
      const samePayment = evidence
        ? identities.filter(
            ({ group, parsed }) =>
              group.identity &&
              parsed.documentDate === evidence.date &&
              parsed.supplier.taxId === evidence.recipient &&
              parsed.recipient.taxId === evidence.payer &&
              new Decimal(parsed.totalAmount).eq(evidence.gross),
          )
        : [];
      const matches = samePayment.filter(({ group }) => group.identity === reference);
      if (matches.length === 1) {
        matches[0].group.pageNumbers.push(order.page);
        resolvedAttachments.add(order.page);
        continue;
      }
      const referred = invoiceGroups.filter((group) => group.identity === reference);
      if (
        evidence &&
        referred.length === 1 &&
        !identities.some(({ group }) => group === referred[0]) &&
        corroboratesPaymentOrder(referred[0].text, evidence)
      ) {
        referred[0].pageNumbers.push(order.page);
        referred[0].reviewRequired = true;
        continue;
      }
      for (const group of invoiceGroups) group.reviewRequired = true;
      if (onlyInvoice && (!evidence || samePayment.length === 1)) {
        // Keep the original single-invoice packet in review when the proof is incomplete.
        onlyInvoice.pageNumbers.push(order.page);
      } else {
        groups.push({
          pageNumbers: [order.page],
          text: order.text,
          identity: null,
          reviewRequired: true,
        });
      }
    }
  }
  for (const group of groups) {
    group.pageNumbers.sort((a, b) => a - b);
    if (
      group.pageNumbers.some((number) =>
        details?.[number - 1]?.qualityWarnings?.some(
          (warning) => warning !== "uncertainAttachment" || !resolvedAttachments.has(number),
        ),
      )
    )
      group.reviewRequired = true;
    for (const number of group.pageNumbers.filter(
      (number) =>
        !resolvedAttachments.has(number) &&
        details?.[number - 1]?.qualityWarnings?.includes("uncertainAttachment"),
    )) {
      const following = groups.find(
        (candidate) => candidate.identity && Math.min(...candidate.pageNumbers) > number,
      );
      if (following) following.reviewRequired = true;
    }
  }
  return groups
    .filter((group) => group.pageNumbers.length)
    .sort((a, b) => a.pageNumbers[0] - b.pageNumbers[0]);
};

/** In a packet with payment invoices, only import the invoice pages and their continuations. */
export function groupRustInvoicePages(pages: string[]): InvoicePages[] {
  const classified = pages.map((text, index) => {
    const transfer = isRuTransferDocumentPage(text);
    const otherAttachment = isInvoiceAttachmentPage(text) || isPaymentOrderPage(text);
    return {
      number: index + 1,
      text,
      transfer,
      otherAttachment,
      payment: !transfer && !otherAttachment && getRuInvoiceIdentity(text) !== null,
    };
  });
  if (!classified.some(({ payment }) => payment)) return groupInvoicePages(pages);

  let inTransfer = false;
  const retained = classified.filter(({ text, transfer, otherAttachment, payment }) => {
    if (transfer) {
      inTransfer = true;
      return false;
    }
    if (
      inTransfer &&
      !payment &&
      !otherAttachment &&
      (!text.trim() || isRuTransferContinuationPage(text))
    )
      return false;
    inTransfer = false;
    return !otherAttachment;
  });
  return groupInvoicePages(retained.map(({ text }) => text)).map((group) => ({
    ...group,
    pageNumbers: group.pageNumbers.map((number) => retained[number - 1].number),
  }));
}

export type PreparedInvoiceFile = {
  file: File;
  extractedText: string;
  ocrEngine: ExtractedPages["source"];
  sourcePages?: number[];
  reviewRequired?: true;
};

const invalidPages = () => new PdfExtractionError("pdfReadFailed", "Invalid invoice pages");

async function getRustPages(file: File): Promise<ExtractedPages> {
  if (file.size > ocrPreviewMaxBytes)
    throw new PdfExtractionError("pdfReadFailed", "Could not read the invoice file.");
  // Grouping is also used by standalone QA scripts. Only load the server runner for OCR.
  const { RustOcrError, recognizeRustOcr } = await import("./rust-ocr").catch(() => {
    throw new PdfExtractionError("pdfOcrUnavailable", "OCR unavailable.");
  });
  try {
    const pages = (await recognizeRustOcr(file)).map(({ text }) => ({ text }));
    return { pages, source: "rust" };
  } catch (error) {
    if (error instanceof RustOcrError) {
      if (error.code === "ocrUnavailable")
        throw new PdfExtractionError("pdfOcrUnavailable", "OCR unavailable.");
      if (error.code === "unsupportedFile")
        throw new PdfExtractionError("pdfReadFailed", "Could not read the invoice file.");
    }
    throw new PdfExtractionError("pdfOcrFailed", "OCR failed.");
  }
}

function groupPdfPages(pages: PdfPageDetails[], engine: ExtractionSource) {
  const texts = pages.map((page) => page.text);
  return engine === "legacy" ? groupInvoicePages(texts, pages) : groupRustInvoicePages(texts);
}

async function readVerifiedPdfTextLayer(bytes: Uint8Array, engine: "legacy" | "rust") {
  try {
    const pages = await extractVisiblePdfPages(bytes);
    if (pages) {
      const groups = groupPdfPages(pages, engine);
      if (
        groups.length &&
        groups.every(({ text }) => {
          const { parsed, contour, parserVersion } = detectAndParseDocument(text);
          return !needsInvoiceReview(
            parsed,
            parserVersion.startsWith("invoice-ua")
              ? { lineVatAvailable: false }
              : { baseAmountIsSubtotal: contour === "UA" },
          );
        })
      )
        return pages;
    }
  } catch {
    // A text layer can be incomplete or unsuitable for reconstructing the table.
  }
  return null;
}

export const preparePdfInvoices = async (
  file: File,
  sourcePages?: number[],
): Promise<PreparedInvoiceFile[] | null> => {
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (Buffer.from(bytes.subarray(0, 4)).toString("ascii") !== "%PDF") return null;
  return preparePdf(file, bytes, "legacy", sourcePages);
};

export async function prepareInvoiceFiles(
  file: File,
  sourcePages?: number[],
): Promise<PreparedInvoiceFile[] | null> {
  const format = getOcrFileFormat(new Uint8Array(await file.slice(0, 1024).arrayBuffer()));
  if (!format) return null;
  if (!invoiceOcrEnabled) {
    if (format !== "pdf") throw textPdfRequired();
    return preparePdf(file, new Uint8Array(await file.arrayBuffer()), "text", sourcePages);
  }
  const engine = format === "pdf" ? pdfOcrEngine() : "rust";
  if (format !== "pdf" && sourcePages && sourcePages.join(",") !== "1") throw invalidPages();
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (format === "pdf") return preparePdf(file, bytes, engine, sourcePages);
  const { pages } = await getCachedPages(bytes, "rust", () => getRustPages(file));
  return [{ file, extractedText: pages[0].text, ocrEngine: "rust", reviewRequired: true }];
}

const textPdfRequired = () =>
  new PdfExtractionError("pdfHasNoTextLayer", "A PDF with a readable text layer is required.");

function pdfOcrEngine(): "rust" | "legacy" {
  const { LOADER_PDF_OCR, LOADER_OCR_BINARY, LOADER_OCR_MODELS_DIR, LOADER_OCR_ORT_LIBRARY } =
    process.env;
  if (LOADER_PDF_OCR === "legacy") return "legacy";
  if (LOADER_PDF_OCR === "rust" || process.env.NODE_ENV !== "production") return "rust";
  return [LOADER_OCR_BINARY, LOADER_OCR_MODELS_DIR, LOADER_OCR_ORT_LIBRARY].some(
    (value) => value !== undefined,
  )
    ? "rust"
    : "legacy";
}

async function preparePdf(
  file: File,
  bytes: Uint8Array,
  ocrEngine: ExtractionSource,
  sourcePages?: number[],
): Promise<PreparedInvoiceFile[]> {
  const { pages: details, source } = await getCachedPages(bytes, ocrEngine, async () => {
    if (ocrEngine === "text") {
      const pages = await extractVisiblePdfPages(bytes);
      if (!pages) throw textPdfRequired();
      return { pages, source: "text" };
    }
    const pages = await readVerifiedPdfTextLayer(bytes, ocrEngine);
    if (pages) return { pages, source: "text" };
    if (ocrEngine === "rust") return getRustPages(file);
    return { pages: await extractPdfPageDetails(bytes), source: "legacy" };
  });
  let groups = groupPdfPages(details, ocrEngine);
  if (sourcePages) {
    groups = groups.filter((group) => group.pageNumbers.join(",") === sourcePages.join(","));
    if (groups.length !== 1) throw invalidPages();
  }
  if (groups.length === 1 && groups[0].pageNumbers.length === details.length) {
    return [
      {
        file,
        extractedText: groups[0].text,
        ocrEngine: source,
        ...(source === "rust" || groups[0].reviewRequired ? { reviewRequired: true } : {}),
      },
    ];
  }
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    if (source !== "legacy" && pdf.getPageCount() !== details.length)
      throw new PdfExtractionError("pdfReadFailed", "Invalid invoice pages");
    const prepared: PreparedInvoiceFile[] = [];
    for (const group of groups) {
      const document = await PDFDocument.create({ updateMetadata: false });
      const copied = await document.copyPages(
        pdf,
        group.pageNumbers.map((page) => page - 1),
      );
      for (const page of copied) document.addPage(page);
      const name = `${file.name.replace(/\.pdf$/iu, "")} [${group.pageNumbers.join(",")}].pdf`;
      prepared.push({
        file: new File([new Uint8Array(await document.save())], name, { type: "application/pdf" }),
        extractedText: group.text,
        ocrEngine: source,
        sourcePages: group.pageNumbers,
        ...(source === "rust" || group.reviewRequired ? { reviewRequired: true } : {}),
      });
    }
    return prepared;
  } catch (error) {
    if (error instanceof PdfExtractionError) throw error;
    throw new PdfExtractionError("pdfReadFailed", "Could not split the invoice file.");
  }
}
