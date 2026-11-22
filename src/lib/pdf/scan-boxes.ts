import type { OcrWord, ScanRectangle } from "./scan-layout";

/** Find printed value frames near a preliminary-invoice title in the original pixels. */
export const findInvoiceValueBoxes = (
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  words: OcrWord[],
): { number: ScanRectangle; date: ScanRectangle } | null => {
  const title = words.find((word) => /^Предварительный$/iu.test(word.text));
  const date =
    title &&
    words.find(
      (word) => /^Дата[|:]?$/iu.test(word.text) && Math.abs(word.y - title.y) < title.height * 1.5,
    );
  if (!title || !date) return null;
  const dark = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const index = (y * width + x) * 4;
    return (pixels[index] + pixels[index + 1] + pixels[index + 2]) / 3 < 170;
  };
  const runs: Array<{ x: number; end: number; y: number }> = [];
  const top = Math.max(0, Math.floor(title.y - title.height));
  const bottom = Math.min(height - 1, Math.ceil(title.y + title.height * 2));
  for (let y = top; y <= bottom; y++) {
    let start = -1;
    let last = -1;
    for (let x = Math.floor(title.x + title.width); x <= width; x++) {
      if (dark(x, y)) {
        if (start < 0) start = x;
        last = x;
      } else if (start >= 0 && (x - last > 2 || x === width)) {
        if (last - start > title.height * 1.2 && last - start < width * 0.3)
          runs.push({ x: start, end: last, y });
        start = -1;
      }
    }
  }
  if (runs.length > 500) return null;
  const boxes: ScanRectangle[] = [];
  const vertical = (x: number, y: number, end: number) => {
    let covered = 0;
    for (let row = y; row <= end; row++)
      if ([-2, -1, 0, 1, 2].some((offset) => dark(x + offset, row))) covered++;
    return covered / (end - y + 1) > 0.85;
  };
  for (const upper of runs)
    for (const lower of runs) {
      const frameHeight = lower.y - upper.y;
      if (
        frameHeight < title.height * 0.7 ||
        frameHeight > title.height * 2 ||
        Math.abs(upper.x - lower.x) > 5 ||
        Math.abs(upper.end - lower.end) > 5
      )
        continue;
      if (!vertical(upper.x, upper.y, lower.y) || !vertical(upper.end, upper.y, lower.y)) continue;
      const rectangle = {
        left: upper.x + 4,
        top: upper.y + 4,
        width: upper.end - upper.x - 7,
        height: frameHeight - 7,
      };
      if (rectangle.width > 0 && rectangle.height > 0) boxes.push(rectangle);
    }
  boxes.sort((a, b) => a.width * a.height - b.width * b.height);
  const unique = boxes.filter(
    (box, index) =>
      !boxes
        .slice(0, index)
        .some((old) => Math.abs(old.left - box.left) < 8 && Math.abs(old.top - box.top) < 8),
  );
  const numbers = unique.filter((box) => box.left + box.width < date.x);
  const dates = unique.filter((box) => box.left > date.x + date.width * 0.5);
  return numbers.length === 1 && dates.length === 1 ? { number: numbers[0], date: dates[0] } : null;
};
