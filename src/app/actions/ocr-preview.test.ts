import { beforeEach, describe, expect, it, vi } from "vitest";

import { ocrPreviewMaxBytes } from "@/lib/documents/ocr-preview";

const mocks = vi.hoisted(() => ({
  ocrEnabled: true,
  auth: vi.fn(),
  recognize: vi.fn(),
  AdapterError: class extends Error {
    constructor(public readonly code: string) {
      super(code);
    }
  },
}));

vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/pdf/ocr-config", () => ({
  get invoiceOcrEnabled() {
    return mocks.ocrEnabled;
  },
}));
vi.mock("@/lib/pdf/rust-ocr", () => ({
  recognizeRustOcr: mocks.recognize,
  RustOcrError: mocks.AdapterError,
}));
vi.mock("@/lib/prisma", () => {
  throw new Error("OCR preview must not access persistence");
});
vi.mock("@/lib/files/save-upload", () => {
  throw new Error("OCR preview must not save uploads to the registry");
});

import { previewRustOcr } from "./ocr-preview";

const sampleFile = () => new File(["%PDF-1.7"], "preview.pdf", { type: "application/pdf" });

const upload = (...values: (File | string)[]) => {
  const form = new FormData();
  for (const value of values) form.append("file", value);
  return form;
};

const invoice = (number: string) => `Счет на оплату № ${number} от 12 мая 2031 г.
Поставщик: ООО "Демо-печать", ИНН 1111111117
Покупатель: ООО "Демо-пресса", ИНН 2222222223
Основание: Договор № 99
№ Товары (работы, услуги) Кол-во Ед. Цена Сумма
1 Журнал «Демо» №12 2 шт 12,00 24,00
Итого: 24,00
В том числе НДС 22%: 4,33
Всего к оплате: 24,00
Всего наименований 1, на сумму 24,00 руб.`;

