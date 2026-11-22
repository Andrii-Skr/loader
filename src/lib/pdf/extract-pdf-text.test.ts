import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  extract: vi.fn(),
  source: vi.fn(),
  render: vi.fn(),
  createWorker: vi.fn(),
  recognize: vi.fn(),
  setParameters: vi.fn(),
  terminate: vi.fn(),
  destroy: vi.fn(),
  ocrDestroy: vi.fn(),
  getProxy: vi.fn(),
  vatFooter: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(async () => Buffer.from("pdf")),
  mkdir: vi.fn(),
}));
vi.mock("unpdf", () => ({
  definePDFJSModule: vi.fn(async () => {}),
  getDocumentProxy: mocks.getProxy,
  createIsomorphicCanvasFactory: vi.fn(async () => class {}),
  extractText: mocks.extract,
  renderPageAsImage: mocks.render,
}));
vi.mock("./ocr-vat-footer", () => ({ recoverSupportingVatFooter: mocks.vatFooter }));
vi.mock("./ocr-image", async () => {
  const actual = await vi.importActual<typeof import("./ocr-image")>("./ocr-image");
  return {
    ...actual,
    readOcrSourceImage: async (...args: Parameters<typeof actual.readOcrSourceImage>) =>
      (await mocks.source(...args)) ?? actual.readOcrSourceImage(...args),
  };
});
vi.mock("tesseract.js", () => ({
  PSM: { AUTO: 3, SINGLE_BLOCK: 6 },
  createWorker: mocks.createWorker,
}));
vi.mock("@napi-rs/canvas", () => ({
  loadImage: vi.fn(async () => ({ width: 2, height: 2 })),
  createCanvas: () => ({
    width: 2,
    height: 2,
    toBuffer: () => Buffer.from("cleaned image"),
    getContext: () => ({
      drawImage: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      fillRect: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray(16) }),
      putImageData: vi.fn(),
    }),
  }),
}));
import { extractPdfPageDetails, extractPdfText } from "./extract-pdf-text";
import positionedCells from "./fixtures/order-invoices/9005-positions.json";

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.getProxy
    .mockResolvedValueOnce({ numPages: 3, loadingTask: { destroy: mocks.destroy } })
    .mockResolvedValue({ numPages: 3, loadingTask: { destroy: mocks.ocrDestroy } });
  mocks.extract.mockResolvedValue({ text: ["Header", "", "Footer"] });
  mocks.render.mockResolvedValue(new Uint8Array([1]));
  mocks.recognize.mockResolvedValue({ data: { text: "Scanned table" } });
  mocks.createWorker.mockResolvedValue({
    recognize: mocks.recognize,
    setParameters: mocks.setParameters,
    terminate: mocks.terminate,
  });
});
it("OCRs only the scanned page and preserves the surrounding text in page order", async () => {
  expect(await extractPdfText("mixed.pdf")).toBe("Header\n\nScanned table\n\nFooter");
  expect(mocks.render).toHaveBeenCalledTimes(1);
  expect(mocks.render).toHaveBeenCalledWith(
    expect.objectContaining({ loadingTask: { destroy: mocks.ocrDestroy } }),
    2,
    expect.any(Object),
  );
  expect(mocks.terminate).toHaveBeenCalledTimes(1);
  expect(mocks.destroy).toHaveBeenCalledTimes(1);
  expect(mocks.ocrDestroy).toHaveBeenCalledTimes(1);
});
it("does not start OCR when all pages have a text layer", async () => {
  mocks.extract.mockResolvedValue({ text: ["Page 1", "Page 2"] });
  expect(await extractPdfText("text.pdf")).toBe("Page 1\n\nPage 2");
  expect(mocks.createWorker).not.toHaveBeenCalled();
});
it("uses one worker for all scanned pages", async () => {
  mocks.extract.mockResolvedValue({ text: ["", "  ", ""] });
  mocks.recognize
    .mockResolvedValueOnce({ data: { text: "One" } })
    .mockResolvedValueOnce({ data: { text: "Two" } })
    .mockResolvedValueOnce({ data: { text: "Three" } });
  expect(await extractPdfText("scanned.pdf")).toBe("One\n\nTwo\n\nThree");
  expect(mocks.createWorker).toHaveBeenCalledTimes(1);
  expect(mocks.render.mock.calls.map((call) => call[1])).toEqual([1, 2, 3]);
});
it("reports an unreadable document when OCR also finds no text", async () => {
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize.mockResolvedValue({ data: { text: "  " } });
  await expect(extractPdfText("empty.pdf")).rejects.toMatchObject({ code: "pdfHasNoTextLayer" });
});
it("reports a mixed-document OCR failure and releases both worker and PDF", async () => {
  mocks.recognize.mockRejectedValue(new Error("recognition failed"));
  await expect(extractPdfText("mixed.pdf")).rejects.toMatchObject({ code: "pdfOcrFailed" });
  expect(mocks.terminate).toHaveBeenCalledTimes(1);
  expect(mocks.destroy).toHaveBeenCalledTimes(1);
});
it("preserves the unavailable-language error for scanned pages", async () => {
  mocks.createWorker.mockRejectedValue(new Error("fetch language failed"));
  await expect(extractPdfText("mixed.pdf")).rejects.toMatchObject({ code: "pdfOcrUnavailable" });
  expect(mocks.destroy).toHaveBeenCalledTimes(1);
});

