import { PDFDocument } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  ocrEnabled: false,
  extract: vi.fn(),
  extractVisible: vi.fn().mockResolvedValue(null),
  rust: vi.fn(),
  RustOcrError: class extends Error {
    constructor(readonly code: "unsupportedFile" | "ocrUnavailable" | "ocrFailed") {
      super(code);
    }
  },
}));
vi.mock("./ocr-config", () => ({
  get invoiceOcrEnabled() {
    return state.ocrEnabled;
  },
}));
vi.mock("./extract-pdf-text", () => ({
  PdfExtractionError: class extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  },
  extractPdfPageDetails: async (bytes: Uint8Array) =>
    (await state.extract(bytes)).map((text: string) => ({ text })),
  extractVisiblePdfPages: state.extractVisible,
}));
vi.mock("./rust-ocr", () => ({ recognizeRustOcr: state.rust, RustOcrError: state.RustOcrError }));
import { countRuPaymentInvoices } from "./invoice-ru";
import { detectAndParseDocument } from "./registry";
import {
  groupInvoicePages,
  groupRustInvoicePages,
  prepareInvoiceFiles,
  preparePdfInvoices,
} from "./split-invoices";

const first = "Счет № 9001 от 2 мая 2031 г.\nПервая позиция";
const second = "Счет № 9002 от 3 мая 2031 г.\nДругая позиция";
const transfer = `Универсальный Счет-фактура № 31 от 2 мая 2031 г.
передаточный
документ
Продавец: ООО "Поставщик"
Покупатель: ООО "Покупатель"
Всего к оплате 20,00 X 4,40 24,40`;
const transferContinuation = `Наименование экономического субъекта — составителя документа
ООО "Поставщик" [14] ООО "Покупатель" [19]
М.П.`;

