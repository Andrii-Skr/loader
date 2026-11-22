import type { NextAuthConfig } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";

const captured = vi.hoisted(() => ({ config: null as NextAuthConfig | null }));
const findUnique = vi.hoisted(() => vi.fn());

vi.mock("next-auth", () => ({
  default: (config: NextAuthConfig) => {
    captured.config = config;
    return { auth: vi.fn(), handlers: {}, signIn: vi.fn(), signOut: vi.fn() };
  },
}));
vi.mock("@auth/prisma-adapter", () => ({ PrismaAdapter: () => ({}) }));
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique } } }));

import "./auth";

const callbacks = () => {
  if (!captured.config?.callbacks?.jwt || !captured.config.callbacks.session)
    throw new Error("Auth callbacks are missing");
  return captured.config.callbacks;
};

beforeEach(() => {
  findUnique.mockReset();
});

describe("JWT account refresh", () => {
  it("refreshes an existing session role from the account instead of the old token", async () => {
    findUnique.mockResolvedValue({ login: "renamed", role: "OPERATOR" });
    const result = await callbacks().jwt?.({
      token: { id: 4, sub: "4", login: "original", role: "ADMIN" },
    } as never);
    expect(result).toMatchObject({ id: 4, sub: "4", login: "renamed", role: "OPERATOR" });
    expect(findUnique).toHaveBeenCalledWith({
      where: { id: 4 },
      select: { login: true, role: true },
    });
  });

  it("invalidates a token when its account has been deleted", async () => {
    findUnique.mockResolvedValue(null);
    await expect(callbacks().jwt?.({ token: { id: 4, role: "ADMIN" } } as never)).resolves.toEqual(
      {},
    );
  });

  it.each([null, 0, -1, "not-an-id"])(
    "rejects an unusable token ID without reading the database: %s",
    async (id) => {
      await expect(callbacks().jwt?.({ token: { id } } as never)).resolves.toEqual({});
      expect(findUnique).not.toHaveBeenCalled();
    },
  );

  it("does not produce a user session from an invalidated token", async () => {
    const session = { user: { name: "Former administrator" }, expires: "2026-12-01" };
    await expect(callbacks().session?.({ session, token: {} } as never)).resolves.toBeNull();
  });
});
