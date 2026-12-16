import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

import path from "node:path";

import { PSM, createWorker } from "tesseract.js";
import {
  createIsomorphicCanvasFactory,
  definePDFJSModule,
  extractText,
  getDocumentProxy,
} from "unpdf";

import { preserveEmptyDiscountAmounts } from "./discount-table-text";
import { needsInvoiceReview } from "./integrity";
import { getRuInvoiceIdentity, recoverVisibleRuPaymentRows } from "./invoice-ru";
import { retryOcrTableCells } from "./ocr-cells";
import { lowDpiOcrScale, mapOcrWordsToSource, readOcrSourceImage } from "./ocr-image";
import { recoverRuledInvoiceCells } from "./ocr-invoice-region";
import { recoverPreliminaryFooter } from "./ocr-preliminary-footer";
import { planOcrRowLabelRetries, retryOcrRowLabels } from "./ocr-row-labels";
import { recoverSupportingVatFooter } from "./ocr-vat-footer";
import {
  financialPageStructureScore,
  getSupportingVatEvidence,
  isInvoiceAttachmentPage,
} from "./page-kind";
import { detectAndParseDocument } from "./registry";
import { findInvoiceValueBoxes } from "./scan-boxes";
import {
  type OcrWord,
  analyzeScanTable,
  composeRenderedScanTable,
  composeScanTableCandidate,
  findScanTable,
  parseOcrWords,
  renderScanTable,
} from "./scan-layout";
import { arrangeScanWords, removeScanRules, restoreScanTableDescriptions } from "./scan-text";
import { isValidRuTaxId } from "./tax-id";

export class PdfExtractionError extends Error {
  constructor(
    public readonly code:
      | "pdfReadFailed"
      | "pdfHasNoTextLayer"
      | "pdfOcrFailed"
      | "pdfOcrUnavailable",
    message: string,
    public readonly detail?: string,
  ) {
    super(message);
    this.name = "PdfExtractionError";
  }
}

let pdfJsSetupPromise: Promise<void> | null = null;

const ensurePdfJsSetup = async () => {
  pdfJsSetupPromise ??= (async () => {
    // Install the native canvas globals before PDF.js chooses its Path2D implementation.
    // Otherwise mixed vector/scanned PDFs can fail when ctx.clip receives a foreign path.
    await createIsomorphicCanvasFactory(() => import("@napi-rs/canvas"));
    await definePDFJSModule(() => import("pdfjs-dist/legacy/build/pdf.mjs"));
  })();
  await pdfJsSetupPromise;
};

export const extractPdfText = async (filePath: string): Promise<string> => {
  try {
    return (await extractPdfPages(new Uint8Array(await readFile(filePath)))).join("\n\n").trim();
  } catch (error) {
    if (error instanceof PdfExtractionError) throw error;
    throw new PdfExtractionError(
      "pdfReadFailed",
      "Failed to read PDF.",
      error instanceof Error ? error.message : undefined,
    );
  }
};

export type PdfQualityWarning =
  | "identityDisagreement"
  | "uncertainAttachment"
  | "unresolvedRowLabel";
export type PdfPageDetails = {
  text: string;
  qualityWarnings?: PdfQualityWarning[];
  rendering?: { width: number; height: number; dpi: number; source: "native" | "render" };
};
export const extractPdfPages = async (binary: Uint8Array): Promise<string[]> =>
  (await extractPdfPageDetails(binary)).map((page) => page.text);

export const extractPdfPageDetails = (binary: Uint8Array): Promise<PdfPageDetails[]> =>
  readPdfPages(binary, false);

export const extractVisiblePdfPages = (binary: Uint8Array) => readPdfPages(binary, true);

export const extractVisiblePdfText = async (filePath: string): Promise<string> => {
  const pages = await extractVisiblePdfPages(new Uint8Array(await readFile(filePath)));
  if (!pages)
    throw new PdfExtractionError("pdfHasNoTextLayer", "A readable PDF text layer is required.");
  return pages
    .map(({ text }) => text)
    .join("\n\n")
    .trim();
};

