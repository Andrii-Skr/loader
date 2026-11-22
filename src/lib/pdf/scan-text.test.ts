import { expect, it } from "vitest";
import { arrangeScanWords, removeScanRules } from "./scan-text";

it("restores row and column reading order from scanner text positions", () => {
  expect(
    arrangeScanWords([
      { text: "120,00", x: 300, y: 50, height: 10 },
      { text: "Вторая строка", x: 10, y: 70, height: 10 },
      { text: "Первая строка", x: 10, y: 51, height: 10 },
      { text: "2", x: 200, y: 50, height: 10 },
    ]),
  ).toBe("Первая строка 2 120,00\nВторая строка");
});

it("removes long table rules while retaining short character strokes", () => {
  const width = 400;
  const height = 600;
  const pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  const paint = (x: number, y: number) => {
    const index = (y * width + x) * 4;
    pixels[index] = pixels[index + 1] = pixels[index + 2] = 0;
  };
  for (let x = 10; x < 390; x++) paint(x, 200);
  for (let y = 20; y < 500; y++) paint(100, y);
  for (let y = 50; y < 60; y++) paint(30, y);
  removeScanRules(pixels, width, height);
  expect(pixels[(200 * width + 200) * 4]).toBe(255);
  expect(pixels[(300 * width + 100) * 4]).toBe(255);
  expect(pixels[(55 * width + 30) * 4]).toBe(0);
});

it("preserves descriptions from legible scanner columns while retaining OCR numeric fields", async () => {
  const { restoreScanTableDescriptions } = await import("./scan-text");
  const words = [
    { text: "ПРЕДМЕТ", x: 50, y: 10, height: 10 },
    { text: "Ед.", x: 200, y: 10, height: 10 },
    { text: "1", x: 10, y: 30, height: 10 },
    { text: "900", x: 30, y: 30, height: 10 },
    { text: "Журнал", x: 50, y: 30, height: 10 },
    { text: '"Демо', x: 95, y: 30, height: 10 },
    { text: 'сказки" №2', x: 50, y: 42, height: 10 },
    { text: "Итого:", x: 10, y: 70, height: 10 },
  ];
  const result = restoreScanTableDescriptions(
    'ПРЕДМЕТ СЧЕТА\n1 900 Журнал "Ошибки" шт 100 1.00 22% 22.00 122.00\nИтого: 122.00',
    words,
  );
  expect(result).toContain('1 Журнал "Демо сказки" №2 шт 100 1.00 22% 22.00 122.00');
  expect(result).not.toContain("Ошибки");
  expect(result).toContain("Итого: 122.00");
});
