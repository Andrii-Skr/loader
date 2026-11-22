import { AuthError } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => vi.fn());
const signIn = vi.hoisted(() => vi.fn());
const signOut = vi.hoisted(() => vi.fn());

vi.mock("@/auth", () => ({ auth, signIn, signOut }));
vi.mock("next-auth", () => ({ AuthError: class AuthError extends Error {} }));

import { loginWithCredentials, logout } from "./auth";

const credentials = { login: "operator", password: "password-123" };

beforeEach(() => {
  vi.resetAllMocks();
  auth.mockResolvedValue(null);
});

describe("loginWithCredentials", () => {
  it.each(["ru", "uk", "en"] as const)(
    "redirects a valid login to the %s dashboard",
    async (locale) => {
      await expect(loginWithCredentials(locale, credentials)).resolves.toEqual({ errorKey: null });
      expect(signIn).toHaveBeenCalledWith("credentials", {
        ...credentials,
        redirectTo: `/${locale}/dashboard`,
      });
    },
  );

  it.each([
    { login: "ab", password: credentials.password },
    { login: credentials.login, password: "short" },
    { login: credentials.login, password: "a".repeat(17) },
  ])("rejects invalid credentials before calling the provider: %j", async (values) => {
    await expect(loginWithCredentials("ru", values)).resolves.toEqual({ errorKey: "invalidInput" });
    expect(signIn).not.toHaveBeenCalled();
  });

  it("reports an authentication failure as invalid credentials", async () => {
    signIn.mockRejectedValue(new AuthError("Credentials rejected"));
    await expect(loginWithCredentials("ru", credentials)).resolves.toEqual({
      errorKey: "invalidCredentials",
    });
  });

  it("preserves Next.js redirect exceptions after a successful sign-in", async () => {
    const redirect = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;/ru/dashboard;303;",
    });
    signIn.mockRejectedValue(redirect);
    await expect(loginWithCredentials("ru", credentials)).rejects.toBe(redirect);
  });

  it("propagates unexpected provider failures", async () => {
    const failure = new Error("Database unavailable");
    signIn.mockRejectedValue(failure);
    await expect(loginWithCredentials("ru", credentials)).rejects.toBe(failure);
  });
});

describe("logout", () => {
  it.each(["ru", "uk", "en"] as const)("signs out to the %s login page", async (locale) => {
    await logout(locale);
    expect(signOut).toHaveBeenCalledWith({ redirectTo: `/${locale}/login` });
  });

  it.each(["fr", "//example.com", "../en", "", null])(
    "rejects an invalid runtime locale before signing out: %s",
    async (locale) => {
      await expect(logout(locale as never)).rejects.toThrow();
      expect(signOut).not.toHaveBeenCalled();
    },
  );

  it("preserves the sign-out redirect exception", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    signOut.mockRejectedValue(redirect);
    await expect(logout("uk")).rejects.toBe(redirect);
  });
});