function readPdfPages(binary: Uint8Array, visibleTextOnly: false): Promise<PdfPageDetails[]>;
function readPdfPages(binary: Uint8Array, visibleTextOnly: true): Promise<PdfPageDetails[] | null>;
async function readPdfPages(
  binary: Uint8Array,
  visibleTextOnly: boolean,
): Promise<PdfPageDetails[] | null> {
  try {
    await ensurePdfJsSetup();

    // PDF.js transfers this buffer to its worker; keep the original bytes available for OCR.
    const pdf = await getDocumentProxy(binary.slice());
    try {
      const { text } = await extractText(pdf, { mergePages: false });
      const pages = text.map((page) => page.replace(/\r/g, "").trim());
      const scannedPages: number[] = [];
      const pageWarnings = new Map<number, PdfQualityWarning[]>();
      const rendering = new Map<number, PdfPageDetails["rendering"]>();
      const scanWords = new Map<number, Parameters<typeof arrangeScanWords>[0]>();
      const { OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
      for (const [index, pageText] of pages.entries()) {
        if (!pageText) {
          scannedPages.push(index + 1);
          continue;
        }
        const page = await pdf.getPage?.(index + 1);
        if (!page) continue;
        const content = await page.getTextContent();
        const items = content.items.filter((item) => "str" in item);
        const isDiscountTable = /Номер\s+замовлення/u.test(pageText) && /Знижка/u.test(pageText);
        if (isDiscountTable && !visibleTextOnly) {
          pages[index] = preserveEmptyDiscountAmounts(items) ?? pageText;
          continue;
        }
        const operators = await page.getOperatorList?.();
        const scanned = operators?.fnArray.some(
          (operation, operationIndex) =>
            operation === OPS.setTextRenderingMode &&
            operators.argsArray[operationIndex]?.[0] === 3,
        );
        if (visibleTextOnly && scanned) return null;
        if (isDiscountTable) {
          pages[index] = preserveEmptyDiscountAmounts(items) ?? pageText;
          continue;
        }
        if (scanned || getRuInvoiceIdentity(pageText)) {
          const words = items.map((item) => ({
            text: item.str,
            x: item.transform[4],
            y: -item.transform[5],
            height: Math.abs(item.transform[3]) || 10,
          }));
          const positioned = arrangeScanWords(words);
          if (scanned) {
            scanWords.set(index + 1, words);
            pages[index] = positioned;
            if (invoiceTextScore(positioned) < 1000) scannedPages.push(index + 1);
          } else {
            pages[index] = recoverVisibleRuPaymentRows(pageText, positioned) ?? pageText;
          }
        }
      }
      if (visibleTextOnly && scannedPages.length > 0) return null;
      if (scannedPages.length > 0) {
        const ocrPages = await extractPdfTextWithOcr(binary, scannedPages, pages.join("\n"));
        for (const [pageNumber, detail] of ocrPages) {
          const pageText = detail.text;
          if (detail.rendering) rendering.set(pageNumber, detail.rendering);
          const existing = pages[pageNumber - 1];
          const tableHeader = /ПРЕДМЕТ\s+СЧЕТА/iu;
          const oldTable = existing?.search(tableHeader) ?? -1;
          const newTable = pageText.search(tableHeader);
          const corrected = restoreScanTableDescriptions(pageText, scanWords.get(pageNumber) ?? []);
          const combined =
            oldTable >= 0 && newTable >= 0
              ? `${existing.slice(0, oldTable)}${corrected.slice(corrected.search(tableHeader))}`
              : corrected;
          const candidate =
            invoiceTextScore(combined) >= invoiceTextScore(pageText) ? combined : pageText;
          const oldIdentity = existing ? getRuInvoiceIdentity(existing) : null;
          const newIdentity = getRuInvoiceIdentity(candidate);
          const warnings = [...(detail.qualityWarnings ?? [])];
          if (
            oldIdentity &&
            newIdentity &&
            oldIdentity !== newIdentity &&
            !warnings.includes("identityDisagreement")
          )
            warnings.push("identityDisagreement");
          try {
            const oldParsed = detectAndParseDocument(existing ?? "").parsed;
            const newParsed = detectAndParseDocument(candidate).parsed;
            if (
              ["supplier", "recipient"].some((role) => {
                const key = role as "supplier" | "recipient";
                const left = oldParsed[key].taxId;
                const right = newParsed[key].taxId;
                return (
                  left && right && isValidRuTaxId(left) && isValidRuTaxId(right) && left !== right
                );
              }) &&
              !warnings.includes("identityDisagreement")
            )
              warnings.push("identityDisagreement");
          } catch {
            /* An unreadable source layer has no comparable identity. */
          }
          if (warnings.length) pageWarnings.set(pageNumber, warnings);
          pages[pageNumber - 1] =
            existing && invoiceTextScore(existing) >= invoiceTextScore(candidate)
              ? existing
              : candidate;
        }
      }
      const normalizedText = pages.join("\n\n").trim();
      if (!normalizedText) {
        throw new PdfExtractionError("pdfHasNoTextLayer", "PDF text layer is empty.");
      }
      return pages.map((text, index) => ({
        text,
        ...(pageWarnings.has(index + 1) ? { qualityWarnings: pageWarnings.get(index + 1) } : {}),
        ...(rendering.has(index + 1) ? { rendering: rendering.get(index + 1) } : {}),
      }));
    } finally {
      await pdf.loadingTask.destroy();
    }
  } catch (error) {
    if (error instanceof PdfExtractionError) {
      throw error;
    }

    throw new PdfExtractionError(
      "pdfReadFailed",
      "Failed to extract text from PDF.",
      error instanceof Error ? error.message : undefined,
    );
  }
}

const extractPdfTextWithOcr = async (
  binary: Uint8Array,
  pageNumbers: number[],
  sourceText: string,
): Promise<Map<number, PdfPageDetails>> => {
  try {
    const cachePath = path.join(process.cwd(), "storage", "ocr");
    await mkdir(cachePath, { recursive: true });
    const languages = /Рахунок|Постачальник|податкова/iu.test(sourceText)
      ? ["ukr", "eng"]
      : sourceText.trim()
        ? ["rus", "eng"]
        : ["rus", "ukr", "eng"];
    const worker = await createWorker(languages, 1, {
      cachePath,
      errorHandler: () => {},
    });

    let descriptionWorker: Awaited<ReturnType<typeof createWorker>> | undefined;
    let vatNumericWorker: Awaited<ReturnType<typeof createWorker>> | undefined;
    const numericLanguages = ["rus", "eng"];
    const numericOem = 1;
    const getVatNumericWorker = async () => {
      vatNumericWorker ??= await createWorker(numericLanguages, numericOem, {
        cachePath,
        errorHandler: () => {},
      });
      return vatNumericWorker;
    };
    const getDescriptionWorker = async () => {
      descriptionWorker ??= await createWorker(["rus"], 1, { cachePath, errorHandler: () => {} });
      return descriptionWorker;
    };
    try {
      await worker.setParameters({
        tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
        preserve_interword_spaces: "1",
        user_defined_dpi: "300",
      });

      const pages = new Map<number, PdfPageDetails>();
      const canvasImport = () => import("@napi-rs/canvas");
      const CanvasFactory = await createIsomorphicCanvasFactory(canvasImport);
      const ocrPdf = await getDocumentProxy(binary.slice(), { CanvasFactory });
      try {
        for (const pageNumber of pageNumbers) {
          const sourceImage = await readOcrSourceImage(ocrPdf, pageNumber, canvasImport);
          let bestText = "";
          const identities = new Set<string>();
          const supplierIds = new Set<string>();
          const recipientIds = new Set<string>();
          const observeIdentity = (text: string) => {
            const identity = getRuInvoiceIdentity(text);
            if (identity) identities.add(identity);
            const supporting = getSupportingVatEvidence(text);
            if (supporting) {
              supplierIds.add(supporting.seller);
              recipientIds.add(supporting.buyer);
            }
            try {
              const { parsed } = detectAndParseDocument(text);
              if (parsed.supplier.taxId && isValidRuTaxId(parsed.supplier.taxId))
                supplierIds.add(parsed.supplier.taxId);
              if (parsed.recipient.taxId && isValidRuTaxId(parsed.recipient.taxId))
                recipientIds.add(parsed.recipient.taxId);
            } catch {
              /* Incomplete OCR contributes only its readable header. */
            }
          };
          const artifactDirectory = process.env.OCR_EVIDENCE_DIR
            ? path.join(
                process.env.OCR_EVIDENCE_DIR,
                createHash("sha256").update(binary).digest("hex").slice(0, 16),
                `page-${pageNumber}`,
              )
            : undefined;
          const pagePasses: Array<{
            variant: string;
            text: string;
            confidence: number;
            tsv: string | null;
            ocrScale?: number;
          }> = [];
          let processedImage: Buffer | null = null;
          let lastImage: Buffer | null = null;
          let lastOriginal: Buffer | null = null;
          let correctedTitle: string | null = null;
          let cellBudget = 18;
          let unresolvedRowLabel = false;
          let unappliedRowLabelCorrection = false;
          let hasHardLabelCorrection = false;
          let correctedLabelWords: OcrWord[] | undefined;
          let lastWords: OcrWord[] = [];
          const sourceWordVariants: OcrWord[][] = [];
          const sourceTexts: string[] = [];
          let lastWidth = 0;
          let lastHeight = 0;
          const textScale = lowDpiOcrScale(sourceImage.dpi, sourceImage.width, sourceImage.height);
          const variants =
            textScale > 1
              ? (["original", "processed", "processed-upscaled"] as const)
              : (["original", "processed"] as const);
          for (const variant of variants) {
            const factor = variant === "processed-upscaled" ? textScale : 1;
            const image = sourceImage.image;
            const { createCanvas, loadImage } = await canvasImport();
            const decoded = await loadImage(Buffer.from(image));
            lastOriginal = Buffer.from(image);
            const canvas = createCanvas(
              Math.round(decoded.width * factor),
              Math.round(decoded.height * factor),
            );
            const context = canvas.getContext("2d");
            context.drawImage(decoded, 0, 0, canvas.width, canvas.height);
            const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
            if (variant !== "original") removeScanRules(pixels.data, canvas.width, canvas.height);
            context.putImageData(pixels, 0, 0);
            const bytes = canvas.toBuffer("image/png");
            if (factor > 1)
              await worker.setParameters({
                user_defined_dpi: String(Math.round(sourceImage.dpi * factor)),
              });
            const result = await worker.recognize(bytes, {}, { tsv: true });
            if (factor > 1) await worker.setParameters({ user_defined_dpi: "300" });
            if (variant === "processed") processedImage = bytes;
            if (artifactDirectory)
              pagePasses.push({
                variant,
                text: result.data.text,
                confidence: result.data.confidence,
                tsv: result.data.tsv,
                ocrScale: factor,
              });
            lastImage = factor > 1 ? (processedImage ?? Buffer.from(sourceImage.image)) : bytes;
            lastWords = mapOcrWordsToSource(parseOcrWords(result.data.tsv), factor);
            sourceWordVariants.push(lastWords);
            lastWidth = sourceImage.width;
            lastHeight = sourceImage.height;
            const pageText = result.data.text.replace(/\r/g, "").trim();
            sourceTexts.push(pageText);
            observeIdentity(pageText);
            if (invoiceTextScore(pageText) > invoiceTextScore(bestText)) bestText = pageText;
            if (
              variant === "original" &&
              pageText.length > 150 &&
              !/Сч[её]т|Платель|Рахунок|Накладна|Товары|Грузо|Поставщик/iu.test(pageText)
            ) {
              // Landscape waybills are often embedded sideways in a portrait scan.
              // Bound orientation recovery to two attempts on otherwise unrecognized pages.
              let retriedVatScale = false;
              let retriedVatFooter = false;
              for (const direction of [1, -1]) {
                const rotated = createCanvas(canvas.height, canvas.width);
                const rotatedContext = rotated.getContext("2d");
                rotatedContext.translate(rotated.width / 2, rotated.height / 2);
                rotatedContext.rotate((direction * Math.PI) / 2);
                rotatedContext.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
                const originalRotated = rotated.toBuffer("image/png");
                const recognized = await worker.recognize(originalRotated, {}, { tsv: true });
                const text = recognized.data.text.trim();
                observeIdentity(text);
                if (artifactDirectory)
                  pagePasses.push({
                    variant: `original-rotated-${direction}`,
                    text,
                    confidence: recognized.data.confidence,
                    tsv: recognized.data.tsv ?? null,
                  });
                if (invoiceTextScore(text) > invoiceTextScore(bestText)) bestText = text;
                if (financialPageStructureScore(text) >= 4) {
                  // A second source variant recovers ruled VAT totals omitted from the original pass.
                  // Rule thresholds use native scan axes. Rotating first changes their
                  // run lengths and can erase decimal or tax-ID glyphs in narrow cells.
                  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
                  removeScanRules(pixels.data, canvas.width, canvas.height);
                  context.putImageData(pixels, 0, 0);
                  rotatedContext.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
                  await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
                  try {
                    let footerOriginal = originalRotated;
                    let footerProcessed = rotated.toBuffer("image/png");
                    let footerWidth = rotated.width;
                    let footerHeight = rotated.height;
                    let footerOriginalWords = parseOcrWords(recognized.data.tsv);
                    const tableRead = await worker.recognize(footerProcessed, {}, { tsv: true });
                    let footerProcessedWords = parseOcrWords(tableRead.data.tsv);
                    const candidate = tableRead.data.text.trim();
                    observeIdentity(candidate);
                    if (artifactDirectory)
                      pagePasses.push({
                        variant: `processed-rotated-${direction}`,
                        text: candidate,
                        confidence: tableRead.data.confidence,
                        tsv: tableRead.data.tsv ?? null,
                      });
                    if (invoiceTextScore(candidate) > invoiceTextScore(bestText))
                      bestText = candidate;
                    const vatScale = 300 / sourceImage.dpi;
                    if (
                      !retriedVatScale &&
                      !getSupportingVatEvidence(bestText) &&
                      vatScale > 1.05 &&
                      sourceImage.width * sourceImage.height * vatScale ** 2 <= 16_000_000
                    ) {
                      retriedVatScale = true;
                      const native = createCanvas(
                        Math.round(decoded.width * vatScale),
                        Math.round(decoded.height * vatScale),
                      );
                      const nativeContext = native.getContext("2d");
                      nativeContext.drawImage(decoded, 0, 0, native.width, native.height);
                      const rawUpright = createCanvas(native.height, native.width);
                      const rawContext = rawUpright.getContext("2d");
                      rawContext.translate(rawUpright.width / 2, rawUpright.height / 2);
                      rawContext.rotate((direction * Math.PI) / 2);
                      rawContext.drawImage(native, -native.width / 2, -native.height / 2);
                      footerOriginal = rawUpright.toBuffer("image/png");
                      const scaleX = rawUpright.width / rotated.width;
                      const scaleY = rawUpright.height / rotated.height;
                      footerOriginalWords = footerOriginalWords.map((word) => ({
                        ...word,
                        x: word.x * scaleX,
                        y: word.y * scaleY,
                        width: word.width * scaleX,
                        height: word.height * scaleY,
                      }));
                      const pixels = nativeContext.getImageData(0, 0, native.width, native.height);
                      removeScanRules(pixels.data, native.width, native.height);
                      nativeContext.putImageData(pixels, 0, 0);
                      const enlarged = createCanvas(native.height, native.width);
                      const enlargedContext = enlarged.getContext("2d");
                      enlargedContext.translate(enlarged.width / 2, enlarged.height / 2);
                      enlargedContext.rotate((direction * Math.PI) / 2);
                      enlargedContext.drawImage(native, -native.width / 2, -native.height / 2);
                      footerProcessed = enlarged.toBuffer("image/png");
                      footerWidth = enlarged.width;
                      footerHeight = enlarged.height;
                      const fresh = await worker.recognize(footerProcessed, {}, { tsv: true });
                      footerProcessedWords = parseOcrWords(fresh.data.tsv);
                      const enlargedText = fresh.data.text.trim();
                      observeIdentity(enlargedText);
                      if (artifactDirectory)
                        pagePasses.push({
                          variant: `processed-rotated-upscaled-${direction}`,
                          text: enlargedText,
                          confidence: fresh.data.confidence,
                          tsv: fresh.data.tsv ?? null,
                          ocrScale: vatScale,
                        });
                      if (invoiceTextScore(enlargedText) > invoiceTextScore(bestText))
                        bestText = enlargedText;
                    }
                    if (!retriedVatFooter && !getSupportingVatEvidence(bestText)) {
                      retriedVatFooter = true;
                      let footer: Awaited<ReturnType<typeof recoverSupportingVatFooter>> = null;
                      try {
                        const numericWorker = await getVatNumericWorker();
                        const footerArtifacts = artifactDirectory
                          ? path.join(artifactDirectory, `vat-footer-${direction}`)
                          : undefined;
                        if (footerArtifacts) {
                          await mkdir(footerArtifacts, { recursive: true });
                          await writeFile(
                            path.join(footerArtifacts, "vat-footer-model.json"),
                            JSON.stringify(
                              {
                                languages: numericLanguages,
                                oem: numericOem,
                                cachePath,
                                scale: {
                                  x: footerWidth / rotated.width,
                                  y: footerHeight / rotated.height,
                                },
                                width: footerWidth,
                                height: footerHeight,
                                sourceDpi: sourceImage.dpi,
                              },
                              null,
                              2,
                            ),
                          );
                        }
                        await numericWorker.setParameters({
                          tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
                          tessedit_char_whitelist: "",
                          preserve_interword_spaces: "1",
                          user_defined_dpi: "300",
                        });
                        const regional = await numericWorker.recognize(
                          footerProcessed,
                          {},
                          { tsv: true },
                        );
                        const regionalText = regional.data.text.trim();
                        observeIdentity(regionalText);
                        if (artifactDirectory)
                          pagePasses.push({
                            variant: `regional-rus-eng-rotated-${direction}`,
                            text: regionalText,
                            confidence: regional.data.confidence,
                            tsv: regional.data.tsv ?? null,
                            ocrScale: footerWidth / rotated.width,
                          });
                        if (getSupportingVatEvidence(regionalText)) bestText = regionalText;
                        else
                          footer = await recoverSupportingVatFooter({
                            worker: numericWorker,
                            original: footerOriginal,
                            processed: footerProcessed,
                            wordVariants: [
                              footerProcessedWords,
                              footerOriginalWords,
                              parseOcrWords(regional.data.tsv),
                            ],
                            width: footerWidth,
                            height: footerHeight,
                            artifactDirectory: footerArtifacts,
                          });
                      } catch {
                        // Optional crop failure leaves this VAT unassigned. Bundle grouping
                        // keeps its possible payment parents under review without losing pages.
                      }
                      if (footer) {
                        for (const outside of [footerOriginalWords, footerProcessedWords]) {
                          const combined = composeRenderedScanTable(
                            footer.text,
                            outside,
                            footer.rectangle,
                          );
                          observeIdentity(combined);
                          if (
                            getSupportingVatEvidence(combined) &&
                            (!getSupportingVatEvidence(bestText) ||
                              invoiceTextScore(combined) >= invoiceTextScore(bestText))
                          )
                            bestText = combined;
                        }
                      }
                    }
                  } finally {
                    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_BLOCK });
                  }
                }
                if (isInvoiceAttachmentPage(bestText) || financialPageStructureScore(bestText) >= 7)
                  break;
              }
            }
            if (
              invoiceTextScore(bestText) >= 1000 ||
              isInvoiceAttachmentPage(bestText) ||
              (pageText.length > 0 && !/Сч[её]т|Платель|Рахунок|Накладна/iu.test(pageText))
            )
              break;
          }
          if (artifactDirectory && lastOriginal && lastImage) {
            await mkdir(artifactDirectory, { recursive: true });
            if (!processedImage) {
              const { createCanvas, loadImage } = await canvasImport();
              const decoded = await loadImage(lastOriginal);
              const canvas = createCanvas(decoded.width, decoded.height);
              const context = canvas.getContext("2d");
              context.drawImage(decoded, 0, 0);
              const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
              removeScanRules(pixels.data, canvas.width, canvas.height);
              context.putImageData(pixels, 0, 0);
              processedImage = canvas.toBuffer("image/png");
            }
            await writeFile(path.join(artifactDirectory, "original.png"), lastOriginal);
            await writeFile(path.join(artifactDirectory, "processed.png"), processedImage);
            await writeFile(
              path.join(artifactDirectory, "source.json"),
              JSON.stringify(
                {
                  width: lastWidth,
                  height: lastHeight,
                  dpi: sourceImage.dpi,
                  source: sourceImage.native ? "native" : "render",
                  pagePasses,
                },
                null,
                2,
              ),
            );
          }
          const labelSources = sourceWordVariants
            .map((words, index) => ({
              words,
              index,
              layout: analyzeScanTable(words),
              labelProblems: planOcrRowLabelRetries(words).filter(
                (problem) => problem.requiresConfirmation,
              ).length,
            }))
            .sort(
              (a, b) =>
                b.labelProblems - a.labelProblems ||
                (b.layout?.rows.reduce(
                  (sum, row) => sum + row.cells.filter((cell) => cell.value !== null).length,
                  0,
                ) ?? 0) -
                  (a.layout?.rows.reduce(
                    (sum, row) => sum + row.cells.filter((cell) => cell.value !== null).length,
                    0,
                  ) ?? 0),
            );
          const labelSource = labelSources[0];
          if (labelSource && lastOriginal && lastImage && getRuInvoiceIdentity(bestText)) {
            if (!processedImage && planOcrRowLabelRetries(labelSource.words).length) {
              const { createCanvas, loadImage } = await canvasImport();
              const image = await loadImage(lastOriginal);
              const canvas = createCanvas(lastWidth, lastHeight);
              const context = canvas.getContext("2d");
              context.drawImage(image, 0, 0);
              const pixels = context.getImageData(0, 0, lastWidth, lastHeight);
              removeScanRules(pixels.data, lastWidth, lastHeight);
              context.putImageData(pixels, 0, 0);
              processedImage = canvas.toBuffer("image/png");
            }
            const labels = await retryOcrRowLabels({
              words: labelSource.words,
              worker,
              getDescriptionWorker,
              original: lastOriginal,
              processed: processedImage ?? lastImage,
              width: lastWidth,
              height: lastHeight,
              recognitionBudget: 18,
              artifactDirectory: artifactDirectory
                ? path.join(artifactDirectory, "row-labels")
                : undefined,
            });
            sourceWordVariants[labelSource.index] = labels.words;
            if (lastWords === labelSource.words) lastWords = labels.words;
            unresolvedRowLabel = labels.reviewRequired;
            correctedLabelWords = labels.words;
            hasHardLabelCorrection = labels.evidence.some(
              (item) =>
                item.requiresConfirmation &&
                item.selectedText &&
                item.selectedText !== item.originalText,
            );
            unappliedRowLabelCorrection = hasHardLabelCorrection;
            if (bestText === sourceTexts[labelSource.index]) {
              let candidate = bestText;
              for (const item of labels.evidence) {
                if (!item.selectedText || item.selectedText === item.originalText) continue;
                // Only replace the exact token in this pass's own source text. Ambiguous
                // repetitions stay unresolved instead of changing an unrelated reference.
                const occurrences = candidate.split(item.originalText).length - 1;
                if (occurrences === 1)
                  candidate = candidate.replace(item.originalText, item.selectedText);
                else if (item.requiresConfirmation) unresolvedRowLabel = true;
              }
              if (invoiceTextScore(candidate) >= invoiceTextScore(bestText)) {
                bestText = candidate;
                unappliedRowLabelCorrection = false;
              } else if (labels.evidence.some((item) => item.requiresConfirmation))
                unresolvedRowLabel = true;
            }
          }
          if (
            lastImage &&
            lastWords.length &&
            (invoiceTextScore(bestText) < 1000 || /Предварительный/iu.test(bestText)) &&
            !isInvoiceAttachmentPage(bestText)
          ) {
            if (lastOriginal && /Предварительный/iu.test(bestText)) {
              const { createCanvas, loadImage } = await canvasImport();
              const decoded = await loadImage(lastOriginal);
              const original = createCanvas(lastWidth, lastHeight);
              const originalContext = original.getContext("2d");
              originalContext.drawImage(decoded, 0, 0);
              const boxes = findInvoiceValueBoxes(
                originalContext.getImageData(0, 0, lastWidth, lastHeight).data,
                lastWidth,
                lastHeight,
                lastWords,
              );
              if (boxes) {
                const values: string[] = [];
                try {
                  await worker.setParameters({
                    tessedit_pageseg_mode: PSM.SINGLE_LINE,
                    tessedit_char_whitelist: "0123456789.",
                  });
                  for (const box of [boxes.number, boxes.date]) {
                    const scale = 1.6;
                    const padding = 40;
                    const crop = createCanvas(
                      Math.ceil(box.width * scale + padding * 2),
                      Math.ceil(box.height * scale + padding * 2),
                    );
                    const context = crop.getContext("2d");
                    context.fillStyle = "white";
                    context.fillRect(0, 0, crop.width, crop.height);
                    context.drawImage(
                      decoded,
                      box.left,
                      box.top,
                      box.width,
                      box.height,
                      padding,
                      padding,
                      box.width * scale,
                      box.height * scale,
                    );
                    const read = await worker.recognize(crop.toBuffer("image/png"));
                    values.push(read.data.text.replace(/\s/gu, ""));
                  }
                } finally {
                  await worker.setParameters({
                    tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
                    tessedit_char_whitelist: "",
                  });
                }
                if (/^\d+$/.test(values[0]) && /^\d{1,2}\.\d{1,2}\.\d{4}$/.test(values[1])) {
                  const titleLine = bestText
                    .split("\n")
                    .find((line) => /Предварительный\s+сч[её]т/iu.test(line));
                  if (titleLine) {
                    correctedTitle = `Предварительный счет № ${values[0]} Дата ${values[1]}`;
                    const candidate = bestText.replace(titleLine, correctedTitle);
                    observeIdentity(candidate);
                    if (invoiceTextScore(candidate) >= invoiceTextScore(bestText))
                      bestText = candidate;
                  }
                }
              }
            }
            if (
              lastOriginal &&
              /Предварительный/iu.test(bestText) &&
              invoiceTextScore(bestText) < 1000
            ) {
              const footer = await recoverPreliminaryFooter({
                worker,
                original: lastOriginal,
                processed: processedImage ?? lastImage,
                wordVariants: sourceWordVariants,
                width: lastWidth,
                height: lastHeight,
                artifactDirectory: artifactDirectory
                  ? path.join(artifactDirectory, "footer")
                  : undefined,
              });
              if (footer)
                for (const outsideWords of sourceWordVariants) {
                  let candidate = composeRenderedScanTable(
                    footer.text,
                    outsideWords,
                    footer.rectangle,
                  );
                  if (correctedTitle)
                    candidate = candidate.replace(
                      /^.*Предварительный\s+сч[её]т[^\n]*$/imu,
                      correctedTitle,
                    );
                  observeIdentity(candidate);
                  if (invoiceTextScore(candidate) > invoiceTextScore(bestText))
                    bestText = candidate;
                }
            }
            for (const tableWords of sourceWordVariants) {
              const physicalTable = findScanTable(tableWords, lastWidth, lastHeight);
              if (!physicalTable) continue;
              for (const outsideWords of sourceWordVariants) {
                let candidate = composeScanTableCandidate(tableWords, outsideWords, physicalTable);
                if (correctedTitle)
                  candidate = candidate.replace(
                    /^.*Предварительный\s+сч[её]т[^\n]*$/imu,
                    correctedTitle,
                  );
                observeIdentity(candidate);
                if (invoiceTextScore(candidate) > invoiceTextScore(bestText)) {
                  bestText = candidate;
                  if (hasHardLabelCorrection)
                    unappliedRowLabelCorrection = tableWords !== correctedLabelWords;
                }
              }
            }
            const fullLayouts = sourceWordVariants
              .map((words) => ({ words, layout: analyzeScanTable(words) }))
              .filter(
                (
                  entry,
                ): entry is {
                  words: OcrWord[];
                  layout: NonNullable<ReturnType<typeof analyzeScanTable>>;
                } => entry.layout !== null,
              );
            fullLayouts.sort(
              (left, right) =>
                right.layout.rows.reduce(
                  (sum, row) => sum + row.cells.filter((cell) => cell.value !== null).length,
                  0,
                ) -
                left.layout.rows.reduce(
                  (sum, row) => sum + row.cells.filter((cell) => cell.value !== null).length,
                  0,
                ),
            );
            const full = fullLayouts[0];
            if (full && lastOriginal) {
              cellBudget -= await recoverRuledInvoiceCells({
                layout: full.layout,
                words: full.words,
                worker,
                original: lastOriginal,
                processed: processedImage ?? lastImage,
                width: lastWidth,
                height: lastHeight,
                recognitionBudget: cellBudget,
                artifactDirectory: artifactDirectory
                  ? path.join(artifactDirectory, "ruled-cells")
                  : undefined,
              });
              const evidence = await retryOcrTableCells({
                layout: full.layout,
                worker,
                original: lastOriginal,
                processed: processedImage ?? lastImage,
                width: lastWidth,
                height: lastHeight,
                artifactDirectory: artifactDirectory
                  ? path.join(artifactDirectory, "fullpage")
                  : undefined,
                recognitionBudget: cellBudget,
              });
              cellBudget -= evidence.reduce((sum, item) => sum + item.attempts.length, 0);
              const physicalTable = full.layout.legacy
                ? (findScanTable(full.words, lastWidth, lastHeight) ?? full.layout.rectangle)
                : full.layout.rectangle;
              for (const outsideWords of sourceWordVariants) {
                let candidate = composeRenderedScanTable(
                  renderScanTable(full.layout),
                  outsideWords,
                  physicalTable,
                );
                if (correctedTitle)
                  candidate = candidate.replace(
                    /^.*Предварительный\s+сч[её]т[^\n]*$/imu,
                    correctedTitle,
                  );
                observeIdentity(candidate);
                if (invoiceTextScore(candidate) > invoiceTextScore(bestText)) {
                  bestText = candidate;
                  if (hasHardLabelCorrection)
                    unappliedRowLabelCorrection = full.words !== correctedLabelWords;
                }
              }
            }
            const rectangle = findScanTable(lastWords, lastWidth, lastHeight);
            if (rectangle && invoiceTextScore(bestText) < 1000) {
              const { createCanvas, loadImage } = await canvasImport();
              const region = createCanvas(rectangle.width + 40, rectangle.height + 40);
              const regionContext = region.getContext("2d");
              regionContext.fillStyle = "white";
              regionContext.fillRect(0, 0, region.width, region.height);
              regionContext.drawImage(
                await loadImage(lastImage),
                20 - rectangle.left,
                20 - rectangle.top,
              );
              const cropped = await worker.recognize(
                region.toBuffer("image/png"),
                {},
                { tsv: true },
              );
              const words = parseOcrWords(cropped.data.tsv).map((word) => ({
                ...word,
                x: word.x + rectangle.left - 20,
                y: word.y + rectangle.top - 20,
              }));
              const layout = analyzeScanTable(words);
              if (layout) {
                const evidence = await retryOcrTableCells({
                  layout,
                  worker,
                  original: lastOriginal ?? lastImage,
                  processed: lastImage,
                  width: lastWidth,
                  height: lastHeight,
                  artifactDirectory: artifactDirectory
                    ? path.join(artifactDirectory, "cropped")
                    : undefined,
                  recognitionBudget: cellBudget,
                });
                cellBudget -= evidence.reduce((sum, item) => sum + item.attempts.length, 0);
              }
              const table = layout ? renderScanTable(layout) : arrangeScanWords(words);
              let candidate = composeRenderedScanTable(table, lastWords, rectangle);
              if (correctedTitle)
                candidate = candidate.replace(
                  /^.*Предварительный\s+сч[её]т[^\n]*$/imu,
                  correctedTitle,
                );
              observeIdentity(candidate);
              if (invoiceTextScore(candidate) > invoiceTextScore(bestText)) {
                bestText = candidate;
                if (hasHardLabelCorrection) unappliedRowLabelCorrection = true;
              }
            }
            // Check-digit failure is a reason to re-read the printed region, not to
            // guess its final digit. Only a fresh, valid OCR value can replace it.
            for (const word of lastWords.filter(
              (word) => /^\d{10}(?:\d{2})?$/u.test(word.text) && !isValidRuTaxId(word.text),
            )) {
              const label = lastWords.some(
                (other) =>
                  /^ИНН$/iu.test(other.text) &&
                  Math.abs(other.y - word.y) < word.height &&
                  other.x < word.x &&
                  word.x - other.x < word.height * 12,
              );
              if (!label) continue;
              try {
                await worker.setParameters({
                  tessedit_pageseg_mode: PSM.SINGLE_LINE,
                  tessedit_char_whitelist: "0123456789",
                });
                const read = await worker.recognize(lastImage, {
                  rectangle: {
                    left: Math.max(0, word.x - 6),
                    top: Math.max(0, word.y - 8),
                    width: Math.min(lastWidth - word.x + 6, word.width + 12),
                    height: Math.min(lastHeight - word.y + 8, word.height + 16),
                  },
                });
                const value = read.data.text.replace(/\s/gu, "");
                if (isValidRuTaxId(value)) {
                  const candidate = bestText.replace(
                    new RegExp(`(?<=ИНН\\s*)${word.text}(?!\\d)`, "u"),
                    value,
                  );
                  if (invoiceTextScore(candidate) > invoiceTextScore(bestText))
                    bestText = candidate;
                }
              } finally {
                await worker.setParameters({
                  tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
                  tessedit_char_whitelist: "",
                });
              }
            }
          }
          unresolvedRowLabel ||= unappliedRowLabelCorrection;
          const unclassifiedScan =
            bestText.length > 150 &&
            invoiceTextScore(bestText) < 8 &&
            !/Сч[её]т|Платель|Рахунок|Накладна|Товары|Грузо|Поставщик/iu.test(bestText);
          pages.set(pageNumber, {
            text: bestText,
            rendering: {
              width: sourceImage.width,
              height: sourceImage.height,
              dpi: sourceImage.dpi,
              source: sourceImage.native ? "native" : "render",
            },
            ...(identities.size > 1 ||
            supplierIds.size > 1 ||
            recipientIds.size > 1 ||
            unclassifiedScan ||
            unresolvedRowLabel
              ? {
                  qualityWarnings: [
                    ...(identities.size > 1 || supplierIds.size > 1 || recipientIds.size > 1
                      ? ["identityDisagreement" as const]
                      : []),
                    ...(unclassifiedScan ? ["uncertainAttachment" as const] : []),
                    ...(unresolvedRowLabel ? ["unresolvedRowLabel" as const] : []),
                  ],
                }
              : {}),
          });
        }
      } finally {
        await ocrPdf.loadingTask.destroy();
      }

      return pages;
    } finally {
      await Promise.allSettled([descriptionWorker?.terminate(), vatNumericWorker?.terminate()]);
      await worker.terminate();
    }
  } catch (error) {
    if (error instanceof Error) {
      if (error.message.includes("fetch") || error.message.includes("lang")) {
        throw new PdfExtractionError(
          "pdfOcrUnavailable",
          "OCR language data is unavailable.",
          error.message,
        );
      }

      throw new PdfExtractionError("pdfOcrFailed", "OCR fallback failed.", error.message);
    }

    throw new PdfExtractionError("pdfOcrFailed", "OCR fallback failed.");
  }
};