describe("invoice pages and attachments", () => {
  it.each([
    "Доставка по товарно-транспортной накладной",
    "Основание: товарная накладная № 123",
    "Товарная накладная № 123",
  ])("keeps an invoice whose notes mention a waybill: %s", (note) => {
    const groups = groupInvoicePages([first, `${second}\n${note}`]);
    expect(groups.map((group) => group.pageNumbers)).toEqual([[1], [2]]);
    expect(groups[1].text).toContain("Счет № 9002");
    expect(groups[1].text).toContain("Другая позиция");
  });
  it.each(["Товарная накладная № 123", "Транспортная накладная", "Товарно-транспортная накладная"])(
    "ignores invoice references below a real attachment heading: %s",
    (heading) => {
      const groups = groupInvoicePages([
        first,
        `${heading}\nСчет № 9999 от 9 мая 2031 г.\nИтого: 999,00`,
        second,
      ]);
      expect(groups.map((group) => group.pageNumbers)).toEqual([[1, 2], [3]]);
      expect(groups[0].text).toBe(first);
    },
  );
  it.each([
    "Счет No 9001 от 1 мая 2031",
    "Счет Мо 9001 от 01.05.2031",
    "Счет № 9001 от 01.05.2031",
    "Предварительный счет № 193 Дата 23.10.2031",
    "Предварительный счет NQ 193\nДата 23,10,2031",
  ])("removes repeated supported headers: %s", (header) => {
    const groups = groupInvoicePages([`${header}\nПервая позиция`, `${header}\nПоследняя позиция`]);
    expect(groups).toHaveLength(1);
    expect(groups[0].identity).not.toBeNull();
    expect(groups[0].pageNumbers).toEqual([1, 2]);
    expect(countRuPaymentInvoices(groups[0].text)).toBe(1);
    expect(groups[0].text).toContain("Первая позиция");
    expect(groups[0].text).toContain("Последняя позиция");
  });
  it("keeps a TTN with its invoice and excludes its amounts and invoice references from parsing", () => {
    const groups = groupInvoicePages([
      first,
      "Товарно-транспортная накладная\nСчет № 9999 от 9 мая 2031 г.\nИтого: 999999,00",
      second,
    ]);
    expect(groups.map((group) => group.pageNumbers)).toEqual([[1, 2], [3]]);
    expect(groups[0]?.text).toBe(first);
  });
  it("keeps continuations and repeated headers together", () => {
    const groups = groupInvoicePages([
      first,
      "Продолжение таблицы",
      first.replace("Первая позиция", "Последняя позиция"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.pageNumbers).toEqual([1, 2, 3]);
    expect(groups[0]?.text).toContain("Последняя позиция");
    expect(groups[0]?.text.match(/Счет №/gu)).toHaveLength(1);
  });
  it("does not split a page with no identifiable invoice header", () => {
    expect(groupInvoicePages([first, "Печать и подпись"])).toHaveLength(1);
  });
  it("splits preliminary invoices but ignores bank account labels", () => {
    const pages = [193, 194].map(
      (number) =>
        `ИНН 1111111111 Р/счет № 12345678901234567890\nПредварительный счет № ${number} Дата 23.10.2031\nТаблица`,
    );
    expect(groupInvoicePages(pages).map((group) => group.pageNumbers)).toEqual([[1], [2]]);
  });
});

describe("Rust payment packets", () => {
  it("drops transfer and waybill pages while keeping physical numbers and invoice continuations", () => {
    const continuation = "Последняя строка таблицы\nИтого: 24,40";
    const groups = groupRustInvoicePages([
      first,
      transfer,
      transferContinuation,
      continuation,
      "Товарно-транспортная накладная № 11\nОснование: Счет № 9002 от 3 мая 2031 г.",
      second,
    ]);
    expect(groups.map(({ pageNumbers, text }) => ({ pageNumbers, text }))).toEqual([
      { pageNumbers: [1, 4], text: `${first}\n\n${continuation}` },
      { pageNumbers: [6], text: second },
    ]);
  });

  it("keeps a standalone transfer document and its last page", () => {
    expect(groupRustInvoicePages([transfer, transferContinuation])).toEqual([
      { pageNumbers: [1, 2], text: `${transfer}\n\n${transferContinuation}`, identity: null },
    ]);
  });

  it("keeps a payment invoice whose notes mention a transfer document", () => {
    const text = `${first}\nУниверсальный передаточный документ будет передан отдельно.`;
    expect(groupRustInvoicePages([text, transfer])).toEqual([
      { pageNumbers: [1], text, identity: "9001:02.05.2031" },
    ]);
  });
});

it("saves a separate PDF per invoice with the TTN attached and stable bytes on retry", async () => {
  const original = await PDFDocument.create({ updateMetadata: false });
  for (let index = 0; index < 3; index++) original.addPage([200, 200]);
  const file = new File([new Uint8Array(await original.save())], "batch.pdf", {
    type: "application/pdf",
  });
  state.extract.mockResolvedValue([first, "Товарно-транспортная накладная\nИтого: 999,00", second]);
  const parts = await preparePdfInvoices(file);
  if (!parts) throw new Error("Expected PDF parts");
  expect(parts?.map((part) => part.sourcePages)).toEqual([[1, 2], [3]]);
  expect(
    await PDFDocument.load(await parts[0].file.arrayBuffer()).then((pdf) => pdf.getPageCount()),
  ).toBe(2);
  expect(parts?.[0]?.extractedText).toBe(first);
  const retry = await preparePdfInvoices(file, [3]);
  if (!retry) throw new Error("Expected PDF retry");
  expect(retry).toHaveLength(1);
  expect(new Uint8Array(await retry[0].file.arrayBuffer())).toEqual(
    new Uint8Array(await parts[1].file.arrayBuffer()),
  );
  await expect(preparePdfInvoices(file, [1])).rejects.toThrow("Invalid invoice pages");
});

it("does not split an invoice when a following page only refers to a different invoice", () => {
  const groups = groupInvoicePages([first, "Приложение\nОснование: Счет № 9999 от 9 мая 2031 г."]);
  expect(groups).toHaveLength(1);
  expect(groups[0]?.pageNumbers).toEqual([1, 2]);
});

it("reuses OCR when counterparty confirmation resubmits a PDF or another upload is already extracting it", async () => {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.setTitle("counterparty-cache");
  pdf.addPage();
  pdf.addPage();
  const file = new File([new Uint8Array(await pdf.save())], "cache.pdf");
  state.extract.mockClear();
  state.extract.mockResolvedValue([first, second]);
  const [initial, concurrent] = await Promise.all([
    preparePdfInvoices(file),
    preparePdfInvoices(file),
  ]);
  const retry = await preparePdfInvoices(file, [2]);
  expect(initial).toHaveLength(2);
  expect(concurrent).toHaveLength(2);
  expect(retry?.[0].sourcePages).toEqual([2]);
  expect(state.extract).toHaveBeenCalledTimes(1);
});

it("retries OCR after an extraction failure rather than caching the error", async () => {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.setTitle("failed-extraction-cache");
  pdf.addPage();
  const file = new File([new Uint8Array(await pdf.save())], "retry.pdf");
  state.extract.mockClear();
  state.extract.mockRejectedValueOnce(new Error("OCR unavailable")).mockResolvedValue([first]);
  await expect(preparePdfInvoices(file)).rejects.toThrow("OCR unavailable");
  expect(await preparePdfInvoices(file)).toHaveLength(1);
  expect(state.extract).toHaveBeenCalledTimes(2);
});

describe("default invoice upload extraction", () => {
  beforeEach(() => {
    state.ocrEnabled = true;
  });
  afterEach(() => {
    state.ocrEnabled = false;
    vi.unstubAllEnvs();
  });

  async function pdfFile(title: string, pageCount: number) {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    pdf.setTitle(title);
    for (let page = 0; page < pageCount; page++) pdf.addPage();
    return new File([new Uint8Array(await pdf.save())], `${title}.pdf`);
  }

  const pages = (...texts: string[]) =>
    texts.map((text, index) => ({
      pageNumber: index + 1,
      text,
      rawText: "separate CLI text",
      warnings: [],
    }));

  it("coalesces Rust OCR and preserves stable reviewed PDF parts on retry", async () => {
    vi.stubEnv("LOADER_PDF_OCR", undefined);
    const file = await pdfFile("rust-default-cache", 2);
    state.rust.mockReset().mockResolvedValue(pages(first, second));
    state.extract.mockClear();
    const [initial, concurrent] = await Promise.all([
      prepareInvoiceFiles(file),
      prepareInvoiceFiles(file),
    ]);
    expect(initial).toMatchObject([
      { sourcePages: [1], extractedText: first, ocrEngine: "rust", reviewRequired: true },
      { sourcePages: [2], extractedText: second, ocrEngine: "rust", reviewRequired: true },
    ]);
    expect(concurrent).toHaveLength(2);
    expect(state.extract).not.toHaveBeenCalled();
    const retry = await prepareInvoiceFiles(file, [2]);
    expect(retry?.[0].sourcePages).toEqual([2]);
    expect(await retry?.[0].file.arrayBuffer()).toEqual(await initial?.[1].file.arrayBuffer());
    expect(state.rust).toHaveBeenCalledTimes(1);
    await expect(prepareInvoiceFiles(file, [2, 1])).rejects.toMatchObject({
      code: "pdfReadFailed",
    });

    vi.stubEnv("LOADER_PDF_OCR", "legacy");
    state.extract.mockResolvedValue([first, second]);
    expect(await prepareInvoiceFiles(file, [2])).toMatchObject([
      { sourcePages: [2], extractedText: second, ocrEngine: "legacy" },
    ]);
    expect(state.rust).toHaveBeenCalledTimes(1);
    expect(state.extract).toHaveBeenCalledTimes(1);
  });

  it("keeps an original raster as one reviewed part even with the PDF opt-out", async () => {
    vi.stubEnv("LOADER_PDF_OCR", "legacy");
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0x77])], "mistyped.xls", {
      type: "application/pdf",
    });
    state.rust.mockReset().mockResolvedValue(pages(first));
    const parts = await prepareInvoiceFiles(file, [1]);
    expect(parts).toEqual([
      { file, extractedText: first, ocrEngine: "rust", reviewRequired: true },
    ]);
    expect(parts?.[0].file).toBe(file);
    await expect(prepareInvoiceFiles(file, [2])).rejects.toMatchObject({ code: "pdfReadFailed" });
    await expect(prepareInvoiceFiles(new File(["other"], "book.xls"))).resolves.toBeNull();
    expect(state.rust).toHaveBeenCalledTimes(1);
  });

  it("stores only the payment page from a payment invoice and UPD packet", async () => {
    vi.stubEnv("LOADER_PDF_OCR", "rust");
    const file = await pdfFile("payment-with-upd", 3);
    state.rust.mockReset().mockResolvedValue(pages(first, transfer, transferContinuation));

    const parts = await prepareInvoiceFiles(file);
    expect(parts).toMatchObject([
      { sourcePages: [1], extractedText: first, ocrEngine: "rust", reviewRequired: true },
    ]);
    const result = parts?.[0].file;
    if (!result) throw new Error("Expected the prepared invoice PDF");
    expect((await PDFDocument.load(await result.arrayBuffer())).getPageCount()).toBe(1);
    expect((await PDFDocument.load(await file.arrayBuffer())).getPageCount()).toBe(3);
    const retry = await prepareInvoiceFiles(file, [1]);
    expect(await retry?.[0].file.arrayBuffer()).toEqual(await result.arrayBuffer());
    await expect(prepareInvoiceFiles(file, [2])).rejects.toMatchObject({ code: "pdfReadFailed" });
    expect(state.rust).toHaveBeenCalledTimes(1);
  });

  it.each([
    { engine: "rust", mode: "Rust" },
    { engine: "legacy", mode: "legacy" },
    { engine: undefined, mode: "unconfigured production" },
  ])(
    "uses a reconciled visible-text invoice without OCR in $mode mode",
    async ({ engine, mode }) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("LOADER_PDF_OCR", engine);
      vi.stubEnv("LOADER_OCR_BINARY", undefined);
      vi.stubEnv("LOADER_OCR_MODELS_DIR", undefined);
      vi.stubEnv("LOADER_OCR_ORT_LIBRARY", undefined);
      const file = await pdfFile(`visible-payment-${mode}`, 1);
      const text = completeInvoice(9003, 150);
      state.extractVisible.mockResolvedValueOnce([{ text }]);
      state.rust.mockClear();
      state.extract.mockClear();

      await expect(prepareInvoiceFiles(file)).resolves.toEqual([
        { file, extractedText: text, ocrEngine: "text" },
      ]);
      expect(state.rust).not.toHaveBeenCalled();
      expect(state.extract).not.toHaveBeenCalled();
    },
  );

  it("reports Rust failure and retries the same bytes without legacy fallback", async () => {
    vi.stubEnv("LOADER_PDF_OCR", undefined);
    const file = await pdfFile("rust-default-failure", 1);
    state.extract.mockClear();
    state.rust
      .mockReset()
      .mockRejectedValueOnce(new state.RustOcrError("ocrUnavailable"))
      .mockResolvedValue(pages(first));
    await expect(prepareInvoiceFiles(file)).rejects.toMatchObject({ code: "pdfOcrUnavailable" });
    await expect(prepareInvoiceFiles(file)).resolves.toEqual([
      { file, extractedText: first, ocrEngine: "rust", reviewRequired: true },
    ]);
    expect(state.rust).toHaveBeenCalledTimes(2);
    expect(state.extract).not.toHaveBeenCalled();
  });

  it("preserves legacy PDF import in an unconfigured production install", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LOADER_PDF_OCR", undefined);
    vi.stubEnv("LOADER_OCR_BINARY", undefined);
    vi.stubEnv("LOADER_OCR_MODELS_DIR", undefined);
    vi.stubEnv("LOADER_OCR_ORT_LIBRARY", undefined);
    const file = await pdfFile("unconfigured-production", 1);
    state.extract.mockClear().mockResolvedValue([first]);
    state.rust.mockReset().mockRejectedValue(new state.RustOcrError("ocrUnavailable"));
    await expect(prepareInvoiceFiles(file)).resolves.toEqual([
      { file, extractedText: first, ocrEngine: "legacy" },
    ]);
    expect(state.rust).not.toHaveBeenCalled();

    vi.stubEnv("LOADER_PDF_OCR", "rust");
    await expect(prepareInvoiceFiles(file)).rejects.toMatchObject({ code: "pdfOcrUnavailable" });
    vi.stubEnv("LOADER_PDF_OCR", undefined);
    vi.stubEnv("LOADER_OCR_BINARY", "/configured/loader-ocr");
    await expect(prepareInvoiceFiles(file)).rejects.toMatchObject({ code: "pdfOcrUnavailable" });
    expect(state.rust).toHaveBeenCalledTimes(2);
    expect(state.extract).toHaveBeenCalledTimes(1);
  });
});

