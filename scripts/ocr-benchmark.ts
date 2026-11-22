import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { extractPdfPageDetails } from "../src/lib/pdf/extract-pdf-text";
import { detectAndParseDocument } from "../src/lib/pdf/registry";
import { groupInvoicePages } from "../src/lib/pdf/split-invoices";

const directory = process.argv[2];
const output = process.argv[3];
if (!directory || !output)
  throw new Error("Usage: tsx scripts/ocr-benchmark.ts <pdf-directory> <output-directory>");
await mkdir(output, { recursive: true });
const records = [];
for (const name of (await readdir(directory)).filter((file) => /\.pdf$/iu.test(file)).sort()) {
  const start = performance.now();
  try {
    const details = await extractPdfPageDetails(
      new Uint8Array(await readFile(path.join(directory, name))),
    );
    const pages = details.map((page) => page.text);
    await writeFile(path.join(output, `${name}.pages.json`), JSON.stringify(details, null, 2));
    await writeFile(path.join(output, `${name}.txt`), pages.join("\n\f\n"));
    const documents = groupInvoicePages(pages, details).map((group) => {
      try {
        const { parsed } = detectAndParseDocument(group.text);
        return {
          pages: group.pageNumbers,
          number: parsed.documentNumber,
          rows: parsed.lineItems.length + (parsed.incompleteLineItems?.length ?? 0),
          completeRows: parsed.lineItems.length,
          incompleteRows: parsed.incompleteLineItems?.length ?? 0,
          review: Boolean(parsed.reviewRequired || group.reviewRequired),
          total: parsed.totalAmount,
        };
      } catch (error) {
        return {
          pages: group.pageNumbers,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });
    const record = {
      name,
      milliseconds: Math.round(performance.now() - start),
      pages: pages.length,
      rendering: details.map((page) => page.rendering ?? null),
      documents,
    };
    records.push(record);
    console.log(JSON.stringify(record));
  } catch (error) {
    const record = {
      name,
      milliseconds: Math.round(performance.now() - start),
      error: error instanceof Error ? error.message : String(error),
    };
    records.push(record);
    console.log(JSON.stringify(record));
  }
  await writeFile(path.join(output, "results.json"), JSON.stringify(records, null, 2));
}
