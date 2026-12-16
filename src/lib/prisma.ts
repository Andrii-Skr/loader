import { PrismaPg } from "@prisma/adapter-pg";

import { PrismaClient } from "@/generated/prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma: { client: PrismaClient; clientConstructor: typeof PrismaClient } | undefined;
};

const cached = globalForPrisma.prisma;
// A hot-reloaded generated client can expose a different schema from the cached instance.
export const prisma =
  cached?.clientConstructor === PrismaClient
    ? cached.client
    : new PrismaClient({
        adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? "" }),
        log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
      });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = { client: prisma, clientConstructor: PrismaClient };
}
