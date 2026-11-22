import { beforeEach, expect, it, vi } from "vitest";
import {
  parseSupportingVatFooter,
  parseSupportingVatMarker,
  parseSupportingVatMoney,
  planSupportingVatFooterCells,
  recoverSupportingVatFooter,
  supportingVatFrameSlope,
  supportingVatMarkerInterior,
} from "./ocr-vat-footer";
import type { OcrWord } from "./scan-layout";

const canvas = vi.hoisted(() => ({ drawImage: vi.fn() }));
vi.mock("@napi-rs/canvas", () => ({
  loadImage: vi.fn(async () => ({})),
  createCanvas: vi.fn((width: number, height: number) => ({
    width,
    height,
    getContext: () => ({
      fillStyle: "",
      fillRect: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      drawImage: canvas.drawImage,
      getImageData: () => ({ data: new Uint8ClampedArray(width * height * 4).fill(255) }),
    }),
    toBuffer: () => Buffer.from("physical crop"),
  })),
}));
const word = (text: string, x: number, width = 40): OcrWord => ({
  text,
  x,
  y: 100,
  width,
  height: 20,
  confidence: 96,
  lineKey: "footer",
});
const source = () => [
  word("Всего", 10, 50),
  word("к", 70, 10),
  word("оплате", 90, 70),
  word("(9)", 170, 30),
  word("5", 250, 12),
  word("1", 500, 12),
  word("000,00", 520, 72),
  word("Х", 650, 15),
  word("200,00", 750, 72),
  word("1", 900, 12),
  word("200,00", 920, 72),
];
const worker = (texts: string[]) => ({
  recognize: vi.fn(async () => ({ data: { text: texts.shift() ?? "", confidence: 95 } })),
  setParameters: vi.fn(async () => ({})),
});
const options = (words: OcrWord[], reader: ReturnType<typeof worker>) => ({
  worker: reader as unknown as Parameters<typeof recoverSupportingVatFooter>[0]["worker"],
  original: Buffer.from("source original"),
  processed: Buffer.from("source processed"),
  wordVariants: [words],
  width: 1100,
  height: 300,
});
beforeEach(() => vi.clearAllMocks());

it("accepts three complete monetary tokens and a pure optional VAT-table placeholder", () => {
  expect(parseSupportingVatFooter("1 000,00 Х 200,00 1 200,00")).toEqual([
    "1000.00",
    "200.00",
    "1200.00",
  ]);
  expect(parseSupportingVatFooter("1000.00 X 200.00 1200.00")).toEqual([
    "1000.00",
    "200.00",
    "1200.00",
  ]);
});

it.each([
  "100000 200,00 1200,00",
  "1000,00 200,00 1200,01",
  "(1000,00) 200,00 1200,00",
  "-1000,00 200,00 1200,00",
  "1000,00 +200,00 1200,00",
  "1000,00 2X00,00 1200,00",
  "1000,00 XX 200,00 1200,00",
  "1000,00 200,00 1200,00 5",
])("refuses missing decimal markers, signs, extra values or unsupported syntax: %s", (text) => {
  expect(parseSupportingVatFooter(text)).toBeNull();
});

it.each(["5489800", "(54898,00)", "-54898,00", "54898,00)", "54.898,00"])(
  "does not repair an individual monetary token: %s",
  (text) => {
    expect(parseSupportingVatMoney(text)).toBeNull();
  },
);

it("keeps nearby leading digit groups but excludes a distant stray digit and field marker geometrically", () => {
  const words = source();
  const plan = planSupportingVatFooterCells(words, 1100, 300)[0];
  expect(plan.cells.map((cell) => cell.text)).toEqual(["1 000,00", "200,00", "1 200,00"]);
  expect(plan.cells[0].rectangle.left).toBeGreaterThan(250);
  words[5].text = "5";
  expect(planSupportingVatFooterCells(words, 1100, 300)[0].cells[0].known).toBe("5000.00");
});

it("supports the read label 'Всего коплате' without altering numeric clusters", () => {
  const words = source().filter((entry) => entry.text !== "к");
  const label = words.find((entry) => entry.text === "оплате");
  if (!label) throw new Error("Missing test label");
  label.text = "коплате";
  expect(planSupportingVatFooterCells(words, 1100, 300)).toHaveLength(1);
});

it("requires fresh original/processed agreement for every cell and an exact independent sum", async () => {
  const reader = worker(["1 000,00", "1000.00", "200,00", "200.00", "1200,00", "1 200,00"]);
  const result = await recoverSupportingVatFooter(options(source(), reader));
  expect(result?.text).toBe("Всего к оплате 1000.00 Х 200.00 1200.00");
  expect(reader.recognize).toHaveBeenCalledTimes(6);
  expect(result?.rectangle).toMatchObject({ left: 0, width: 1100 });
});

it("never returns a gross value obtained by subtracting or adding the other two", async () => {
  const reader = worker(
    Array.from({ length: 3 }, () => [
      "1000,00",
      "1000,00",
      "200,00",
      "200,00",
      "120000",
      "120000",
    ]).flat(),
  );
  expect(await recoverSupportingVatFooter(options(source(), reader))).toBeNull();
  expect(reader.recognize).toHaveBeenCalledTimes(18);
});

it("rejects competing valid source-variant reads rather than choosing by confidence", async () => {
  const reader = worker(
    Array.from({ length: 3 }, () => [
      "1000,00",
      "999,00",
      "200,00",
      "200,00",
      "1200,00",
      "1200,00",
    ]).flat(),
  );
  expect(await recoverSupportingVatFooter(options(source(), reader))).toBeNull();
  expect(reader.recognize).toHaveBeenCalledTimes(18);
});

