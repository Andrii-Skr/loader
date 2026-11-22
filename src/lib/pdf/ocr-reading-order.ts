import { median, uprightOcrQuads } from "./ocr-page-orientation";

export type OcrRegion = { text: string; quad: [number, number][]; confidence?: number };
export type LayoutWord = {
  text: string;
  left: number;
  right: number;
  y: number;
  height: number;
  confidence?: number;
};
export type PageLayout = { rows: LayoutWord[][]; text: string };

export function layoutPage(regions: OcrRegion[]): PageLayout {
  const lines = regions.filter(({ text, quad }) => text.trim() && quad.length === 4);
  const count = lines.length;
  const quads = uprightOcrQuads(lines);

  const slopes = quads.flatMap((quad) => {
    const xs = quad.map(([x]) => x);
    const ys = quad.map(([, y]) => y);
    const width = Math.max(...xs) - Math.min(...xs);
    if (width === 0 || width < 4 * (Math.max(...ys) - Math.min(...ys))) return [];
    return quad.flatMap(([x, y], index) => {
      const [nextX, nextY] = quad[(index + 1) % quad.length];
      const dx = nextX - x;
      const slope = (nextY - y) / dx;
      return Math.abs(dx) >= 0.8 * width && Math.abs(slope) <= 0.12 ? [slope] : [];
    });
  });
  const skew = slopes.length >= 6 ? median(slopes) : 0;
  const words = quads.map((quad, index): LayoutWord => {
    const xs = quad.map(([x]) => x);
    const ys = quad.map(([x, y]) => y - skew * x);
    return {
      text: lines[index].text.trim(),
      confidence: lines[index].confidence,
      left: Math.min(...xs),
      right: Math.max(...xs),
      y: ys.reduce((sum, y) => sum + y, 0) / ys.length,
      height: Math.max(...ys) - Math.min(...ys),
    };
  });
  const typical = median(words.map((word) => word.height));
  const bands: { y: number; height: number; words: LayoutWord[] }[] = [];
  const ordered = count < 6 ? words : words.slice().sort((a, b) => a.y - b.y || a.left - b.left);
  for (const word of ordered) {
    const band =
      count < 6
        ? undefined
        : bands
            .slice(-4)
            .filter(
              (band) =>
                Math.abs(band.y - word.y) <=
                0.55 * Math.max(Math.min(band.height, word.height), 0.6 * typical),
            )
            .sort((a, b) => Math.abs(a.y - word.y) - Math.abs(b.y - word.y))[0];
    if (!band) {
      bands.push({ y: word.y, height: word.height, words: [word] });
      continue;
    }
    const n = band.words.length;
    band.y = (band.y * n + word.y) / (n + 1);
    band.height = (band.height * n + word.height) / (n + 1);
    band.words.push(word);
  }
  const rows = bands
    .sort((a, b) => (count < 6 ? 0 : a.y - b.y))
    .map(({ words }) => words.sort((a, b) => a.left - b.left));
  return { rows, text: rows.map((row) => row.map((word) => word.text).join(" ")).join("\n") };
}
