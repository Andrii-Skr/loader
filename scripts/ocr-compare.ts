import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createIsomorphicCanvasFactory,
  definePDFJSModule,
  getDocumentProxy,
  renderPageAsImage,
} from "unpdf";
import { detectAndParseDocument } from "../src/lib/pdf/registry";
import { arrangeScanWords } from "../src/lib/pdf/scan-text";
import { groupInvoicePages } from "../src/lib/pdf/split-invoices";

// Offline comparison only: render original pages, then score independently produced word boxes.
const [mode, input, output] = process.argv.slice(2);
if (!input || !output || !["render", "score"].includes(mode))
  throw new Error(
    "Usage: node --import tsx scripts/ocr-compare.ts <render|score> <input> <output>",
  );
await mkdir(output, { recursive: true });
if (mode === "render") {
  const canvasImport = () => import("@napi-rs/canvas");
  const CanvasFactory = await createIsomorphicCanvasFactory(canvasImport);
  await definePDFJSModule(() => import("pdfjs-dist/legacy/build/pdf.mjs"));
  const manifest = [];
  for (const name of (await readdir(input)).filter((name) => /\.pdf$/iu.test(name)).sort()) {
    const pdf = await getDocumentProxy(new Uint8Array(await readFile(path.join(input, name))), {
      CanvasFactory,
    });
    try {
      for (let number = 1; number <= pdf.numPages; number++) {
        const page = await pdf.getPage(number);
        const viewport = page.getViewport({ scale: 1 });
        const file: string = `${manifest.length.toString().padStart(3, "0")}.png`;
        const bytes = await renderPageAsImage(pdf, number, {
          scale: 2400 / Math.max(viewport.width, viewport.height),
          canvasImport,
        });
        await writeFile(path.join(output, file), new Uint8Array(bytes));
        manifest.push({ name, page: number, file });
      }
    } finally {
      await pdf.loadingTask.destroy();
    }
  }
  await writeFile(path.join(output, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(`Rendered ${manifest.length} pages locally.`);
} else {
  const entries: Array<{
    name: string;
    page: number;
    words: Array<{ text: string; x: number; y: number; height: number }>;
    milliseconds: number;
  }> = JSON.parse(await readFile(input, "utf8"));
  const documents = new Map<string, typeof entries>();
  for (const entry of entries) {
    const pages = documents.get(entry.name) ?? [];
    pages.push(entry);
    documents.set(entry.name, pages);
  }
  const results = [];
  for (const [name, entries] of documents) {
    const pages = entries
      .sort((a, b) => a.page - b.page)
      .map((entry) => arrangeScanWords(entry.words));
    await writeFile(path.join(output, `${name}.txt`), pages.join("\n\f\n"));
    results.push({
      name,
      milliseconds: entries.reduce((sum, entry) => sum + entry.milliseconds, 0),
      documents: groupInvoicePages(pages).map((group) => {
        try {
          const { parsed } = detectAndParseDocument(group.text);
          return {
            pages: group.pageNumbers,
            number: parsed.documentNumber,
            rows: parsed.lineItems.length,
            total: parsed.totalAmount,
            review: parsed.reviewRequired ?? false,
          };
        } catch (error) {
          return {
            pages: group.pageNumbers,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    });
  }
  await writeFile(path.join(output, "results.json"), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
}
