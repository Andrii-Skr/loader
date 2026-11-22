import {
  PDFDocument,
  clip,
  endPath,
  popGraphicsState,
  pushGraphicsState,
  rectangle,
} from "pdf-lib";
import { expect, it, vi } from "vitest";

const worker = vi.hoisted(() => ({
  recognize: vi.fn(async () => ({ data: { text: "Scanned appendix" } })),
  setParameters: vi.fn(),
  terminate: vi.fn(),
}));
vi.mock("tesseract.js", () => ({
  PSM: { SINGLE_BLOCK: 6 },
  createWorker: vi.fn(async () => worker),
}));

import { extractPdfPages } from "./extract-pdf-text";

it("renders clipped vector paths on a scanned page after extracting a digital page", async () => {
  const document = await PDFDocument.create();
  const first = document.addPage([200, 100]);
  first.drawText("Digital invoice", { x: 10, y: 50, size: 12 });
  const scanned = document.addPage([200, 100]);
  scanned.pushOperators(pushGraphicsState(), rectangle(10, 10, 180, 80), clip(), endPath());
  scanned.drawRectangle({ x: 0, y: 0, width: 200, height: 100 });
  scanned.pushOperators(popGraphicsState());
  expect(await extractPdfPages(new Uint8Array(await document.save()))).toEqual([
    "Digital invoice",
    "Scanned appendix",
  ]);
  expect(worker.recognize).toHaveBeenCalledOnce();
  expect(worker.terminate).toHaveBeenCalledOnce();
});
