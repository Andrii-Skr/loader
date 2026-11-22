import { beforeEach, expect, it, vi } from "vitest";
import { findOcrLabelInterior, planOcrRowLabelRetries, retryOcrRowLabels } from "./ocr-row-labels";
import type { OcrWord } from "./scan-layout";

const canvas = vi.hoisted(() => ({ drawImage: vi.fn() }));
vi.mock("@napi-rs/canvas", () => ({
  loadImage: vi.fn(async () => ({})),
  createCanvas: vi.fn((width: number, height: number) => ({
    getContext: () => ({
      fillStyle: "",
      fillRect: vi.fn(),
      drawImage: canvas.drawImage,
      getImageData: () => ({ data: new Uint8ClampedArray(width * height * 4).fill(255) }),
    }),
    toBuffer: () => Buffer.from("physical crop"),
  })),
}));
const word = (text: string, x: number, y: number, overrides: Partial<OcrWord> = {}): OcrWord => ({
  text,
  x,
  y,
  width: 40,
  height: 20,
  confidence: 96,
  ...overrides,
});
const headers = () => [
  word("Товары", 200, 100),
  word("Кол-во", 600, 100),
  word("Ед.", 670, 100),
  word("Цена", 750, 100),
  word("Сумма", 850, 100),
  word("Итого:", 750, 400),
];
const ordinalWords = () => [
  ...headers(),
  word("38", 25, 190, { height: 40, confidence: 40, lineKey: "row1" }),
  word("Печать", 80, 200, { lineKey: "row1" }),
];
const descriptionWords = () => [
  ...headers(),
  word("Печать", 80, 200, { lineKey: "row1" }),
  word("тетради", 130, 200, { lineKey: "row1" }),
  word("48n,", 180, 200, { lineKey: "row1" }),
  word("заказчика", 230, 200, { lineKey: "row1" }),
];
const reads = (texts: string[], confidence = 95) => ({
  recognize: vi.fn(async () => ({ data: { text: texts.shift() ?? "", confidence } })),
  setParameters: vi.fn(async () => ({})),
});
const options = (words: OcrWord[], worker: ReturnType<typeof reads>) => ({
  words,
  worker: worker as unknown as Parameters<typeof retryOcrRowLabels>[0]["worker"],
  original: Buffer.from("original"),
  processed: Buffer.from("processed"),
  width: 1000,
  height: 500,
});
beforeEach(() => vi.clearAllMocks());

it("replaces only a suspect ordinal after agreeing physical reads from both image variants", async () => {
  const words = ordinalWords();
  const original = structuredClone(words);
  const worker = reads(["14", "14", "14", "14"]);
  const result = await retryOcrRowLabels(options(words, worker));
  expect(result.words[6].text).toBe("14"); // Neither the array index nor a guessed sequence.
  expect(result.words.filter((_, index) => index !== 6)).toEqual(
    original.filter((_, index) => index !== 6),
  );
  expect(words).toEqual(original);
  expect(result.reviewRequired).toBe(false);
  expect(result.evidence[0]).toMatchObject({
    originalText: "38",
    selectedText: "14",
    language: "digits",
    rectangle: { left: 22, top: 187, width: 46, height: 46 },
  });
  expect(canvas.drawImage).toHaveBeenCalledWith(
    expect.anything(),
    22,
    187,
    46,
    46,
    32,
    32,
    138,
    138,
  );
});

it.each([
  ["4", "6", "4", "6"],
  ["4", "", "4", ""],
  ["0", "0", "1000", "1000"],
  ["(4)", "(4)", "4.0", "4.0"],
])(
  "keeps an ordinal unresolved when reads conflict, lack source agreement or fail Zod validation",
  async (...texts) => {
    const result = await retryOcrRowLabels(options(ordinalWords(), reads([...texts])));
    expect(result.words[6].text).toBe("38");
    expect(result.evidence[0].selectedText).toBeUndefined();
    expect(result.reviewRequired).toBe(true);
  },
);

