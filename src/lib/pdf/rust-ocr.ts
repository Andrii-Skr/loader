import "server-only";

import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

import { ocrPreviewMaxBytes } from "@/lib/documents/ocr-preview";
import { getOcrFileFormat } from "@/lib/files/ocr-file-format";
import assets from "../../../ocr/assets.lock.json";
import { uprightOcrQuads } from "./ocr-page-orientation";
import { recoverRuPaymentReadingOrder } from "./ocr-payment-reading-order";
import { formatPositionedRuPaymentTable } from "./ocr-positioned-payment";
import { formatOcrVatPaymentTable } from "./ocr-vat-payment-table";
import { arrangeScanWords } from "./scan-text";

const timeoutMs = 120_000;
const maxOutputBytes = 16 * 1024 * 1024;

type RustOcrErrorCode = "unsupportedFile" | "ocrUnavailable" | "ocrFailed";

export class RustOcrError extends Error {
  constructor(readonly code: RustOcrErrorCode) {
    super(code);
    this.name = "RustOcrError";
  }
}

export type RustOcrPage = {
  pageNumber: number;
  text: string;
  rawText: string;
  warnings: string[];
};

type Configuration = {
  binary: string;
  modelsDir: string;
  ortLibrary: string;
  path: string | undefined;
};

function configuration(): Configuration {
  const {
    LOADER_OCR_BINARY,
    LOADER_OCR_MODELS_DIR,
    LOADER_OCR_ORT_LIBRARY,
    LOADER_OCR_POPPLER_DIR,
  } = process.env;
  if (LOADER_OCR_POPPLER_DIR !== undefined && !isAbsolute(LOADER_OCR_POPPLER_DIR))
    throw new RustOcrError("ocrUnavailable");
  const popplerDir =
    LOADER_OCR_POPPLER_DIR ??
    (process.env.NODE_ENV === "development" ? resolve("tmp/ocr-assets/bin") : undefined);
  const path = popplerDir
    ? [popplerDir, process.env.PATH].filter(Boolean).join(delimiter)
    : process.env.PATH;
  if (
    [LOADER_OCR_BINARY, LOADER_OCR_MODELS_DIR, LOADER_OCR_ORT_LIBRARY].every(
      (path) => path === undefined,
    )
  ) {
    if (
      process.env.NODE_ENV !== "development" ||
      process.platform !== "darwin" ||
      process.arch !== "arm64"
    )
      throw new RustOcrError("ocrUnavailable");
    return {
      binary: resolve("ocr/target/release/loader-ocr"),
      modelsDir: resolve("tmp/ocr-assets/models"),
      ortLibrary: resolve("tmp/ocr-assets/runtime", assets.runtime.library),
      path,
    };
  }
  if (
    !LOADER_OCR_BINARY?.trim() ||
    !LOADER_OCR_MODELS_DIR?.trim() ||
    !LOADER_OCR_ORT_LIBRARY?.trim()
  )
    throw new RustOcrError("ocrUnavailable");
  return {
    binary: resolve(LOADER_OCR_BINARY),
    modelsDir: resolve(LOADER_OCR_MODELS_DIR),
    ortLibrary: resolve(LOADER_OCR_ORT_LIBRARY),
    path,
  };
}

function recognizeFile(config: Configuration, directory: string, input: string): Promise<Buffer> {
  return new Promise((resolveOutput, reject) => {
    const separateGroup = process.platform !== "win32";
    const child = spawn(
      config.binary,
      [
        "recognize",
        input,
        "--models-dir",
        config.modelsDir,
        "--ort-library",
        config.ortLibrary,
        "--format",
        "json",
      ],
      {
        cwd: directory,
        detached: separateGroup,
        env: { PATH: config.path, LC_ALL: "C", NODE_ENV: process.env.NODE_ENV },
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    const output: Buffer[] = [];
    let bytes = 0;
    let failure: RustOcrErrorCode | undefined;
    const stop = () => {
      if (failure) return;
      failure = "ocrFailed";
      // Poppler runs as a child of the Rust CLI. Stop that process group on limits.
      if (separateGroup && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // A process can finish before the signal arrives.
        }
      }
      child.kill("SIGKILL");
    };
    const deadline = setTimeout(stop, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > maxOutputBytes) stop();
      else output.push(chunk);
    });
    child.stdout.once("error", stop);
    child.once("error", (error: NodeJS.ErrnoException) => {
      failure ??= ["ENOENT", "ENOTDIR", "EACCES", "ENOEXEC"].includes(error.code ?? "")
        ? "ocrUnavailable"
        : "ocrFailed";
    });
    child.once("close", (code) => {
      clearTimeout(deadline);
      if (failure || code !== 0)
        reject(new RustOcrError(failure ?? (code === 2 ? "ocrUnavailable" : "ocrFailed")));
      else resolveOutput(Buffer.concat(output, bytes));
    });
  });
}

