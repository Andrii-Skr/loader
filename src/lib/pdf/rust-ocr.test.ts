import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { ocrPreviewMaxBytes } from "@/lib/documents/ocr-preview";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectAndParseDocument } from "./registry";
import { recognizeRustOcr } from "./rust-ocr";

vi.mock("server-only", () => ({}));

const page = {
  pageNumber: 1,
  width: 100,
  height: 100,
  text: "Сумма\n20,00",
  warnings: ["low_confidence_text"],
  lines: [
    {
      text: "Сумма",
      confidence: 0.9,
      quad: [
        [5, 10],
        [35, 10],
        [35, 20],
        [5, 20],
      ],
    },
    {
      text: "20,00",
      confidence: 0.4,
      quad: [
        [45, 11],
        [78, 11],
        [78, 21],
        [45, 21],
      ],
    },
  ],
};
const document = {
  schemaVersion: 1,
  models: { detector: "det", recognizer: "rec", orientation: "ori" },
  pages: [page],
};
const pdf = () => new File(["%PDF-1.7\n"], "untrusted filename.png", { type: "image/png" });

describe.skipIf(process.platform === "win32")("local Rust OCR runner", () => {
  let fixture: string;
  let binary: string;
  let invocation: string;

  beforeEach(async () => {
    fixture = await mkdtemp(join(tmpdir(), "loader-rust-ocr-test-"));
    binary = join(fixture, "fake ocr");
    invocation = join(fixture, "invocation.json");
    vi.stubEnv("LOADER_OCR_BINARY", binary);
    vi.stubEnv("LOADER_OCR_MODELS_DIR", join(fixture, "models"));
    vi.stubEnv("LOADER_OCR_ORT_LIBRARY", join(fixture, "runtime"));
    vi.stubEnv("LOADER_OCR_POPPLER_DIR", undefined);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(fixture, { force: true, recursive: true });
  });

  const fakeCli = (code: string) =>
    writeFile(
      binary,
      `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
writeFileSync(${JSON.stringify(invocation)}, JSON.stringify({ args, path: process.env.PATH, source: readFileSync(args[1], "utf8") }));
${code}
`,
      { mode: 0o700 },
    );

  const report = (value: unknown) =>
    fakeCli(`process.stdout.write(${JSON.stringify(JSON.stringify(value))});`);

  async function expectCleanInvocation() {
    const { args, source } = JSON.parse(await readFile(invocation, "utf8"));
    expect(basename(args[1])).toBe("input");
    expect(args).toEqual([
      "recognize",
      args[1],
      "--models-dir",
      join(fixture, "models"),
      "--ort-library",
      join(fixture, "runtime"),
      "--format",
      "json",
    ]);
    expect(source).toBe("%PDF-1.7\n");
    await expect(stat(dirname(args[1]))).rejects.toMatchObject({ code: "ENOENT" });
  }

  it("uses magic bytes, preserves physical blank pages and provides both page text orders", async () => {
    await report({
      ...document,
      pages: [page, { ...page, pageNumber: 2, lines: [], text: "", warnings: [] }],
    });
    await expect(recognizeRustOcr(pdf())).resolves.toEqual([
      {
        pageNumber: 1,
        rawText: "Сумма\n20,00",
        text: "Сумма 20,00",
        warnings: ["low_confidence_text"],
      },
      { pageNumber: 2, rawText: "", text: "", warnings: [] },
    ]);
    await expectCleanInvocation();
  });

  it.each([
    { quantity: "100", recovered: true },
    { quantity: "101", recovered: false },
  ])(
    "aligns the table cells only when their values reconcile ($quantity)",
    async ({ quantity, recovered }) => {
      const region = (text: string, x: number, y: number, width: number, height = 20) => ({
        text,
        confidence: 0.95,
        quad: [
          [x, y],
          [x + width, y],
          [x + width, y + height],
          [x, y + height],
        ],
      });
      const lines = [
        region('ООО "Демо-печать"', 10, 10, 250),
        region("Адрес: Демо", 10, 40, 250),
        region("ИНН 1111111117", 10, 70, 250),
        region("Счет № 9150 от 7 апреля 2031 г.", 10, 100, 450),
        region('Плательщик: ООО "Демо-пресса"', 10, 130, 450),
        region('Грузополучатель: ООО "Демо-пресса"', 10, 160, 450),
        region("№ Наименование товара Единица Количество Цена Сумма", 10, 190, 550),
        region("1", 10, 227, 7, 6),
        region("Печать журнала №12", 40, 220, 230),
        region("шт", 300, 220, 30),
        region(quantity, 350, 220, 40),
        region("12-20", 420, 220, 65),
        region("1220-00", 510, 220, 75),
        region("Итого: 1220-00", 400, 250, 185),
        region("Итого НДС: 220-00", 400, 280, 185),
        region("Всего к оплате: 1220-00", 350, 310, 235),
        region("Всего наименований 1", 10, 340, 260),
      ];
      const raw = lines.map((line) => line.text).join("\n");
      await report({
        ...document,
        pages: [{ ...page, width: 650, height: 400, text: raw, lines }],
      });
      const [recognized] = await recognizeRustOcr(pdf());
      expect(recognized.rawText).toBe(raw);
      const { parsed } = detectAndParseDocument(recognized.text);
      if (recovered) {
        expect(parsed.lineItems).toMatchObject([
          {
            lineNo: 1,
            description: "Печать журнала №12",
            quantity,
            unitPrice: "12.20",
            lineTotalAmount: "1220.00",
          },
        ]);
      } else {
        expect(parsed.lineItems).toEqual([]);
        expect(recognized.text).toContain(`Печать журнала №12 шт ${quantity} 12-20 1220-00\n1`);
      }
    },
  );

  it("rejects spoofed content, oversize uploads and partial configuration before starting the CLI", async () => {
    await expect(
      recognizeRustOcr(new File(["bad"], "invoice.pdf", { type: "application/pdf" })),
    ).rejects.toMatchObject({ code: "unsupportedFile" });
    await expect(
      recognizeRustOcr(new File([new Uint8Array(ocrPreviewMaxBytes + 1)], "big.pdf")),
    ).rejects.toMatchObject({ code: "unsupportedFile" });
    vi.stubEnv("LOADER_OCR_ORT_LIBRARY", undefined);
    await expect(recognizeRustOcr(pdf())).rejects.toMatchObject({ code: "ocrUnavailable" });
    await expect(stat(invocation)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("sanitizes unavailable CLI errors and cleans up the input", async () => {
    await fakeCli("process.stderr.write(args[1]); process.exit(2);");
    await expect(recognizeRustOcr(pdf())).rejects.toMatchObject({
      code: "ocrUnavailable",
      message: "ocrUnavailable",
    });
    await expectCleanInvocation();
  });

  it("adds an absolute Poppler directory to the child PATH only", async () => {
    const original = process.env.PATH;
    const popplerDir = join(fixture, "poppler binaries");
    vi.stubEnv("LOADER_OCR_POPPLER_DIR", popplerDir);
    await report(document);
    await recognizeRustOcr(pdf());
    const invocationData = JSON.parse(await readFile(invocation, "utf8"));
    expect(invocationData.path).toBe([popplerDir, original].filter(Boolean).join(delimiter));
    expect(process.env.PATH).toBe(original);
    vi.stubEnv("LOADER_OCR_POPPLER_DIR", "relative");
    await expect(recognizeRustOcr(pdf())).rejects.toMatchObject({ code: "ocrUnavailable" });
  });

  it.each([
    { ...document, schemaVersion: 2 },
    { ...document, pages: [{ ...page, pageNumber: 2 }] },
    { ...document, pages: [{ ...page, width: 70 }] },
    { ...document, pages: [{ ...page, text: "inconsistent" }] },
  ])("rejects invalid JSON metadata without exposing document text", async (value) => {
    await report(value);
    await expect(recognizeRustOcr(pdf())).rejects.toMatchObject({
      code: "ocrFailed",
      message: "ocrFailed",
    });
    await expectCleanInvocation();
  });

  it("caps CLI output and cleans up the uploaded file", async () => {
    await fakeCli("process.stdout.write(Buffer.alloc(16 * 1024 * 1024 + 1));");
    await expect(recognizeRustOcr(pdf())).rejects.toMatchObject({ code: "ocrFailed" });
    await expectCleanInvocation();
  });
});
