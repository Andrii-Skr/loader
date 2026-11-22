import path from "node:path";

type Source = { id: string; path: string; pages: number };
type ObservedPage = { id: string; pageNumber: number };
type Judgment = { fileName: string; pages: number[] };

function requireSamePages(expected: Set<string>, observed: string[], type: string): void {
  const unique = new Set(observed);
  if (
    unique.size !== observed.length ||
    unique.size !== expected.size ||
    observed.some((key) => !expected.has(key))
  ) {
    throw new Error(`Holdout ${type} must cover each manifest page exactly once`);
  }
}

/** Prevent a blind report from silently losing missing files or overlapping packets. */
export function validateHoldoutCoverage(
  files: Source[],
  results: ObservedPage[],
  judgments: Judgment[],
): void {
  const sourceByName = new Map(
    files.map((file) => [path.basename(file.path).normalize("NFC"), file.id]),
  );
  if (!files.length || sourceByName.size !== files.length) {
    throw new Error("Holdout requires at least one file and unique PDF basenames");
  }
  const pageKey = (id: string, page: number) => `${id}/${page}`;
  const expected = new Set(
    files.flatMap(({ id, pages }) =>
      Array.from({ length: pages }, (_, index) => pageKey(id, index + 1)),
    ),
  );
  requireSamePages(
    expected,
    results.map(({ id, pageNumber }) => pageKey(id, pageNumber)),
    "results",
  );
  const labeled = judgments.flatMap(({ fileName, pages }) => {
    const id = sourceByName.get(fileName.normalize("NFC"));
    if (id === undefined) throw new Error("Holdout judgment references an unknown file");
    return pages.map((page) => pageKey(id, page));
  });
  requireSamePages(expected, labeled, "judgments");
}
