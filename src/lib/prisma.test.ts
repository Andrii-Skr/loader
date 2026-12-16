import { afterEach, describe, expect, it, vi } from "vitest";

class GeneratedPrismaClient {
  expectedPublicationIssue = { findMany: vi.fn() };
}

describe("the Prisma Client cache", () => {
  afterEach(() => {
    vi.doUnmock("@/generated/prisma/client");
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it.each([{}, { client: {}, clientConstructor: class PreviousPrismaClient {} }])(
    "replaces a stale client when the Prisma schema is regenerated",
    async (stale) => {
      vi.stubEnv("NODE_ENV", "development");
      vi.stubGlobal("prisma", stale);
      vi.doMock("@/generated/prisma/client", () => ({ PrismaClient: GeneratedPrismaClient }));

      const { prisma } = await import("./prisma");

      expect(prisma.expectedPublicationIssue.findMany).toBeTypeOf("function");
      expect(globalThis).toHaveProperty("prisma.client", prisma);
    },
  );

  it("reuses the cached client when the generated constructor is the same", async () => {
    const client = new GeneratedPrismaClient();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubGlobal("prisma", { client, clientConstructor: GeneratedPrismaClient });
    vi.doMock("@/generated/prisma/client", () => ({ PrismaClient: GeneratedPrismaClient }));

    const { prisma } = await import("./prisma");

    expect(prisma).toBe(client);
  });
});
