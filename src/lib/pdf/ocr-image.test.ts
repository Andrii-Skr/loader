import { createHash } from "node:crypto";
import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument } from "pdf-lib";
import { createIsomorphicCanvasFactory, definePDFJSModule, getDocumentProxy } from "unpdf";
import { expect, it } from "vitest";
import {
  lowDpiOcrScale,
  mapOcrWordsToSource,
  ocrRenderScale,
  readOcrSourceImage,
} from "./ocr-image";

const canvasImport = () => import("@napi-rs/canvas");
const setup = async () => {
  const factory = await createIsomorphicCanvasFactory(canvasImport);
  await definePDFJSModule(() => import("pdfjs-dist/legacy/build/pdf.mjs"));
  return factory;
};

it.each([
  [144, 300],
  [288, 150],
])("preserves original pixels on a %i-point page at its actual %i DPI", async (points, dpi) => {
  const CanvasFactory = await setup();
  const source = createCanvas(600, 600);
  const context = source.getContext("2d");
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, 600, 600);
  context.fillStyle = "#234a98";
  context.fillRect(15, 25, 120, 90);
  const document = await PDFDocument.create();
  const image = await document.embedPng(source.toBuffer("image/png"));
  document
    .addPage([points, points])
    .drawImage(image, { x: 0, y: 0, width: points, height: points });
  const pdf = await getDocumentProxy(new Uint8Array(await document.save()), { CanvasFactory });
  try {
    const result = await readOcrSourceImage(pdf, 1, canvasImport);
    expect(result).toMatchObject({ width: 600, height: 600, dpi, native: true });
    const { loadImage } = await canvasImport();
    const decoded = await loadImage(Buffer.from(result.image));
    const copy = createCanvas(600, 600);
    copy.getContext("2d").drawImage(decoded, 0, 0);
    const digest = (data: Uint8ClampedArray) => createHash("sha256").update(data).digest("hex");
    expect(digest(copy.getContext("2d").getImageData(0, 0, 600, 600).data)).toBe(
      digest(context.getImageData(0, 0, 600, 600).data),
    );
  } finally {
    await pdf.loadingTask.destroy();
  }
});

it("renders at 300 DPI when visible text overlays a raster instead of losing that text", async () => {
  const CanvasFactory = await setup();
  const source = createCanvas(600, 600);
  source.getContext("2d").fillRect(0, 0, 600, 600);
  const document = await PDFDocument.create();
  const image = await document.embedPng(source.toBuffer("image/png"));
  const page = document.addPage([144, 144]);
  page.drawImage(image, { x: 0, y: 0, width: 144, height: 144 });
  page.drawText("Invoice", { x: 10, y: 100, size: 12 });
  const pdf = await getDocumentProxy(new Uint8Array(await document.save()), { CanvasFactory });
  try {
    expect(await readOcrSourceImage(pdf, 1, canvasImport)).toMatchObject({
      width: 600,
      height: 600,
      dpi: 300,
      native: false,
    });
  } finally {
    await pdf.loadingTask.destroy();
  }
});

it("never silently lowers the requested 300 DPI to satisfy the page memory budget", () => {
  expect(ocrRenderScale(595.2, 841.68)).toBe(300 / 72);
  expect(() => ocrRenderScale(2000, 2000)).toThrow("pixel budget");
});

it("normalizes only low-DPI unresolved text while mapping OCR coordinates back to original pixels", () => {
  expect(lowDpiOcrScale(150, 1240, 1728)).toBeCloseTo(1.4);
  expect(lowDpiOcrScale(200, 1654, 2338)).toBeCloseTo(1.05);
  expect(lowDpiOcrScale(300, 2480, 3507)).toBe(1);
  expect(lowDpiOcrScale(150, 4000, 4000)).toBe(1);
  const [word] = mapOcrWordsToSource(
    [{ text: "16-71", x: 140, y: 70, width: 84, height: 28, confidence: 99 }],
    1.4,
  );
  expect(word.x).toBeCloseTo(100);
  expect(word.y).toBeCloseTo(50);
  expect(word.width).toBeCloseTo(60);
  expect(word.height).toBeCloseTo(20);
});
