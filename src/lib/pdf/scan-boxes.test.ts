import { expect, it } from "vitest";
import { findInvoiceValueBoxes } from "./scan-boxes";
import type { OcrWord } from "./scan-layout";

const width = 500;
const height = 160;
const words: OcrWord[] = [
  { text: "Предварительный", x: 5, y: 50, width: 100, height: 20, confidence: 95 },
  { text: "Дата", x: 300, y: 50, width: 30, height: 20, confidence: 95 },
];
const frame = (pixels: Uint8ClampedArray, left: number, right: number, vertical = true) => {
  const black = (x: number, y: number) => {
    const index = (y * width + x) * 4;
    pixels[index] = pixels[index + 1] = pixels[index + 2] = 0;
  };
  for (let x = left; x <= right; x++) {
    black(x, 45);
    black(x, 75);
  }
  if (vertical)
    for (let y = 45; y <= 75; y++) {
      black(left, y);
      black(right, y);
    }
};
it("finds the two printed value boxes using the title/date geometry without reading or guessing digits", () => {
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  frame(pixels, 130, 190);
  frame(pixels, 350, 430);
  expect(findInvoiceValueBoxes(pixels, width, height, words)).toEqual({
    number: { left: 134, top: 49, width: 53, height: 23 },
    date: { left: 354, top: 49, width: 73, height: 23 },
  });
});
it("declines ambiguous frames and text underlines instead of inventing a field region", () => {
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  frame(pixels, 130, 190, false);
  frame(pixels, 350, 430, false);
  expect(findInvoiceValueBoxes(pixels, width, height, words)).toBeNull();
  frame(pixels, 130, 190);
  frame(pixels, 220, 280);
  frame(pixels, 350, 430);
  expect(findInvoiceValueBoxes(pixels, width, height, words)).toBeNull();
});