const invoiceTextScore = (text: string): number => {
  try {
    const { parsed } = detectAndParseDocument(text);
    const incomplete = parsed.incompleteLineItems ?? [];
    const totalRows = parsed.lineItems.length + incomplete.length;
    const knownCells = incomplete.reduce(
      (sum, row) =>
        sum +
        [
          row.quantity,
          row.unitPrice,
          row.lineBaseAmount,
          row.lineVatAmount,
          row.lineTotalAmount,
        ].filter((value) => value !== null).length,
      0,
    );
    const printedCount = text.match(/Всего\s+наименований\s+(\d+)/iu)?.[1];
    const excessRows = printedCount ? Math.max(0, totalRows - Number(printedCount)) : 0;
    return (
      (parsed.reviewRequired || needsInvoiceReview(parsed) ? 10 : 1000) +
      Math.min(totalRows, 50) * 10 +
      Math.min(parsed.lineItems.length, 50) +
      Math.min(knownCells, 250) / 1000 -
      Math.min(excessRows * 20, totalRows * 5)
    );
  } catch {
    if (!text.trim()) return 0;
    if (isInvoiceAttachmentPage(text)) return 8;
    // A damaged scanner layer and a fresh OCR pass may both fail parsing. Prefer
    // recoverable invoice structure over an arbitrary tie that retains the old layer.
    return (
      1 +
      financialPageStructureScore(text) +
      (getSupportingVatEvidence(text) ? 2 : 0) +
      (getRuInvoiceIdentity(text) ? 3 : 0) +
      (/Всего к оплате:\s*[|~_—]*\s*\d[\d\s]*[.,-]\d{2}/iu.test(text) ? 2 : 0) +
      (/ИНН\s*\d{10}(?:\d{2})?(?!\d)/iu.test(text) ? 1 : 0)
    );
  }
};
