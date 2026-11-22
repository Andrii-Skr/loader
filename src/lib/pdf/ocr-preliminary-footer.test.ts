import { createCanvas } from "@napi-rs/canvas";
import type { Worker } from "tesseract.js";
import { expect, it, vi } from "vitest";
import { recoverPreliminaryFooter } from "./ocr-preliminary-footer";
import type { OcrWord } from "./scan-layout";

const word = (text: string, x: number, width = 30): OcrWord => ({
  text,
  x,
  y: 50,
  width,
  height: 15,
  confidence: 99,
});
const words = () => [
  word("Всего", 10, 40),
  word("к", 55, 10),
  word("оплате:", 70, 60),
  word("100,00", 150),
  word("20,00", 250),
];
const workerWith = (reads: string[]) => {
  const recognize = vi.fn();
  for (const text of reads) recognize.mockResolvedValueOnce({ data: { text } });
  recognize.mockResolvedValue({ data: { text: "unreadable" } });
  return { recognize, setParameters: vi.fn(async () => ({})) } as unknown as Pick<
    Worker,
    "recognize" | "setParameters"
  >;
};
const run = (worker: Pick<Worker, "recognize" | "setParameters">, wordVariants = [words()]) => {
  const image = createCanvas(500, 150).toBuffer("image/png");
  return recoverPreliminaryFooter({
    worker,
    original: image,
    processed: image,
    wordVariants,
    width: 500,
    height: 150,
  });
};

it("reads the physical footer twice, including joined cell tokens with intact decimal marks", async () => {
  const worker = workerWith(["100,0020,00120,00", "100,00 20,00 120,00"]);
  expect(await run(worker)).toMatchObject({
    text: "Всего к оплате: 100.00 20.00 120.00",
    rectangle: { left: 0, width: 500 },
  });
  expect(worker.recognize).toHaveBeenCalledTimes(2);
  expect(worker.setParameters).toHaveBeenLastCalledWith(
    expect.objectContaining({ tessedit_char_whitelist: "" }),
  );
});

it("does not accept repeated OCR values that disagree with independently readable footer fields", async () => {
  const worker = workerWith(Array(6).fill("101,00 20,00 121,00"));
  expect(await run(worker)).toBeNull();
  expect(worker.recognize).toHaveBeenCalledTimes(6);
});

it("keeps an unbalanced or separator-less footer unresolved without computing its total", async () => {
  const worker = workerWith([
    "100,00 20,00 121,00",
    "100,00 20,00 121,00",
    "10000 2000 12000",
    "10000 2000 12000",
  ]);
  expect(await run(worker)).toBeNull();
  expect(worker.recognize).toHaveBeenCalledTimes(6);
});

it("preserves accounting sign characters during OCR and rejects a parenthesized total", async () => {
  const worker = workerWith(Array(6).fill("100,00 20,00 (120,00)"));
  expect(await run(worker)).toBeNull();
  expect(worker.setParameters).toHaveBeenCalledWith(
    expect.objectContaining({ tessedit_char_whitelist: "0123456789.,-()" }),
  );
});

it("requires a printed payment label and restores worker parameters after an OCR error", async () => {
  const worker = workerWith([]);
  expect(await run(worker, [[word("Итого", 10)]])).toBeNull();
  expect(worker.recognize).not.toHaveBeenCalled();
  vi.mocked(worker.recognize).mockRejectedValueOnce(new Error("OCR unavailable"));
  await expect(run(worker)).rejects.toThrow("OCR unavailable");
  expect(worker.setParameters).toHaveBeenLastCalledWith(
    expect.objectContaining({ tessedit_char_whitelist: "" }),
  );
});