const point = z.tuple([z.number().finite().nonnegative(), z.number().finite().nonnegative()]);
const rasterDimension = z.number().int().min(1).max(8192);
const cliSchema = z.object({
  schemaVersion: z.literal(1),
  models: z.object({
    detector: z.string().min(1),
    recognizer: z.string().min(1),
    orientation: z.string().min(1),
    headerRecognizer: z.string().min(1).optional(),
  }),
  pages: z
    .array(
      z.object({
        pageNumber: z.number().int().positive(),
        width: rasterDimension,
        height: rasterDimension,
        text: z.string(),
        warnings: z.array(z.string().min(1)),
        lines: z.array(
          z.object({
            text: z.string().refine((value) => value.trim().length > 0),
            confidence: z.number().finite().min(0).max(1),
            quad: z.tuple([point, point, point, point]),
          }),
        ),
      }),
    )
    .min(1)
    .max(100),
});

function parsePages(output: Buffer, singlePage: boolean): RustOcrPage[] {
  const { pages } = cliSchema.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(output)),
  );
  if (singlePage && pages.length !== 1) throw new RustOcrError("ocrFailed");
  return pages.map(({ pageNumber, width, height, text: rawText, lines, warnings }, index) => {
    if (
      pageNumber !== index + 1 ||
      width * height > 20_000_000 ||
      rawText !== lines.map((line) => line.text).join("\n")
    )
      throw new RustOcrError("ocrFailed");
    for (const { quad } of lines) {
      const area = quad.reduce((sum, [x, y], corner) => {
        const [nextX, nextY] = quad[(corner + 1) % quad.length];
        return sum + x * nextY - nextX * y;
      }, 0);
      if (area <= 0 || quad.some(([x, y]) => x >= width || y >= height))
        throw new RustOcrError("ocrFailed");
    }
    const quads = uprightOcrQuads(lines);
    const text = arrangeScanWords(
      lines.map((line, lineIndex) => {
        const xs = quads[lineIndex].map(([x]) => x);
        const ys = quads[lineIndex].map(([, y]) => y);
        const y = Math.min(...ys);
        return { text: line.text, x: Math.min(...xs), y, height: Math.max(1, Math.max(...ys) - y) };
      }),
    );
    return {
      pageNumber,
      text:
        formatOcrVatPaymentTable(lines) ??
        formatPositionedRuPaymentTable(lines, text) ??
        recoverRuPaymentReadingOrder(text, lines),
      rawText,
      warnings,
    };
  });
}

export async function recognizeRustOcr(file: File): Promise<RustOcrPage[]> {
  if (file.size < 1 || file.size > ocrPreviewMaxBytes) throw new RustOcrError("unsupportedFile");
  let directory: string | undefined;
  let result: { pages: RustOcrPage[] } | { error: RustOcrError };
  try {
    const bytes = Buffer.from(await file.arrayBuffer());
    const format = getOcrFileFormat(bytes);
    if (bytes.length > ocrPreviewMaxBytes || !format) throw new RustOcrError("unsupportedFile");
    const config = configuration();
    directory = await mkdtemp(join(tmpdir(), "loader-rust-ocr-"));
    const input = join(directory, "input");
    await writeFile(input, bytes, { flag: "wx", mode: 0o600 });
    result = { pages: parsePages(await recognizeFile(config, directory, input), format !== "pdf") };
  } catch (error) {
    result = { error: error instanceof RustOcrError ? error : new RustOcrError("ocrFailed") };
  }
  if (directory) {
    try {
      await rm(directory, { recursive: true, force: true, maxRetries: 2 });
    } catch {
      if ("pages" in result) result = { error: new RustOcrError("ocrFailed") };
    }
  }
  if ("error" in result) throw result.error;
  return result.pages;
}
