import { describe, expect, it } from "vitest";
import en from "../../messages/en.json";
import ru from "../../messages/ru.json";
import uk from "../../messages/uk.json";

const keys = (messages: Record<string, unknown>, prefix = ""): string[] =>
  Object.entries(messages).flatMap(([key, value]) => {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    return typeof value === "string" ? [fullKey] : keys(value as Record<string, unknown>, fullKey);
  });

describe("translation catalogue parity", () => {
  it.each([
    ["ru", ru],
    ["uk", uk],
  ] as const)("keeps %s aligned with the English source catalogue", (_locale, messages) => {
    expect(keys(messages).sort()).toEqual(keys(en).sort());
  });
});