it("does not spend the budget or invent a label when fewer than four reads remain", async () => {
  const worker = reads(["4", "4"]);
  const result = await retryOcrRowLabels({
    ...options(ordinalWords(), worker),
    recognitionBudget: 3,
  });
  expect(worker.recognize).not.toHaveBeenCalled();
  expect(result.words[6].text).toBe("38");
  expect(result.reviewRequired).toBe(true);
});

it("lazily reads a Cyrillic description context and changes only the agreeing suspect token", async () => {
  const words = descriptionWords();
  const worker = reads([]);
  const rus = reads([
    "Печать тетради 48п, заказчика",
    "Печать тетради 48п, заказчика",
    "Печать тетради 48п, заказчика",
    "Печать тетради 48п, заказчика",
  ]);
  const getDescriptionWorker = vi.fn(
    async () => rus as unknown as Parameters<typeof retryOcrRowLabels>[0]["worker"],
  );
  const result = await retryOcrRowLabels({ ...options(words, worker), getDescriptionWorker });
  expect(getDescriptionWorker).toHaveBeenCalledOnce();
  expect(worker.recognize).not.toHaveBeenCalled();
  expect(result.words[8].text).toBe("48п,");
  expect(result.words.filter((_, index) => index !== 8)).toEqual(
    words.filter((_, index) => index !== 8),
  );
  expect(result.evidence[0].language).toBe("rus");
  expect(result.reviewRequired).toBe(false);
});

it.each([
  "Печать тетради 49п, заказчика",
  "Печать тетради 4.8п, заказчика",
  "Печать тетради 48п, заказчика 2",
])("rejects a context reread that changes numeric fragments", async (text) => {
  const result = await retryOcrRowLabels({
    ...options(descriptionWords(), reads([])),
    getDescriptionWorker: async () =>
      reads([text, text, text, text]) as unknown as Parameters<
        typeof retryOcrRowLabels
      >[0]["worker"],
  });
  expect(result.words[8].text).toBe("48n,");
  expect(result.reviewRequired).toBe(true);
});

it("keeps a low-confidence description correction unresolved", async () => {
  const result = await retryOcrRowLabels({
    ...options(descriptionWords(), reads([])),
    getDescriptionWorker: async () =>
      reads(Array(4).fill("Печать тетради 48п, заказчика"), 79) as unknown as Parameters<
        typeof retryOcrRowLabels
      >[0]["worker"],
  });
  expect(result.words[8].text).toBe("48n,");
  expect(result.reviewRequired).toBe(true);
});

it("keeps source text and a review flag when the optional language worker is unavailable", async () => {
  const result = await retryOcrRowLabels({
    ...options(descriptionWords(), reads([])),
    getDescriptionWorker: async () => {
      throw new Error("Language unavailable");
    },
  });
  expect(result.words[8].text).toBe("48n,");
  expect(result.evidence[0].error).toBe("Language unavailable");
  expect(result.reviewRequired).toBe(true);
});

it("does not interpret ordinary Latin text or high-confidence ordinal labels as problems", () => {
  expect(
    planOcrRowLabelRetries([
      ...headers(),
      word("1", 25, 200, { lineKey: "row1" }),
      word("Print48p", 80, 200, { lineKey: "row1" }),
    ]),
  ).toEqual([]);
});

it("does not add mandatory review solely because a valid physical source ordinal had low confidence", async () => {
  const words = ordinalWords();
  words[6].text = "1";
  const result = await retryOcrRowLabels(options(words, reads(["", "", "", ""])));
  expect(result.words[6].text).toBe("1");
  expect(result.evidence[0].requiresConfirmation).toBe(false);
  expect(result.reviewRequired).toBe(false);
});

