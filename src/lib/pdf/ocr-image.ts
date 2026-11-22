import { renderPageAsImage } from "unpdf";
import type { OcrWord } from "./scan-layout";

export const OCR_DPI = 300;
export const MAX_OCR_PIXELS = 16_000_000;
type CanvasImport = () => Promise<typeof import("@napi-rs/canvas")>;
type DocumentProxy = Awaited<ReturnType<typeof import("unpdf").getDocumentProxy>>;

export type OcrSourceImage = {
  image: Uint8Array;
  width: number;
  height: number;
  dpi: number;
  native: boolean;
};

export const ocrRenderScale = (width: number, height: number): number => {
  const scale = OCR_DPI / 72;
  if (
    !Number.isFinite(width * height) ||
    width <= 0 ||
    height <= 0 ||
    width * height * scale * scale > MAX_OCR_PIXELS
  )
    throw new Error("300-DPI OCR page exceeds the pixel budget");
  return scale;
};

/** Normalize small native scanner glyphs only when their original pixels need another OCR pass. */
export const lowDpiOcrScale = (dpi: number, width: number, height: number): number => {
  const factor = dpi > 0 && dpi < 210 ? 210 / dpi : 1;
  return width * height * factor * factor <= MAX_OCR_PIXELS ? factor : 1;
};

export const mapOcrWordsToSource = (words: OcrWord[], scale: number): OcrWord[] =>
  words.map((word) => ({
    ...word,
    x: word.x / scale,
    y: word.y / scale,
    width: word.width / scale,
    height: word.height / scale,
  }));

/** Preserve original scan pixels at their actual DPI; render at 300 DPI only when needed. */
export const readOcrSourceImage = async (
  pdf: DocumentProxy,
  pageNumber: number,
  canvasImport: CanvasImport,
): Promise<OcrSourceImage> => {
  const page = await pdf.getPage?.(pageNumber);
  const viewport = page?.getViewport({ scale: 1 });
  const scale = viewport ? ocrRenderScale(viewport.width, viewport.height) : OCR_DPI / 72;
  if (page?.getOperatorList && viewport && viewport.rotation === 0) {
    const operators = await page.getOperatorList();
    const { OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const images: number[] = [];
    let renderingMode = 0;
    let visibleText = false;
    let otherPainting = false;
    let fullPageImage = false;
    let matrix = [1, 0, 0, 1, 0, 0];
    const stack: number[][] = [];
    for (const [index, operation] of operators.fnArray.entries()) {
      if (operation === OPS.save) stack.push([...matrix]);
      if (operation === OPS.restore) matrix = stack.pop() ?? [1, 0, 0, 1, 0, 0];
      if (operation === OPS.transform) {
        const right = operators.argsArray[index] as number[];
        const [a, b, c, d, e, f] = matrix;
        const [g, h, i, j, k, l] = right;
        matrix = [
          a * g + c * h,
          b * g + d * h,
          a * i + c * j,
          b * i + d * j,
          a * k + c * l + e,
          b * k + d * l + f,
        ];
      }
      if (operation === OPS.paintImageXObject) {
        images.push(index);
        fullPageImage =
          Math.abs(matrix[1]) < 0.01 &&
          Math.abs(matrix[2]) < 0.01 &&
          Math.abs(matrix[0] / viewport.width - 1) < 0.01 &&
          Math.abs(matrix[3] / viewport.height - 1) < 0.01 &&
          Math.abs(matrix[4]) < 1 &&
          Math.abs(matrix[5]) < 1;
      }
      if (operation === OPS.setTextRenderingMode)
        renderingMode = operators.argsArray[index]?.[0] ?? 0;
      if (
        [
          OPS.showText,
          OPS.showSpacedText,
          OPS.nextLineShowText,
          OPS.nextLineSetSpacingShowText,
        ].includes(operation) &&
        renderingMode !== 3
      )
        visibleText = true;
      if (
        [
          OPS.constructPath,
          OPS.clip,
          OPS.eoClip,
          OPS.fill,
          OPS.eoFill,
          OPS.stroke,
          OPS.fillStroke,
          OPS.eoFillStroke,
          OPS.paintInlineImageXObject,
        ].includes(operation)
      )
        otherPainting = true;
    }
    if (images.length === 1 && fullPageImage && !visibleText && !otherPainting) {
      const id = operators.argsArray[images[0]]?.[0];
      const objects = typeof id === "string" && id.startsWith("g_") ? page.commonObjs : page.objs;
      const source =
        id && objects
          ? await new Promise<
              { width?: number; height?: number; kind?: number; data?: Uint8Array } | undefined
            >((resolve) => {
              objects.get(id, resolve);
            })
          : undefined;
      if (
        source?.width &&
        source.height &&
        source.data &&
        source.width * source.height <= MAX_OCR_PIXELS
      ) {
        const dpiX = (source.width / viewport.width) * 72;
        const dpiY = (source.height / viewport.height) * 72;
        const ratio = source.width / source.height / (viewport.width / viewport.height);
        if (
          [2, 3].includes(source.kind ?? 0) &&
          Math.abs(ratio - 1) < 0.01 &&
          Number.isFinite(dpiX) &&
          dpiX > 0 &&
          Number.isFinite(dpiY) &&
          dpiY > 0
        ) {
          const { createCanvas, ImageData } = await canvasImport();
          const rgba = new Uint8ClampedArray(source.width * source.height * 4);
          const channels = source.kind === 2 ? 3 : 4;
          if (source.data.length !== source.width * source.height * channels)
            throw new Error("Invalid native scan pixel buffer");
          for (let index = 0; index < source.width * source.height; index++) {
            rgba[index * 4] = source.data[index * channels];
            rgba[index * 4 + 1] = source.data[index * channels + 1];
            rgba[index * 4 + 2] = source.data[index * channels + 2];
            rgba[index * 4 + 3] = channels === 4 ? source.data[index * channels + 3] : 255;
          }
          const canvas = createCanvas(source.width, source.height);
          canvas
            .getContext("2d")
            .putImageData(new ImageData(rgba, source.width, source.height), 0, 0);
          page.cleanup?.();
          return {
            image: new Uint8Array(canvas.toBuffer("image/png")),
            width: source.width,
            height: source.height,
            dpi: Math.min(dpiX, dpiY),
            native: true,
          };
        }
      }
    }
  }
  const image = await renderPageAsImage(pdf, pageNumber, { scale, canvasImport });
  const { loadImage } = await canvasImport();
  const decoded = await loadImage(Buffer.from(image));
  page?.cleanup?.();
  return {
    image: new Uint8Array(image),
    width: decoded.width,
    height: decoded.height,
    dpi: scale * 72,
    native: false,
  };
};