describe("previewRustOcr", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.ocrEnabled = true;
    mocks.auth.mockResolvedValue({ user: { id: 1, role: "VIEWER" } });
  });

  it("does not invoke the OCR adapter when previews are disabled", async () => {
    mocks.ocrEnabled = false;
    await expect(previewRustOcr(upload(sampleFile()))).resolves.toEqual({
      errorKey: "ocrUnavailable",
    });
    expect(mocks.recognize).not.toHaveBeenCalled();
  });

  it("requires a session before reading the multipart file or running OCR", async () => {
    mocks.auth.mockResolvedValue(null);
    const form = upload(sampleFile());
    const getAll = vi.spyOn(form, "getAll");

    await expect(previewRustOcr(form)).resolves.toEqual({ errorKey: "missingSession" });
    expect(getAll).not.toHaveBeenCalled();
    expect(mocks.recognize).not.toHaveBeenCalled();
  });

  it.each([
    { name: "missing", value: undefined },
    { name: "non-file", value: "not a file" },
    { name: "empty", value: new File([], "empty.pdf") },
  ])("rejects a $name field without running OCR", async ({ value }) => {
    await expect(previewRustOcr(value === undefined ? upload() : upload(value))).resolves.toEqual({
      errorKey: "missingFile",
    });
    expect(mocks.recognize).not.toHaveBeenCalled();
  });

  it("rejects multiple file fields or an oversized file without running OCR", async () => {
    const oversized = new File([new Uint8Array(ocrPreviewMaxBytes + 1)], "large.pdf");

    await expect(previewRustOcr(upload(sampleFile(), sampleFile()))).resolves.toEqual({
      errorKey: "invalidInput",
    });
    await expect(previewRustOcr(upload(oversized))).resolves.toEqual({ errorKey: "fileTooLarge" });
    expect(mocks.recognize).not.toHaveBeenCalled();
  });

  it("keeps raw page text and warnings when the invoice parser cannot read the document", async () => {
    mocks.recognize.mockResolvedValue([
      {
        pageNumber: 1,
        text: "Изображение без счёта",
        rawText: "Изображение\nбез счёта",
        warnings: ["low_confidence_text"],
      },
    ]);

    await expect(previewRustOcr(upload(sampleFile()))).resolves.toEqual({
      errorKey: null,
      pages: [{ pageNumber: 1, text: "Изображение\nбез счёта", warnings: ["low_confidence_text"] }],
      documents: [{ pages: [1], parsed: null }],
    });
  });

  it("previews separate invoices with serializable parties, rows and original page text", async () => {
    mocks.recognize.mockResolvedValue([
      { pageNumber: 1, text: invoice("ТЕСТ-1"), rawText: "OCR\npage 1", warnings: [] },
      { pageNumber: 2, text: invoice("ТЕСТ-2"), rawText: "OCR\npage 2", warnings: [] },
    ]);
    const file = sampleFile();

    const result = await previewRustOcr(upload(file));

    expect(mocks.recognize).toHaveBeenCalledExactlyOnceWith(file);
    expect(result).toMatchObject({
      errorKey: null,
      pages: [
        { pageNumber: 1, text: "OCR\npage 1", warnings: [] },
        { pageNumber: 2, text: "OCR\npage 2", warnings: [] },
      ],
      documents: [
        {
          pages: [1],
          parsed: {
            documentNumber: "ТЕСТ-1",
            documentDate: "12.05.2031",
            supplier: { name: 'ООО "Демо-печать"', taxId: "1111111117", kpp: null },
            recipient: { name: 'ООО "Демо-пресса"', taxId: "2222222223", kpp: null },
            totalAmount: "24.00",
            lineItems: [{ lineNo: 1, quantity: "2", unitPrice: "12.00", lineTotalAmount: "24.00" }],
            reviewRequired: false,
          },
        },
        { pages: [2], parsed: { documentNumber: "ТЕСТ-2" } },
      ],
    });
    expect(result.documents?.[0]?.parsed).not.toHaveProperty("rawText");
    expect(JSON.parse(JSON.stringify(result))).toStrictEqual(result);
  });

  it("returns observed incomplete rows under review without replacing missing values", async () => {
    const text = invoice("ТЕСТ-3")
      .replace("Итого: 24,00", "Итого: неразборчиво")
      .replace("В том числе НДС 22%: 4,33", "Вт. 1. НДС: 22% неразборчиво");
    mocks.recognize.mockResolvedValue([{ pageNumber: 1, text, rawText: text, warnings: [] }]);

    await expect(previewRustOcr(upload(sampleFile()))).resolves.toMatchObject({
      errorKey: null,
      documents: [
        {
          pages: [1],
          parsed: {
            totalAmount: "24.00",
            baseAmount: null,
            vatAmount: null,
            lineItems: [],
            incompleteLineItems: [
              {
                lineNo: 1,
                quantity: "2",
                unitPrice: "12.00",
                lineBaseAmount: null,
                lineVatAmount: null,
                lineTotalAmount: null,
              },
            ],
            reviewRequired: true,
          },
        },
      ],
    });
  });

  it("shows all raw pages but extracts the payment invoice only from a mixed packet", async () => {
    mocks.recognize.mockResolvedValue(
      [
        invoice("ТЕСТ-4"),
        "Универсальный Счет-фактура № 31 от 12 мая 2031 г.\nпередаточный документ",
        "Наименование экономического субъекта - составителя документа\n[14] М.П.",
      ].map((text, index) => ({ pageNumber: index + 1, text, rawText: text, warnings: [] })),
    );
    const result = await previewRustOcr(upload(sampleFile()));
    expect(result).toMatchObject({
      errorKey: null,
      documents: [{ pages: [1], parsed: { documentNumber: "ТЕСТ-4", totalAmount: "24.00" } }],
    });
    expect(result.pages?.map(({ pageNumber }) => pageNumber)).toEqual([1, 2, 3]);
  });

  it.each(["unsupportedFile", "ocrUnavailable", "ocrFailed"])(
    "returns the stable %s adapter error without implementation details",
    async (errorKey) => {
      mocks.recognize.mockRejectedValue(new mocks.AdapterError(errorKey));

      await expect(previewRustOcr(upload(sampleFile()))).resolves.toEqual({ errorKey });
    },
  );

  it("hides details of unexpected adapter failures", async () => {
    mocks.recognize.mockRejectedValue(new Error("private command error"));

    await expect(previewRustOcr(upload(sampleFile()))).resolves.toEqual({ errorKey: "ocrFailed" });
  });
});