it("trims only cross-supported physical edge frames and preserves a standalone thin digit", () => {
  const width = 50;
  const height = 40;
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  const dark = (x: number, y: number) => {
    const index = (y * width + x) * 4;
    pixels[index] = pixels[index + 1] = pixels[index + 2] = 0;
  };
  for (let y = 8; y < 32; y++) dark(25, y);
  expect(findOcrLabelInterior(pixels, width, height)).toEqual({ left: 0, top: 0, width, height });
  for (let x = 2; x <= 47; x++) {
    dark(x, 2);
    dark(x, 37);
  }
  for (let y = 2; y <= 37; y++) {
    dark(2, y);
    dark(47, y);
  }
  const source = pixels.slice();
  const crop = findOcrLabelInterior(pixels, width, height);
  expect(crop.left).toBeGreaterThan(2);
  expect(crop.top).toBeGreaterThan(2);
  expect(crop.left + crop.width).toBeLessThan(47);
  expect(crop.top + crop.height).toBeLessThan(37);
  expect(crop.left).toBeLessThan(25);
  expect(crop.left + crop.width).toBeGreaterThan(25);
  expect(pixels).toEqual(source);
});

it("does not crop a long vertical digit using an uncorroborated edge stroke", () => {
  const width = 16;
  const height = 40;
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 3; y < 37; y++) {
    const index = (y * width + 3) * 4;
    pixels[index] = pixels[index + 1] = pixels[index + 2] = 0;
  }
  expect(findOcrLabelInterior(pixels, width, height)).toEqual({ left: 0, top: 0, width, height });
});

it("retries a structural ordinal conflict even at high confidence and normal glyph height", async () => {
  const words = ordinalWords();
  words[6].confidence = 99;
  words[6].height = 20;
  const worker = reads(["", "", "", ""]);
  const result = await retryOcrRowLabels(options(words, worker));
  expect(worker.recognize).toHaveBeenCalledTimes(4);
  expect(result.words[6].text).toBe("38");
  expect(result.evidence[0].requiresConfirmation).toBe(true);
  expect(result.reviewRequired).toBe(true);
});

it("counts rejected OCR calls against the page recognition budget", async () => {
  const words = headers();
  words[5].y = 1500;
  for (let index = 0; index < 25; index++) {
    const lineKey = `row${index}`;
    const y = 200 + index * 40;
    words.push(word("99", 25, y, { lineKey }), word("Печать", 80, y, { lineKey }));
  }
  const source = structuredClone(words);
  const worker = reads([]);
  worker.recognize.mockRejectedValue(new Error("OCR worker unavailable"));
  const result = await retryOcrRowLabels({
    ...options(words, worker),
    height: 1600,
    recognitionBudget: 18,
  });
  expect(worker.recognize.mock.calls.length).toBeGreaterThan(0);
  expect(worker.recognize.mock.calls.length).toBeLessThanOrEqual(18);
  expect(result.words).toEqual(source);
  expect(result.reviewRequired).toBe(true);
  expect(result.evidence.every((item) => item.error === "OCR worker unavailable")).toBe(true);
});

it("keeps a conflicting source ordinal for review when all agreeing fresh reads have low confidence", async () => {
  const words = ordinalWords();
  words[6].text = "__2";
  const worker = reads(["3", "3", "3", "3"], 36);
  const result = await retryOcrRowLabels(options(words, worker));
  expect(worker.recognize).toHaveBeenCalledTimes(4);
  expect(result.words[6].text).toBe("__2");
  expect(result.evidence[0].requiresConfirmation).toBe(true);
  expect(result.evidence[0].attempts.every((attempt) => attempt.value === null)).toBe(true);
  expect(result.evidence[0].selectedText).toBeUndefined();
  expect(result.reviewRequired).toBe(true);
});

it("accepts a structural ordinal correction confirmed by both sources above the confidence floor", async () => {
  const result = await retryOcrRowLabels(options(ordinalWords(), reads(["4", "4", "4", "4"], 77)));
  expect(result.words[6].text).toBe("4");
  expect(result.evidence[0].requiresConfirmation).toBe(true);
  expect(result.evidence[0].selectedText).toBe("4");
  expect(result.reviewRequired).toBe(false);
});