it("keeps bytes available for OCR after PDF.js transfers the first buffer", async () => {
  mocks.getProxy.mockReset();
  mocks.getProxy
    .mockImplementationOnce(async (data: Uint8Array) => {
      structuredClone(data.buffer, { transfer: [data.buffer] });
      return { numPages: 3, loadingTask: { destroy: mocks.destroy } };
    })
    .mockResolvedValue({ numPages: 3, loadingTask: { destroy: mocks.ocrDestroy } });
  expect(await extractPdfText("mixed.pdf")).toBe("Header\n\nScanned table\n\nFooter");
  expect(mocks.getProxy.mock.calls[1][0]).toEqual(new Uint8Array(Buffer.from("pdf")));
  expect(mocks.ocrDestroy).toHaveBeenCalledTimes(1);
});

it("preserves a blank final amount in a discount invoice using PDF cell positions", async () => {
  const items = positionedCells.map(([str, x, y, width, hasEOL]) => ({
    str: String(str),
    transform: [1, 0, 0, 1, Number(x), Number(y)],
    width: Number(width),
    hasEOL: Boolean(hasEOL),
  }));
  const getPage = vi.fn(async () => ({ getTextContent: async () => ({ items }) }));
  mocks.getProxy.mockReset();
  mocks.getProxy.mockResolvedValue({ getPage, loadingTask: { destroy: mocks.destroy } });
  mocks.extract.mockResolvedValue({ text: ["Номер замовлення Знижка"] });
  const text = (await extractPdfText("discount.pdf")).replace(/\s+/gu, " ");
  expect(text).toContain("3 000,00 3 000,00 0,00 3 6003");
  expect(text).toContain("1 000,00 1 000,00 4 6004");
  expect(getPage).toHaveBeenCalledWith(1);
  expect(mocks.destroy).toHaveBeenCalledOnce();
});

it("re-OCRs an invisible scanner text layer instead of treating it as a digital PDF", async () => {
  const { OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  mocks.extract.mockResolvedValue({ text: ["damaged scanner text"] });
  mocks.getProxy.mockReset();
  mocks.getProxy
    .mockResolvedValueOnce({
      loadingTask: { destroy: mocks.destroy },
      getPage: async () => ({
        getTextContent: async () => ({ items: [] }),
        getOperatorList: async () => ({ fnArray: [OPS.setTextRenderingMode], argsArray: [[3]] }),
      }),
    })
    .mockResolvedValue({ loadingTask: { destroy: mocks.ocrDestroy } });
  expect(await extractPdfText("scan-with-text.pdf")).toBe("Scanned table");
  expect(mocks.createWorker).toHaveBeenCalledTimes(1);
  expect(mocks.setParameters).toHaveBeenCalledWith(
    expect.objectContaining({ tessedit_pageseg_mode: 6 }),
  );
});

it("retries original and processed pixels at the same 300 DPI when invoice totals cannot be parsed", async () => {
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize
    .mockResolvedValueOnce({ data: { text: "Счет № 9001 unreadable totals" } })
    .mockResolvedValueOnce({
      data: {
        text: `Счет на оплату № 9001 от 1 мая 2031 г.
Поставщик (Исполнитель): ООО "Демо-печать", ИНН 1111111117
Покупатель (Заказчик): ООО "Демо-пресса", ИНН 2222222223
Основание: Договор
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
1 Газета "Демо" №1 1 шт 100,00 100,00
Итого: 100,00 Сумма НДС 22%: 22,00 Всего к оплате: 122,00`,
      },
    });
  expect(await extractPdfText("retry-scan.pdf")).toContain("Всего к оплате: 122,00");
  expect(mocks.render).toHaveBeenCalledTimes(1);
  expect(mocks.render).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    expect.objectContaining({ scale: 300 / 72 }),
  );
  expect(mocks.recognize).toHaveBeenCalledTimes(2);
  expect(mocks.createWorker).toHaveBeenCalledTimes(1);
});

