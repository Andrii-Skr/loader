import assert from "node:assert/strict";
import test from "node:test";

import { validateHoldoutCoverage } from "./holdout-coverage";

const files = [{ id: "blind-a", path: "input/a.pdf", pages: 2 }];
const pages = [
  { id: "blind-a", pageNumber: 1 },
  { id: "blind-a", pageNumber: 2 },
];
const labels = [{ fileName: "a.pdf", pages: [1, 2] }];

test("accepts a completely labeled packet in any observed page order", () => {
  assert.doesNotThrow(() => validateHoldoutCoverage(files, [...pages].reverse(), labels));
});

test("rejects missing recognition records and overlapping source judgments", () => {
  assert.throws(() => validateHoldoutCoverage(files, pages.slice(0, 1), labels), /results/u);
  assert.throws(
    () => validateHoldoutCoverage(files, pages, [...labels, { fileName: "a.pdf", pages: [2] }]),
    /judgments/u,
  );
});
