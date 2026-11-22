type Point = [number, number];
type OcrRegionGeometry = { text: string; quad: Point[] };

export function median(values: number[]): number {
  const ordered = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(ordered.length / 2);
  return ((ordered[middle] ?? 0) + (ordered[Math.ceil(ordered.length / 2) - 1] ?? 0)) / 2;
}

/** Rust emits upright reading order while reporting quadrilaterals on the source raster. */
export function uprightOcrQuads(lines: readonly OcrRegionGeometry[]): Point[][] {
  const count = lines.length;
  const center = ({ quad }: OcrRegionGeometry, axis: number) =>
    quad.reduce((sum, point) => sum + point[axis], 0) / quad.length;
  let tall = 0;
  let wide = 0;
  for (const line of lines) {
    if (line.text.length < 4) continue;
    const xs = line.quad.map(([x]) => x);
    const ys = line.quad.map(([, y]) => y);
    const width = Math.max(...xs) - Math.min(...xs);
    const height = Math.max(...ys) - Math.min(...ys);
    if (height > 1.7 * width) tall++;
    if (width > 1.7 * height) wide++;
  }
  const quarterTurn = count >= 6 && tall >= 4 && tall > 2 * wide;
  const axis = quarterTurn ? 0 : 1;
  const split = Math.max(1, Math.floor(count / 4));
  const reverse =
    count >= 6 &&
    median(lines.slice(0, split).map((line) => center(line, axis))) >
      median(lines.slice(-split).map((line) => center(line, axis)));
  return lines.map(({ quad }) =>
    quad.map(([x, y]) => {
      if (quarterTurn) return reverse ? [y, -x] : [-y, x];
      return reverse ? [-x, -y] : [x, y];
    }),
  );
}
