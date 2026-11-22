import { expect, it } from "vitest";
import { isValidRuTaxId } from "./tax-id";

it("checks both supported INN check-digit algorithms without repairing input", () => {
  expect(isValidRuTaxId("1111111117")).toBe(true);
  expect(isValidRuTaxId("1111111111")).toBe(false);
  expect(isValidRuTaxId("500100732259")).toBe(true);
  expect(isValidRuTaxId("500100732258")).toBe(false);
  expect(isValidRuTaxId("500100732159")).toBe(false);
});
it.each(["0000000000", "000000000000", "111111111", "11111111117", "11 11111117", "111111111x"])(
  "rejects the placeholder or malformed INN %s",
  (value) => {
    expect(isValidRuTaxId(value)).toBe(false);
  },
);