it("rejects scans and raster files while importing PDFs only from their text layer", async () => {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  pdf.setTitle("ocr disabled");
  pdf.addPage();
  const file = new File([new Uint8Array(await pdf.save())], "document.pdf");
  const photo = new File([new Uint8Array([0xff, 0xd8, 0xff, 0x77])], "document.jpg");
  state.extractVisible.mockResolvedValueOnce(null).mockResolvedValueOnce([{ text: first }]);
  state.rust.mockClear();
  state.extract.mockClear();

  await expect(prepareInvoiceFiles(photo)).rejects.toMatchObject({ code: "pdfHasNoTextLayer" });
  await expect(prepareInvoiceFiles(file)).rejects.toMatchObject({ code: "pdfHasNoTextLayer" });
  await expect(prepareInvoiceFiles(file)).resolves.toEqual([
    { file, extractedText: first, ocrEngine: "text" },
  ]);
  expect(state.rust).not.toHaveBeenCalled();
  expect(state.extract).not.toHaveBeenCalled();
});

const completeInvoice = (number: number, amount: number) => `Счет № ${number} от 1 мая 2031 г.
Поставщик (Исполнитель): ООО "Демо-печать", ИНН 1111111117
Покупатель (Заказчик): ООО "Демо-пресса", ИНН 2222222223
Основание: Договор
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
1 Газета "Демо" №1 1 шт ${amount},00 ${amount},00
Итого: ${amount},00 Без НДС Всего к оплате: ${amount},00`;

