import path from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  findUnique: vi.fn(),
  realpath: vi.fn(),
  readFile: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: mocks.auth }));
vi.mock("@/lib/prisma", () => ({ prisma: { document: { findUnique: mocks.findUnique } } }));
vi.mock("node:fs/promises", () => ({ realpath: mocks.realpath, readFile: mocks.readFile }));
import { GET } from "./route";
const request = (query = "") =>
  GET(new NextRequest(`http://localhost/api/documents/1/source${query}`), {
    params: Promise.resolve({ documentId: "1" }),
  });

describe("private document source", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.auth.mockResolvedValue({ user: { id: 1, role: "OPERATOR" } });
    mocks.findUnique.mockResolvedValue({
      sourceFilePath: "/source.pdf",
      sourceFileName: "Счёт.pdf",
    });
    mocks.realpath.mockImplementation(async (file) =>
      file === "/source.pdf" ? path.join(process.cwd(), "storage/uploads/source.pdf") : file,
    );
    mocks.readFile.mockResolvedValue(Buffer.from("%PDF-1.7 test"));
  });
  it("requires authentication before reading files or database", async () => {
    mocks.auth.mockResolvedValue(null);
    expect((await request()).status).toBe(401);
    expect(mocks.findUnique).not.toHaveBeenCalled();
    expect(mocks.readFile).not.toHaveBeenCalled();
  });
  it("serves PDFs inline with private caching", async () => {
    const response = await request();
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    expect(response.headers.get("Content-Disposition")).toContain("inline; filename*=UTF-8''");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.text()).toBe("%PDF-1.7 test");
  });
  it("rejects files and symlinks resolving outside uploads", async () => {
    mocks.realpath.mockImplementation(async (file) =>
      file === "/source.pdf" ? "/private/file.pdf" : file,
    );
    expect((await request()).status).toBe(404);
    expect(mocks.readFile).not.toHaveBeenCalled();
  });
  it.each([
    ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
    ["image/jpeg", [0xff, 0xd8, 0xff, 0xe0]],
  ])("serves %s inline using file bytes and supports a forced download", async (type, bytes) => {
    mocks.readFile.mockResolvedValue(Buffer.from(bytes));
    const response = await request();
    expect(response.headers.get("Content-Type")).toBe(type);
    expect(response.headers.get("Content-Disposition")).toContain("inline;");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect((await request("?download=1")).headers.get("Content-Disposition")).toContain(
      "attachment;",
    );
  });
  it("sends unrecognized formats as downloads", async () => {
    mocks.readFile.mockResolvedValue(Buffer.from("spreadsheet"));
    const response = await request();
    expect(response.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(response.headers.get("Content-Disposition")).toContain("attachment;");
  });
});
