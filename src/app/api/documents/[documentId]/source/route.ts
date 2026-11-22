import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { getOcrFileFormat } from "@/lib/files/ocr-file-format";
import { prisma } from "@/lib/prisma";
import { apiRoute } from "@/utils/appRoute";

const inlineContentTypes = { pdf: "application/pdf", png: "image/png", jpeg: "image/jpeg" };
type SourceParams = { documentId: string };

export const runtime = "nodejs";
export const GET: (
  request: NextRequest,
  context: { params: Promise<SourceParams> },
) => Promise<NextResponse> = apiRoute<unknown, SourceParams>(
  async (request, _body, params) => {
    const id = z.coerce.number().int().positive().safeParse(params.documentId);
    if (!id.success) return new NextResponse(null, { status: 404 });
    const document = await prisma.document.findUnique({
      where: { id: id.data },
      select: { sourceFilePath: true, sourceFileName: true },
    });
    if (!document?.sourceFilePath) return new NextResponse(null, { status: 404 });
    try {
      const [root, file] = await Promise.all([
        realpath(path.join(process.cwd(), "storage", "uploads")),
        realpath(document.sourceFilePath),
      ]);
      const relative = path.relative(root, file);
      if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative))
        return new NextResponse(null, { status: 404 });
      const bytes = await readFile(file);
      const format = getOcrFileFormat(bytes);
      const attachment = request.nextUrl.searchParams.get("download") === "1" || format === null;
      return new NextResponse(new Uint8Array(bytes), {
        headers: {
          "Content-Type": format ? inlineContentTypes[format] : "application/octet-stream",
          "Content-Disposition": `${attachment ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(document.sourceFileName)}`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      return new NextResponse(null, { status: 404 });
    }
  },
  { requireAuth: true, roles: ["ADMIN", "OPERATOR"] },
);