const paymentOrder = (invoice: number, amount: number) => `Платежное поручение № 172
Сумма прописью
HHH 2222222223 КПП 222222222 Cymma ${amount}-00
ООО "Демо-пресса"
Плательщик
Банк плательщика
Банк получателя
ИНН 1111111117 КПП 111111111
ООО "Демо-печать"
Получатель
Оплата по счету № ${invoice} от 01.05.2031 г.
Назначение платежа
Подписи Отметки банка`;

it("links bank orders by their printed references even when the invoices have equal totals", () => {
  const invoices = [completeInvoice(9001, 20), completeInvoice(9002, 20)];
  const groups = groupInvoicePages([...invoices, paymentOrder(9001, 20), paymentOrder(9002, 20)]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([
    [1, 3],
    [2, 4],
  ]);
  expect(groups.map((group) => group.text)).toEqual(invoices);
  expect(groups.some((group) => group.reviewRequired)).toBe(false);
});

it("reads bank-order fields displaced by embedded PDF text extraction", () => {
  const order = paymentOrder(9001, 20)
    .replace(" Cymma 20-00", "\nСумма")
    .replace("Плательщик\n", "Плательщик\n20 - 00\n")
    .replace("ИНН 1111111117", "Сч. № 12345678901234567890ИНН 1111111117")
    .replace("01.05.2031", "01 . 05 . 2031");
  const groups = groupInvoicePages([completeInvoice(9001, 20), completeInvoice(9002, 20), order]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1, 3], [2]]);
  expect(groups.some((group) => group.reviewRequired)).toBe(false);
});