it("does not repeat OCR on a waybill just because it mentions an invoice", async () => {
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize.mockResolvedValue({
    data: { text: "Товарно-транспортная накладная\nСчет № 9001 от 1 мая 2031 г.\nТаблица" },
  });
  expect(await extractPdfText("waybill.pdf")).toContain("Товарно-транспортная накладная");
  expect(mocks.recognize).toHaveBeenCalledTimes(1);
  expect(mocks.render).toHaveBeenCalledTimes(1);
});

it("retries an empty first OCR pass instead of stopping before a readable resolution", async () => {
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize
    .mockResolvedValueOnce({ data: { text: "" } })
    .mockResolvedValueOnce({ data: { text: "Readable attachment" } });
  expect(await extractPdfText("faint.pdf")).toBe("Readable attachment");
  expect(mocks.recognize).toHaveBeenCalledTimes(2);
});

it("prefers a recoverable fresh OCR header over an equally unparseable old scanner layer", async () => {
  const { OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const old = "Предварительный счет NQc:16:,:0 Дата 1 9.04.20261";
  mocks.extract.mockResolvedValue({ text: [old] });
  mocks.getProxy.mockReset();
  mocks.getProxy
    .mockResolvedValueOnce({
      loadingTask: { destroy: mocks.destroy },
      getPage: async () => ({
        getTextContent: async () => ({ items: [{ str: old, transform: [1, 0, 0, 10, 0, 100] }] }),
        getOperatorList: async () => ({ fnArray: [OPS.setTextRenderingMode], argsArray: [[3]] }),
      }),
    })
    .mockResolvedValue({ loadingTask: { destroy: mocks.ocrDestroy } });
  mocks.recognize.mockResolvedValue({
    data: { text: "Предварительный счет №160 Дата 19.04.2031\nUnreadable table" },
  });
  expect(await extractPdfText("old-ocr.pdf")).toContain("№160 Дата 19.04.2031");
  expect(mocks.recognize).toHaveBeenCalledTimes(2);
});

it("does not stop retries solely because amounts balance when parser still requires review", async () => {
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize.mockResolvedValue({
    data: {
      text: `ИНН 1111111117 КПП 111111111
Предварительный счет №193 Дата 23.10.2031
Плательщик ООО "Демо-пресса"
№ Наименование заказа Тираж Сумма НДС ВСЕГО
260341 Демо №23 100X1 100 1000,00 220,00 1220,00
Всего к оплате: 1000,00 220,00 1220,00`,
    },
  });
  await extractPdfText("missing-supplier.pdf");
  expect(mocks.recognize).toHaveBeenCalledTimes(2);
});

it("keeps identity disagreement in server-side details while preserving the string compatibility API", async () => {
  const { extractPdfPageDetails } = await import("./extract-pdf-text");
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize
    .mockResolvedValueOnce({ data: { text: "Счет № 9001 от 1 мая 2031 г. unreadable totals" } })
    .mockResolvedValue({
      data: {
        text: `Счет № 9002 от 1 мая 2031 г.
Поставщик (Исполнитель): ООО "Демо-печать", ИНН 1111111117
Покупатель (Заказчик): ООО "Демо-пресса", ИНН 2222222223
Основание: Договор
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
1 Газета "Демо" №1 1 шт 100,00 100,00
Итого: 100,00 Без НДС Всего к оплате: 100,00`,
      },
    });
  const pages = await extractPdfPageDetails(new Uint8Array([1]));
  expect(pages[0].text).toContain("9002");
  expect(pages[0].qualityWarnings).toEqual(["identityDisagreement"]);
});

it("bounds sideways-page recovery and warns when all orientations remain unclassified", async () => {
  const { extractPdfPageDetails } = await import("./extract-pdf-text");
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize.mockResolvedValue({ data: { text: "З $ 8 Н В ".repeat(30) } });
  const pages = await extractPdfPageDetails(new Uint8Array([1]));
  expect(mocks.recognize).toHaveBeenCalledTimes(3);
  expect(pages[0].qualityWarnings).toEqual(["uncertainAttachment"]);
});

it("recognizes a rotated waybill without converting its number into another invoice", async () => {
  const { extractPdfPageDetails } = await import("./extract-pdf-text");
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize
    .mockResolvedValueOnce({ data: { text: "З $ 8 Н В ".repeat(30) } })
    .mockResolvedValue({
      data: { text: "Товарная накладная\nСчет № 9001 от 1 мая 2031 г.\nИтого: 100,00" },
    });
  const pages = await extractPdfPageDetails(new Uint8Array([1]));
  expect(mocks.recognize).toHaveBeenCalledTimes(2);
  expect(pages[0].text).toContain("Товарная накладная");
  expect(pages[0].qualityWarnings).toBeUndefined();
});

it("retries unresolved low-DPI native pixels once at readable text height without changing source metadata", async () => {
  const { extractPdfPageDetails } = await import("./extract-pdf-text");
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.source.mockResolvedValue({
    image: new Uint8Array([1]),
    width: 1240,
    height: 1728,
    dpi: 150,
    native: true,
  });
  mocks.recognize
    .mockResolvedValueOnce({ data: { text: "Счет №9001 от 1 мая 2031 г. unreadable footer" } })
    .mockResolvedValueOnce({ data: { text: "Счет №9001 от 1 мая 2031 г. unreadable footer" } })
    .mockResolvedValue({
      data: {
        text: `Счет №9001 от 1 мая 2031 г.
Поставщик (Исполнитель): ООО "Демо-печать", ИНН 1111111117
Покупатель (Заказчик): ООО "Демо-пресса", ИНН 2222222223
Основание: Договор
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
1 Газета "Демо" №1 1 шт 100,00 100,00
Итого: 100,00 Без НДС Всего к оплате: 100,00`,
      },
    });
  const [page] = await extractPdfPageDetails(new Uint8Array([1]));
  expect(mocks.recognize).toHaveBeenCalledTimes(3);
  expect(mocks.setParameters).toHaveBeenCalledWith(
    expect.objectContaining({ user_defined_dpi: "210" }),
  );
  expect(page.rendering).toEqual({ width: 1240, height: 1728, dpi: 150, source: "native" });
});

it.each(["№", "Ме"])(
  "selects upright VAT party roles and printed totals over a sideways score tie (%s)",
  async (numberLabel) => {
    const upright = `Счет-фактура № 73 от 2 мая 2031 г.
ИНН/КПП продавца: 1111111117/111111111
ИНН/КПП покупателя: 2222222223/222222222
Всего к оплате (9) | 20,00 X | 0,00 | 20,00 |`;
    const source = upright.replace("№ 73", `${numberLabel} 73`);
    mocks.extract.mockResolvedValue({ text: [""] });
    mocks.recognize
      .mockResolvedValueOnce({ data: { text: "Sideways unreadable pixels ".repeat(10) } })
      .mockResolvedValueOnce({ data: { text: "Still upside down ".repeat(10) } })
      .mockResolvedValueOnce({
        data: {
          text: source
            .replace(/Всего[^\n]*/u, "Unreadable footer")
            .replace(/ИНН\/КПП покупателя:[^\n]*/u, "Unreadable buyer"),
        },
      })
      .mockResolvedValueOnce({ data: { text: upright } });
    expect(await extractPdfText("landscape-vat.pdf")).toBe(upright);
    expect(mocks.recognize).toHaveBeenCalledTimes(4);
    expect(mocks.setParameters).toHaveBeenLastCalledWith({ tessedit_pageseg_mode: 6 });
    expect(mocks.terminate).toHaveBeenCalledTimes(1);
  },
);

it("retains nine financial rows when an OCR item count incorrectly says one", async () => {
  const header = `Счет № 73 от 1 мая 2031 г.
Поставщик (Исполнитель): ООО "Печать", ИНН 1111111117
Покупатель (Заказчик): ООО "Пресса", ИНН 2222222223
Основание: Договор
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма`;
  const footer = "Итого: 9,00 Без НДС Всего к оплате: 9,00\nВсего наименований 1";
  const rows = Array.from(
    { length: 9 },
    (_, index) => `${index + 1} Газета Тест №${index + 1} 1 шт 1,00 1,00`,
  ).join("\n");
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize
    .mockResolvedValueOnce({ data: { text: `${header}\n${footer}` } })
    .mockResolvedValueOnce({ data: { text: `${header}\n${rows}\n${footer}` } });
  const text = await extractPdfText("wrong-item-count.pdf");
  expect(text).toContain("9 Газета Тест №9 1 шт 1,00 1,00");
});

it("retains a party identity disagreement between independently readable rotated VAT candidates", async () => {
  const first = `Счет-фактура № 73 от 2 мая 2031 г.
ИНН/КПП продавца: 1111111117/111111111
ИНН/КПП покупателя: 2222222223/222222222
Всего к оплате (9) | 20,00 X | 0,00 | 20,00 |`;
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize
    .mockResolvedValueOnce({ data: { text: "Sideways unreadable pixels ".repeat(10) } })
    .mockResolvedValueOnce({ data: { text: "Upside down ".repeat(20) } })
    .mockResolvedValueOnce({ data: { text: first } })
    .mockResolvedValueOnce({ data: { text: first.replace("2222222223", "3333333330") } });
  const details = await extractPdfPageDetails(new Uint8Array([1, 2]));
  expect(details[0].text).toBe(first);
  expect(details[0].qualityWarnings).toContain("identityDisagreement");
});

it.each([
  { confirmed: true, otherSource: false },
  { confirmed: false, otherSource: false },
  { confirmed: true, otherSource: true },
])(
  "checks mixed-script row labels even when financial parsing is complete (%j)",
  async ({ confirmed, otherSource }) => {
    const labels = await import("./ocr-row-labels");
    const problem = {
      field: "description" as const,
      wordIndex: 0,
      originalText: "160n",
      requiresConfirmation: true,
      rectangle: { left: 0, top: 0, width: 1, height: 1 },
    };
    const plan = vi.spyOn(labels, "planOcrRowLabelRetries").mockReturnValue([problem]);
    const retry = vi.spyOn(labels, "retryOcrRowLabels").mockImplementation(async (input) => {
      await input.getDescriptionWorker?.();
      return {
        words: input.words,
        reviewRequired: !confirmed,
        evidence: [
          {
            ...problem,
            language: "rus",
            attempts: [],
            ...(confirmed ? { selectedText: "160п" } : {}),
          },
        ],
      };
    });
    const text = `Счет № 73 от 1 мая 2031 г.
Поставщик (Исполнитель): ООО "Печать", ИНН 1111111117
Покупатель (Заказчик): ООО "Пресса", ИНН 2222222223
Основание: Договор
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
1 Газета Тест 160n 1 шт 10,00 10,00
Итого: 10,00 Без НДС Всего к оплате: 10,00`;
    mocks.extract.mockResolvedValue({ text: [""] });
    if (otherSource) {
      mocks.recognize
        .mockResolvedValueOnce({ data: { text: "Sideways source ".repeat(20) } })
        .mockResolvedValueOnce({ data: { text: "Upside down ".repeat(20) } })
        .mockResolvedValueOnce({ data: { text } });
    } else mocks.recognize.mockResolvedValue({ data: { text } });
    try {
      const pages = await extractPdfPageDetails(new Uint8Array([1, 2]));
      expect(mocks.recognize).toHaveBeenCalledTimes(otherSource ? 3 : 1);
      expect(retry).toHaveBeenCalledTimes(1);
      expect(mocks.createWorker).toHaveBeenCalledWith(["rus"], 1, expect.any(Object));
      expect(mocks.terminate).toHaveBeenCalledTimes(2);
      expect(pages[0].text).toContain(confirmed && !otherSource ? "160п" : "160n");
      expect(pages[0].qualityWarnings?.includes("unresolvedRowLabel") ?? false).toBe(
        !confirmed || otherSource,
      );
    } finally {
      plan.mockRestore();
      retry.mockRestore();
    }
  },
);

it.each([
  { dpi: 200, width: 1654, height: 2338, retry: true },
  { dpi: 300, width: 2480, height: 3507, retry: false },
  { dpi: 100, width: 4000, height: 4000, retry: false },
])(
  "bounds rotated VAT normalization while preserving native source metadata (%j)",
  async ({ dpi, width, height, retry }) => {
    const text = `Счет-фактура № 73 от 2 мая 2031 г.
ИНН/КПП продавца: 1111111117/111111111
ИНН/КПП покупателя: 2222222223/222222222
Всего к оплате (9) | 20,00 XxX | 0,00 | 20,00 |`;
    const weak = text.replace("покупателя", "повупатеня");
    mocks.source.mockResolvedValue({
      image: Buffer.from("native pixels"),
      width,
      height,
      dpi,
      native: true,
    });
    mocks.extract.mockResolvedValue({ text: [""] });
    mocks.recognize
      .mockResolvedValueOnce({ data: { text: "Sideways ".repeat(30) } })
      .mockResolvedValueOnce({ data: { text: "Upside down ".repeat(20) } })
      .mockResolvedValueOnce({ data: { text: weak } })
      .mockResolvedValueOnce({ data: { text: weak } })
      .mockResolvedValueOnce({ data: { text: retry ? text : weak } })
      .mockResolvedValue({ data: { text: weak } });
    const pages = await extractPdfPageDetails(new Uint8Array([1, 2]));
    expect(pages[0].text).toBe(retry ? text : weak);
    expect(pages[0].rendering).toEqual({ width, height, dpi, source: "native" });
    expect(mocks.recognize).toHaveBeenCalledTimes(5);
  },
);

it.each([true, false])(
  "composes a fresh VAT footer with source headers only when strict evidence agrees (valid=%s)",
  async (valid) => {
    const lines = [
      "Счет-фактура № 73 от 2 мая 2031 г.",
      "ИНН/КПП продавца: 1111111117/111111111",
      "ИНН/КПП покупателя: 2222222223/222222222",
    ];
    const weak = `${lines.join("\n")}\nUnreadable footer`;
    const tsv = [
      "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
      ...lines.map(
        (line, index) => `5\t1\t1\t1\t${index + 1}\t1\t0\t${10 + index * 20}\t100\t10\t95\t${line}`,
      ),
    ].join("\n");
    mocks.source.mockResolvedValue({
      image: Buffer.from("pixels"),
      width: 1654,
      height: 2338,
      dpi: 200,
      native: true,
    });
    mocks.extract.mockResolvedValue({ text: [""] });
    mocks.recognize
      .mockResolvedValueOnce({ data: { text: "Sideways ".repeat(30) } })
      .mockResolvedValueOnce({ data: { text: "Upside down ".repeat(20) } })
      .mockResolvedValue({ data: { text: weak, tsv } });
    const footer = `Всего к оплате ${valid ? "20" : "19"},00 Х 0,00 20,00`;
    mocks.vatFooter.mockResolvedValue({
      text: footer,
      rectangle: { left: 0, top: 100, width: 200, height: 20 },
    });
    const pages = await extractPdfPageDetails(new Uint8Array([1, 2]));
    expect(mocks.vatFooter).toHaveBeenCalledTimes(1);
    expect(pages[0].text.includes(footer)).toBe(valid);
    expect(pages[0].text).toContain(lines[0]);
    expect(pages[0].rendering?.dpi).toBe(200);
  },
);

it("keeps the primary OCR result and parent review when the optional regional worker cannot start", async () => {
  const weak = `Счет-фактура № 73 от 2 мая 2031 г.
ИНН/КПП продавца: 1111111117/111111111
ИНН/КПП покупателя: 2222222223/222222222
Unreadable footer`;
  mocks.source.mockResolvedValue({
    image: Buffer.from("pixels"),
    width: 1654,
    height: 2338,
    dpi: 200,
    native: true,
  });
  mocks.extract.mockResolvedValue({ text: [""] });
  mocks.recognize
    .mockResolvedValueOnce({ data: { text: "Sideways ".repeat(30) } })
    .mockResolvedValueOnce({ data: { text: "Upside down ".repeat(20) } })
    .mockResolvedValue({ data: { text: weak } });
  mocks.createWorker
    .mockResolvedValueOnce({
      recognize: mocks.recognize,
      setParameters: mocks.setParameters,
      terminate: mocks.terminate,
    })
    .mockRejectedValueOnce(new Error("Regional language unavailable"));
  const pages = await extractPdfPageDetails(new Uint8Array([1, 2]));
  expect(pages[0].text).toBe(weak);
  expect(mocks.vatFooter).not.toHaveBeenCalled();
  expect(mocks.createWorker).toHaveBeenNthCalledWith(2, ["rus", "eng"], 1, expect.any(Object));
  expect(mocks.terminate).toHaveBeenCalledTimes(1);
  const { groupInvoicePages } = await import("./split-invoices");
  const payment = `Счет № 90 от 1 мая 2031 г.
Поставщик (Исполнитель): ООО "Печать", ИНН 1111111117
Покупатель (Заказчик): ООО "Пресса", ИНН 2222222223
Основание: Договор
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
1 Газета Тест 1 шт 10,00 10,00
Итого: 10,00 Без НДС Всего к оплате: 10,00`;
  const groups = groupInvoicePages([payment, pages[0].text], [{ text: payment }, pages[0]]);
  expect(groups.map((group) => group.reviewRequired)).toEqual([true, true]);
});