it("rejects fresh values contradicting a strictly readable source amount", async () => {
  const reader = worker(
    Array.from({ length: 3 }, () => [
      "900,00",
      "900,00",
      "200,00",
      "200,00",
      "1100,00",
      "1100,00",
    ]).flat(),
  );
  expect(await recoverSupportingVatFooter(options(source(), reader))).toBeNull();
});

it("preserves a source parenthesis instead of interpreting its OCR loss as a positive amount", async () => {
  const words = source();
  words[5].text = "(1";
  words[6].text = "000,00)";
  const reader = worker(
    Array.from({ length: 3 }, () => [
      "1000,00",
      "1000,00",
      "200,00",
      "200,00",
      "1200,00",
      "1200,00",
    ]).flat(),
  );
  expect(await recoverSupportingVatFooter(options(words, reader))).toBeNull();
});

it("does not accept a table-frame label prefix without physical frame proof", async () => {
  const words = source();
  words[0].text = "|Всего";
  const reader = worker([]);
  expect(await recoverSupportingVatFooter(options(words, reader))).toBeNull();
  expect(reader.recognize).not.toHaveBeenCalled();
});

it("does not start OCR when the supporting footer label is absent", async () => {
  const words = source();
  words[0].text = "Итого";
  const reader = worker([]);
  expect(await recoverSupportingVatFooter(options(words, reader))).toBeNull();
  expect(reader.recognize).not.toHaveBeenCalled();
});

it("estimates deskew only from two long corroborating physical frame strokes", () => {
  const width = 100;
  const height = 40;
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  expect(supportingVatFrameSlope(pixels, width, height)).toBe(0);
  for (let x = 0; x < width; x++)
    for (const offset of [5, 35]) {
      const y = Math.round(offset + 0.04 * (x - width / 2));
      const index = (y * width + x) * 4;
      pixels[index] = pixels[index + 1] = pixels[index + 2] = 0;
    }
  expect(Math.abs(supportingVatFrameSlope(pixels, width, height) - 0.04)).toBeLessThanOrEqual(
    0.008,
  );
});

it("rereads only an ambiguous nonnumeric marker when all three same-pass amounts are strict and consistent", async () => {
  const words = source();
  const marker = words.find((entry) => entry.text === "Х");
  if (!marker) throw new Error("Missing marker");
  marker.text = "К.";
  const reader = worker(["x", "Х"]);
  const result = await recoverSupportingVatFooter(options(words, reader));
  expect(result?.text).toBe("Всего к оплате 1000.00 Х 200.00 1200.00");
  expect(reader.recognize).toHaveBeenCalledTimes(2);
  expect(reader.setParameters).toHaveBeenCalledWith(
    expect.objectContaining({ tessedit_char_whitelist: "" }),
  );
});

it.each(["К", "K", "", "1", "X.", "XX"])(
  "never aliases or forces an unsupported fresh marker into a cross: %s",
  async (text) => {
    const words = source();
    const marker = words.find((entry) => entry.text === "Х");
    if (!marker) throw new Error("Missing marker");
    marker.text = "К.";
    const reader = worker(Array(6).fill(text));
    expect(await recoverSupportingVatFooter(options(words, reader))).toBeNull();
    expect(reader.recognize).toHaveBeenCalledTimes(6);
  },
);

it("does not use a marker-only result when any same-pass amount is unreadable", async () => {
  const words = source();
  words[6].text = "00000";
  const marker = words.find((entry) => entry.text === "Х");
  if (!marker) throw new Error("Missing marker");
  marker.text = "К.";
  const reader = worker(["X", "X"]);
  expect(await recoverSupportingVatFooter(options(words, reader))).toBeNull();
  expect(reader.recognize).not.toHaveBeenCalled();
});

it("rejects multiple possible marker cells or a marker containing a digit", async () => {
  for (const text of ["Q1", "К."]) {
    const words = source();
    const marker = words.find((entry) => entry.text === "Х");
    if (!marker) throw new Error("Missing marker");
    marker.text = text;
    if (text === "К.") words.push(word("Q", 700, 15));
    const reader = worker(["X", "X"]);
    expect(await recoverSupportingVatFooter(options(words, reader))).toBeNull();
    expect(reader.recognize).not.toHaveBeenCalled();
  }
});

it("requires marker agreement from both source variants", async () => {
  const words = source();
  const marker = words.find((entry) => entry.text === "Х");
  if (!marker) throw new Error("Missing marker");
  marker.text = "К.";
  const reader = worker(["X", "К", "X", "К", "X", "К"]);
  expect(await recoverSupportingVatFooter(options(words, reader))).toBeNull();
});

it("trims marker frames only across completely white gaps and does not mutate glyph pixels", () => {
  const width = 40;
  const height = 40;
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  const black = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    pixels[i] = pixels[i + 1] = pixels[i + 2] = 0;
  };
  for (let x = 0; x < width; x++) {
    black(x, 2);
    black(x, 36);
  }
  for (let y = 10; y < 30; y++) {
    black(y, y);
    black(width - y, y);
  }
  const original = pixels.slice();
  const rectangle = supportingVatMarkerInterior(pixels, width, height);
  expect(rectangle.top).toBeGreaterThan(2);
  expect(rectangle.top + rectangle.height).toBeLessThanOrEqual(36);
  expect(pixels).toEqual(original);
  expect(parseSupportingVatMarker("К")).toBe(false);
  expect(parseSupportingVatMarker("X.")).toBe(false);
});