it("keeps a proven bank attachment with an unparsed invoice in review", () => {
  const unreadable = completeInvoice(9001, 20)
    .replace("Поставщик", "Постащк")
    .replace("Покупатель", "Покупаель")
    .replace("Всего к оплате: 20,00", "\nВсего наименований 1, на сумму 20,00");
  expect(() => detectAndParseDocument(unreadable)).toThrow();
  const groups = groupInvoicePages([unreadable, completeInvoice(9002, 20), paymentOrder(9001, 20)]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1, 3], [2]]);
  expect(groups[0]).toMatchObject({ text: unreadable, reviewRequired: true });
  expect(groups[1].reviewRequired).toBeUndefined();
});

it.each([
  paymentOrder(9999, 20),
  paymentOrder(9001, 21),
  paymentOrder(9001, 20).replace("1111111117", "3333333330"),
  paymentOrder(9001, 20).replace("01.05.2031", "02.05.2031"),
  paymentOrder(9001, 20).replace(
    "Назначение платежа",
    "Оплата счета № 9002 от 01.05.2031\nНазначение платежа",
  ),
])("isolates a bank order with a conflicting or ambiguous reference", (order) => {
  const groups = groupInvoicePages([completeInvoice(9001, 20), completeInvoice(9002, 20), order]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1], [2], [3]]);
  expect(groups.every((group) => group.reviewRequired)).toBe(true);
});

