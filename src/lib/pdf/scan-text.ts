type PositionedWord = { text: string; x: number; y: number; height: number };

/** Restore visual reading order when a scanner exports one word per PDF text item. */
export const arrangeScanWords = (words: PositionedWord[]): string => {
  const lines: Array<{ y: number; height: number; words: PositionedWord[] }> = [];
  for (const word of [...words].sort((a, b) => a.y - b.y || a.x - b.x)) {
    if (!word.text.trim()) continue;
    const line = lines.find(
      (candidate) =>
        Math.abs(candidate.y - word.y) < Math.min(candidate.height, word.height) * 0.55,
    );
    if (line) line.words.push(word);
    else lines.push({ y: word.y, height: word.height, words: [word] });
  }
  return lines
    .map((line) =>
      line.words
        .sort((a, b) => a.x - b.x)
        .map((word) => word.text.trim())
        .join(" "),
    )
    .join("\n");
};

/** Remove long table rules before OCR; keep the original PDF unchanged. */
export const removeScanRules = (pixels: Uint8ClampedArray, width: number, height: number): void => {
  const dark = (x: number, y: number) => {
    const index = (y * width + x) * 4;
    return (pixels[index] + pixels[index + 1] + pixels[index + 2]) / 3 < 185;
  };
  const mask = new Uint8Array(width * height);
  const scan = (
    length: number,
    minimum: number,
    read: (position: number) => boolean,
    mark: (position: number) => void,
  ) => {
    let start = -1;
    let last = -1;
    for (let position = 0; position <= length; position++) {
      if (position < length && read(position)) {
        if (start < 0) start = position;
        last = position;
      } else if (start >= 0 && (position - last > 2 || position === length)) {
        if (last - start > minimum) for (let point = start; point <= last; point++) mark(point);
        start = -1;
      }
    }
  };
  for (let y = 0; y < height; y++)
    scan(
      width,
      width * 0.1,
      (x) => dark(x, y),
      (x) => {
        mask[y * width + x] = 1;
      },
    );
  for (let x = 0; x < width; x++)
    scan(
      height,
      height * 0.035,
      (y) => dark(x, y),
      (y) => {
        mask[y * width + x] = 1;
      },
    );
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      if (!mask[y * width + x]) continue;
      for (let row = Math.max(0, y - 1); row <= Math.min(height - 1, y + 1); row++) {
        for (let column = Math.max(0, x - 1); column <= Math.min(width - 1, x + 1); column++) {
          const index = (row * width + column) * 4;
          pixels[index] = pixels[index + 1] = pixels[index + 2] = 255;
        }
      }
    }
};

/** Keep legible scanner-layer descriptions when re-OCR is needed for table numbers. */
export const restoreScanTableDescriptions = (text: string, words: PositionedWord[]): string => {
  const heading = words.find((word) => /^ПРЕДМЕТ$/iu.test(word.text));
  if (!heading) return text;
  const unit = words.find(
    (word) => /^Ед\.?$/iu.test(word.text) && Math.abs(word.y - heading.y) < heading.height * 2,
  );
  if (!unit) return text;
  const footer = words.find((word) => /^Итого:?$/iu.test(word.text) && word.y > heading.y);
  const anchors = words
    .filter(
      (word) =>
        /^(?:Журнал|Газета|Печать)$/iu.test(word.text) &&
        word.y > heading.y &&
        word.y < (footer?.y ?? Number.POSITIVE_INFINITY) &&
        word.x < unit.x,
    )
    .sort((a, b) => a.y - b.y);
  const descriptions = anchors.map((anchor, index) =>
    arrangeScanWords(
      words.filter(
        (word) =>
          word.x < unit.x - 2 &&
          word.y >= anchor.y - anchor.height / 2 &&
          word.y <
            (anchors[index + 1]?.y ?? footer?.y ?? Number.POSITIVE_INFINITY) - anchor.height / 2,
      ),
    )
      .replace(/^\s*\d+\s+(?:\d+\s+)?/u, "")
      .replace(/\n/gu, " ")
      .trim(),
  );
  const starts = Array.from(
    text.matchAll(/(?:^|\n)\s*[|]?\s*(\d{1,3})\s+(?=(?:\d{2,}\s+)?(?:Журнал|Газета|Печать))/giu),
  );
  if (starts.length !== descriptions.length) return text;
  let result = text;
  for (let index = starts.length - 1; index >= 0; index--) {
    const start = starts[index].index ?? 0;
    const next = starts[index + 1]?.index ?? text.length;
    const after = text.slice(start, next);
    const footerIndex = after.search(/(?:^|\n)[\s|]*Итого/iu);
    const end = footerIndex >= 0 ? start + footerIndex : next;
    const body = text.slice(start, end);
    const numeric = body.match(/\s+(шт|экз|wr|wt|шг|TM)\s+\d[^\n]*/iu)?.[0];
    if (!numeric || !descriptions[index]) continue;
    result = `${result.slice(0, start)}\n${starts[index][1]} ${descriptions[index]}${numeric}\n${result.slice(end)}`;
  }
  return result;
};
