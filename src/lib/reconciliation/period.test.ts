import { describe, expect, it } from "vitest";
import { parseReconciliationMonthKey } from "./period";

describe("reconciliation month boundaries", () => {
  it.each([
    ["0001-04", "0001-04-01T00:00:00.000Z", "0001-05-01T00:00:00.000Z"],
    ["0099-12", "0099-12-01T00:00:00.000Z", "0100-01-01T00:00:00.000Z"],
    ["2024-02", "2024-02-01T00:00:00.000Z", "2024-03-01T00:00:00.000Z"],
    ["2026-12", "2026-12-01T00:00:00.000Z", "2027-01-01T00:00:00.000Z"],
  ])("keeps the requested calendar year for %s", (key, start, end) => {
    const period = parseReconciliationMonthKey(key);
    expect(period?.start.toISOString()).toBe(start);
    expect(period?.end.toISOString()).toBe(end);
  });

  it.each(["0000-04", "2026-00", "2026-13", "26-04", "2026-4", "2026-04 "])(
    "rejects invalid calendar key %s",
    (key) => expect(parseReconciliationMonthKey(key)).toBeNull(),
  );
});
