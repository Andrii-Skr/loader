import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { PSM, createWorker } from "tesseract.js";
import { removeScanRules } from "../src/lib/pdf/scan-text";

type Word = { text: string; x: number; y: number; height: number };
type Region = {
  name: string;
  top: number;
  bottom: number;
  mode: PSM;
  left?: number;
  right?: number;
  raw?: boolean;
};
type Page = { file: string; name: string; page: number; words: Word[] };
// Local experiment only. OCR_EXPERIMENT_PYTHON may point to an existing OpenCV environment.
// Contours select physical fields; fixture expectations are never passed to OCR.
const detectRectangles = async (file: string, title: Word): Promise<number[][]> => {
  const python = process.env.OCR_EXPERIMENT_PYTHON ?? "/tmp/loader-ocr-compare-venv/bin/python";
  const code = `import cv2,json,sys
img=cv2.imread(sys.argv[1]); title=json.loads(sys.argv[2]); bw=cv2.threshold(cv2.cvtColor(img,cv2.COLOR_BGR2GRAY),170,255,cv2.THRESH_BINARY_INV)[1]
contours,_=cv2.findContours(bw,cv2.RETR_LIST,cv2.CHAIN_APPROX_SIMPLE); result=[]
for contour in contours:
 x,y,w,h=cv2.boundingRect(contour)
 if h>title['height']*.7 and h<title['height']*2 and w>h*1.2 and w<img.shape[1]*.3 and abs(y-title['y'])<title['height']*.7:
  if len(cv2.approxPolyDP(contour,.025*cv2.arcLength(contour,True),True))==4: result.append([x,y,w,h])
print(json.dumps(result))`;
  try {
    const { stdout } = await promisify(execFile)(
      python,
      ["-c", code, file, JSON.stringify(title)],
      { timeout: 10000 },
    );
    return JSON.parse(stdout) as number[][];
  } catch {
    return [];
  }
};
const output = "/tmp/loader-ocr-region-experiment";
await mkdir(output, { recursive: true });
const pages = JSON.parse(await readFile("/tmp/loader-rapidocr-results.json", "utf8")) as Page[];
const targets = process.argv.slice(2);
const selected = targets.length ? targets : ["004.png", "006.png", "014.png"];
const worker = await createWorker(["rus", "eng"], 1, {
  cachePath: path.join(process.cwd(), "storage", "ocr"),
});
const results = [];
const rectangles = JSON.parse(
  await readFile(path.join(output, "rectangles.json"), "utf8").catch(() => "{}"),
) as Record<string, number[][]>;
try {
  for (const page of pages.filter((item) => selected.includes(item.file))) {
    const image = await loadImage(path.join("/tmp/loader-ocr-images", page.file));
    const title = page.words.find((word) => /Предварительный/iu.test(word.text));
    const table = page.words.find((word) => /Наименование\s+заказа/iu.test(word.text));
    const footer = page.words.find((word) => /Всего\s+к\s+оплате/iu.test(word.text));
    if (!title || !table || !footer) continue;
    const dateLabel = page.words.find(
      (word) => /^Дата$/iu.test(word.text) && Math.abs(word.y - title.y) < title.height,
    );
    const dateValue = page.words.find(
      (word) => /\d[.]\d{2}[.]\d{4}/u.test(word.text) && Math.abs(word.y - title.y) < title.height,
    );
    const numberValue = page.words.find(
      (word) =>
        /^\d+$/u.test(word.text) &&
        Math.abs(word.y - title.y) < title.height &&
        word.x > title.x &&
        (!dateLabel || word.x < dateLabel.x),
    );
    const original = createCanvas(image.width, image.height);
    const originalContext = original.getContext("2d");
    originalContext.drawImage(image, 0, 0);
    const pixels = originalContext.getImageData(0, 0, image.width, image.height);
    removeScanRules(pixels.data, image.width, image.height);
    originalContext.putImageData(pixels, 0, 0);
    if (!rectangles[page.file])
      rectangles[page.file] = await detectRectangles(
        path.join("/tmp/loader-ocr-images", page.file),
        title,
      );
    await writeFile(path.join(output, "rectangles.json"), JSON.stringify(rectangles, null, 2));
    const uniqueRectangles: number[][] = [];
    for (const rect of rectangles[page.file] ?? [])
      if (
        !uniqueRectangles.some(
          (other) => Math.abs(other[0] - rect[0]) < 6 && Math.abs(other[1] - rect[1]) < 6,
        )
      )
        uniqueRectangles.push(rect);
    const regions: Region[] = [
      ...uniqueRectangles.map(([x, y, width, height], index) => ({
        name: `rectangle-inner-${index}`,
        left: x + 3,
        right: x + width - 3,
        top: y + 3,
        bottom: y + height - 3,
        mode: PSM.SINGLE_LINE,
        raw: true,
      })),
      {
        name: "header",
        top: title.y - title.height * 0.3,
        bottom: title.y + title.height * 1.5,
        mode: PSM.SINGLE_LINE,
      },
      {
        name: "table",
        top: table.y - table.height * 1.2,
        bottom: footer.y + footer.height * 1.6,
        mode: PSM.SINGLE_BLOCK,
      },
      {
        name: "footer",
        top: footer.y - footer.height * 0.3,
        bottom: footer.y + footer.height * 1.5,
        mode: PSM.SINGLE_LINE,
      },
      ...(dateLabel
        ? [
            {
              name: "number-box",
              left: numberValue ? numberValue.x - title.height * 0.2 : title.x,
              right: dateLabel.x - title.height * 0.2,
              top: title.y - title.height * 0.2,
              bottom: title.y + title.height * 1.3,
              mode: PSM.SINGLE_LINE,
            },
          ]
        : []),
      ...(dateValue
        ? [
            {
              name: "date-box",
              left: dateValue.x - title.height * 0.15,
              right: Math.min(image.width, dateValue.x + dateValue.height * 5.1),
              top: dateValue.y - dateValue.height * 0.2,
              bottom: dateValue.y + dateValue.height * 1.3,
              mode: PSM.SINGLE_LINE,
            },
          ]
        : []),
      ...page.words
        .filter(
          (word) =>
            word.x > footer.x &&
            Math.abs(word.y - footer.y) < footer.height * 0.7 &&
            /^\d[\d ,.]*$/u.test(word.text),
        )
        .map((word, index) => ({
          name: `footer-cell-${index}`,
          left: word.x - word.height * 0.2,
          right: Math.min(image.width, word.x + word.height * 7),
          top: word.y - word.height * 0.2,
          bottom: word.y + word.height * 1.25,
          mode: PSM.SINGLE_LINE,
        })),
    ];
    for (const region of regions) {
      const top = Math.max(0, Math.floor(region.top));
      const bottom = Math.min(image.height, Math.ceil(region.bottom));
      // Crop pixels first and pad white; don't rely on OCR rectangle semantics.
      const padding = 40;
      const left = Math.max(0, region.left ?? 0);
      const right = region.right ?? image.width;
      const scale = 1.6;
      const canvas = createCanvas(
        Math.ceil((right - left) * scale) + padding * 2,
        Math.ceil((bottom - top) * scale) + padding * 2,
      );
      const context = canvas.getContext("2d");
      context.fillStyle = "white";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(
        region.raw ? image : original,
        left,
        top,
        right - left,
        bottom - top,
        padding,
        padding,
        (right - left) * scale,
        (bottom - top) * scale,
      );
      const png = canvas.toBuffer("image/png");
      const cropFile = `${page.file.replace(".png", "")}-${region.name}.png`;
      await writeFile(path.join(output, cropFile), png);
      await worker.setParameters({
        tessedit_pageseg_mode: region.mode,
        preserve_interword_spaces: "1",
      });
      const started = Date.now();
      const result = await worker.recognize(png);
      const entry = {
        file: page.file,
        name: page.name,
        page: page.page,
        region: region.name,
        bounds: { top, bottom, left, right, scale },
        text: result.data.text.trim(),
        confidence: result.data.confidence,
        milliseconds: Date.now() - started,
      };
      results.push(entry);
      console.log(JSON.stringify(entry));
      await writeFile(path.join(output, "results.json"), JSON.stringify(results, null, 2));
    }
  }
} finally {
  await worker.terminate();
}