it("retains a corroborated single-invoice packet with an unresolved reference for review", () => {
  const invoice = completeInvoice(9001, 20);
  const groups = groupInvoicePages([paymentOrder(9999, 20), invoice]);
  expect(groups).toMatchObject([{ pageNumbers: [1, 2], text: invoice, reviewRequired: true }]);
});

it("retains an existing single-invoice packet if a bank-order role is unreadable", () => {
  const invoice = completeInvoice(9001, 20);
  const order = paymentOrder(9001, 20).replace("\nПолучатель", "");
  const groups = groupInvoicePages([order, invoice]);
  expect(groups).toMatchObject([{ pageNumbers: [1, 2], text: invoice, reviewRequired: true }]);
});

it("leaves a standalone payment order intact", () => {
  const order = paymentOrder(9001, 20).replace("Оплата по счету №", "Оплата\nСчет №");
  expect(groupInvoicePages([order])).toEqual([{ pageNumbers: [1], text: order, identity: null }]);
});

it("moves a preceding waybill only when its printed supplier INN and total match one invoice", () => {
  const groups = groupInvoicePages([
    completeInvoice(9001, 10),
    "Товарная накладная\nИНН 1111111117\nВсего по накладной: 20,00",
    completeInvoice(9002, 20),
  ]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1], [2, 3]]);
  expect(groups.every((group) => !group.reviewRequired)).toBe(true);
});

it("requires review on adjacent invoice groups when attachment association is ambiguous", () => {
  const groups = groupInvoicePages([
    completeInvoice(9001, 10),
    "Товарная накладная\nИНН 1111111117\nИтого: 10,00",
    completeInvoice(9002, 10),
  ]);
  expect(groups.map((group) => group.reviewRequired)).toEqual([true, true]);
});

it("propagates OCR identity warnings without contaminating source text", () => {
  const pages = [completeInvoice(9001, 10)];
  const groups = groupInvoicePages(pages, [
    { text: pages[0], qualityWarnings: ["identityDisagreement"] },
  ]);
  expect(groups[0].reviewRequired).toBe(true);
  expect(groups[0].text).toBe(pages[0]);
});

it("does not treat a line amount as the attachment gross when its footer is unreadable", () => {
  const groups = groupInvoicePages([
    completeInvoice(9001, 10),
    "Товарная накладная\nИНН 1111111117\nПозиция: 20,00\nИтого: unreadable",
    completeInvoice(9002, 20),
  ]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1, 2], [3]]);
  expect(groups.map((group) => group.reviewRequired)).toEqual([true, true]);
});

it("requires review on both adjacent invoices when an OCR page remains unclassified", () => {
  const pages = [completeInvoice(9001, 10), "Unclassified scan", completeInvoice(9002, 20)];
  const groups = groupInvoicePages(pages, [
    { text: pages[0] },
    { text: pages[1], qualityWarnings: ["uncertainAttachment"] },
    { text: pages[2] },
  ]);
  expect(groups.map((group) => group.reviewRequired)).toEqual([true, true]);
});

it.each(["Итого без учета НДС: 20,00", "Итого НДС: 20,00", "Итого: 20,00"])(
  "does not attach a waybill using a net, VAT-only or ambiguous footer: %s",
  (footer) => {
    const groups = groupInvoicePages([
      completeInvoice(9001, 24),
      `Товарная накладная\nИНН 1111111117\n${footer}`,
      completeInvoice(9002, 20),
    ]);
    expect(groups.map((group) => group.pageNumbers)).toEqual([[1, 2], [3]]);
    expect(groups.map((group) => group.reviewRequired)).toEqual([true, true]);
  },
);

const supportingVat = (amount = 20) => `Счет-фактура № 73 от 2 мая 2031 г.
ИНН/КПП продавца: 1111111117/111111111
ИНН/КПП покупателя: 2222222223/222222222
Всего к оплате (9) | ${amount},00 X | 0,00 | ${amount},00 |`;

it("associates a rotated VAT supporting page using both party roles and all printed totals", () => {
  const pages = [completeInvoice(9001, 10), supportingVat(), completeInvoice(9002, 20)];
  const details = pages.map((text, index) => ({
    text,
    ...(index === 1 ? { qualityWarnings: ["uncertainAttachment" as const] } : {}),
  }));
  const groups = groupInvoicePages(pages, details);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1], [2, 3]]);
  expect(groups.some((group) => group.reviewRequired)).toBe(false);
  expect(groups[1].text).not.toContain("Счет-фактура");
  expect(details[1].qualityWarnings).toEqual(["uncertainAttachment"]);
});

it("does not resolve an identity disagreement after matching a VAT attachment", () => {
  const pages = [completeInvoice(9001, 20), supportingVat()];
  const groups = groupInvoicePages(pages, [
    { text: pages[0] },
    { text: pages[1], qualityWarnings: ["identityDisagreement", "uncertainAttachment"] },
  ]);
  expect(groups[0].reviewRequired).toBe(true);
});

it.each([
  ["seller", (text: string) => text.replace("1111111117", "3333333330")],
  ["buyer", (text: string) => text.replace("2222222223", "3333333330")],
  ["invalid seller checksum", (text: string) => text.replace("1111111117", "1111111111")],
  ["missing buyer", (text: string) => text.replace(/ИНН\/КПП покупателя:[^\n]*/u, "")],
  ["missing net", (text: string) => text.replace("| 20,00 X", "| unreadable X")],
  ["wrong VAT", (text: string) => text.replace("0,00", "1,00")],
  [
    "different balanced net and VAT",
    (text: string) => text.replace("20,00 X | 0,00", "19,00 X | 1,00"),
  ],
  ["malformed seller KPP", (text: string) => text.replace("/111111111", "/1111111111")],
  ["malformed buyer KPP", (text: string) => text.replace("/222222222", "/22222222")],
  ["unreadable seller KPP", (text: string) => text.replace("/111111111", " / unreadable")],
  ["unreadable buyer KPP", (text: string) => text.replace("/222222222", " / 2222222222")],
  ["wrong gross", (text: string) => text.replace(/20,00 \|$/u, "21,00 |")],
  ["VAT predates payment", (text: string) => text.replace("2 мая", "30 апреля")],
  ["invalid calendar", (text: string) => text.replace("2 мая", "31 апреля")],
  ["seller KPP", (text: string) => text.replace("/111111111", "/333333333")],
  ["buyer KPP", (text: string) => text.replace("/222222222", "/333333333")],
  ["parenthesized gross", (text: string) => text.replace(/20,00 \|$/u, "(20,00) |")],
] as const)(
  "keeps a supporting VAT page separate when %s disagrees or is unreadable",
  (_, change) => {
    const payment = completeInvoice(9001, 20)
      .replace("ИНН 1111111117", "ИНН 1111111117, КПП 111111111")
      .replace("ИНН 2222222223", "ИНН 2222222223, КПП 222222222");
    const groups = groupInvoicePages([payment, change(supportingVat())]);
    expect(groups.map((group) => group.pageNumbers)).toEqual([[1], [2]]);
    expect(groups[1].reviewRequired).toBe(true);
  },
);

it("keeps a VAT supporting page separate when two payments have identical matching evidence", () => {
  const groups = groupInvoicePages([
    completeInvoice(9001, 20),
    supportingVat(),
    completeInvoice(9002, 20),
  ]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1], [2], [3]]);
  expect(groups[1].reviewRequired).toBe(true);
});

it("preserves standalone VAT documents and continuations without payment-bundle semantics", () => {
  const text = supportingVat();
  const groups = groupInvoicePages([text, "Продолжение таблицы"]);
  expect(groups).toHaveLength(1);
  expect(groups[0].pageNumbers).toEqual([1, 2]);
  expect(groups[0].text).toBe(`${text}\n\nПродолжение таблицы`);
  expect(groups[0].reviewRequired).toBeUndefined();
});

it("reads explicitly printed KPP with whitespace around its slash", () => {
  const pages = [
    completeInvoice(9001, 20),
    supportingVat()
      .replaceAll("/111111111", " / 111111111")
      .replaceAll("/222222222", " / 222222222"),
  ];
  expect(groupInvoicePages(pages).map((group) => group.pageNumbers)).toEqual([[1, 2]]);
});

it("retains review on every possible payment parent when a recognizable VAT remains unresolved", () => {
  const groups = groupInvoicePages([
    completeInvoice(9001, 10),
    supportingVat().replace("20,00 X | 0,00 | 20,00", "unreadable"),
    completeInvoice(9002, 20),
  ]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1], [2], [3]]);
  expect(groups.map((group) => group.reviewRequired)).toEqual([true, true, true]);
});
it.each(["Хх", "XxX"])(
  "accepts repeated nonnumeric cross placeholders (%s) without altering printed amounts",
  (placeholder) => {
    const groups = groupInvoicePages([
      completeInvoice(9001, 20),
      supportingVat().replace(" X ", ` ${placeholder} `),
    ]);
    expect(groups.map((group) => group.pageNumbers)).toEqual([[1, 2]]);
    expect(groups[0].reviewRequired).toBeUndefined();
  },
);

it("normalizes only whitespace and leading quotation punctuation inside a labelled VAT INN", () => {
  const vat = supportingVat()
    .replace("1111111117/", "'111 1111117/")
    .replace("2222222223/", "‚222222222 3/");
  const groups = groupInvoicePages([completeInvoice(9001, 20), vat]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1, 2]]);
  expect(groups[0].reviewRequired).toBeUndefined();
});
it.each(["2 мая 20317", "02.05.20317"])(
  "rejects extra year digits instead of truncating a VAT date: %s",
  (date) => {
    const groups = groupInvoicePages([
      completeInvoice(9001, 20),
      supportingVat().replace("2 мая 2031", date),
    ]);
    expect(groups.map((group) => group.pageNumbers)).toEqual([[1], [2]]);
    expect(groups.every((group) => group.reviewRequired)).toBe(true);
  },
);
it.each(["\n", " "])(
  "rejects conflicting repeated role-bound party IDs instead of selecting the first (%j)",
  (separator) => {
    const vat = `${supportingVat()}${separator}ИНН/КПП покупателя: 3333333330/222222222`;
    const groups = groupInvoicePages([completeInvoice(9001, 20), vat]);
    expect(groups.map((group) => group.pageNumbers)).toEqual([[1], [2]]);
    expect(groups[0].reviewRequired).toBe(true);
  },
);

it("recognizes a VAT title preceded only by a scanned table border", () => {
  const groups = groupInvoicePages([completeInvoice(9001, 20), `| ${supportingVat()}`]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1, 2]]);
  expect(groups[0].reviewRequired).toBeUndefined();
});

it("keeps payment invoice continuations when later notes reference a VAT document", () => {
  const first = `${completeInvoice(9001, 10)}\nСчет-фактура № 73 от 2 мая 2031 г.\nПримечание к основанию`;
  const groups = groupInvoicePages([first, "Продолжение таблицы", completeInvoice(9002, 20)]);
  expect(groups.map((group) => group.pageNumbers)).toEqual([[1, 2], [3]]);
  expect(groups[0].identity).not.toBeNull();
  expect(groups[0].text).toContain("Продолжение таблицы");
  expect(groups.every((group) => !group.reviewRequired)).toBe(true);
});
