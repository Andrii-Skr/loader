import { describe, expect, it } from "vitest";
import {
  hasTaxConflict,
  matchParty,
  partyNameKey,
  partyTaxRelation,
  sourceTaxId,
} from "./matching";
const demo = { id: 5, name: "Демо", taxId: "222222222222" };
const other = { id: 6, name: "Other", taxId: "123456789012" };
const party = (name: string, taxId: string | null = null, kpp: string | null = null) => ({
  name,
  taxId,
  kpp,
});
describe("counterparty identity", () => {
  it("normalizes legal prefixes, quote styles and spacing", () => {
    expect(partyNameKey('Товариство з обмеженою відповідальністю "Видавництво"Демо"')).toBe("демо");
    expect(partyNameKey("«Демо»")).toBe("демо");
  });
  it("prefers a tax ID over a misleading name or alias", () => {
    expect(
      matchParty({
        party: party("Other", demo.taxId),
        contour: "UA",
        options: [demo, other],
        alias: other,
      }),
    ).toEqual(demo);
  });
  it("requires confirmation for an unknown tax ID even with an exact name", () => {
    expect(
      matchParty({ party: party("Демо", "000000000000"), contour: "UA", options: [demo] }),
    ).toBeNull();
  });
  it("rejects an alias with conflicting real tax details", () => {
    expect(
      matchParty({
        party: party("Alias", "000000000000"),
        contour: "UA",
        options: [demo],
        alias: demo,
      }),
    ).toBeNull();
  });
  it("matches a known name without tax details but never a fuzzy name", () => {
    expect(matchParty({ party: party('"Демо"'), contour: "UA", options: [demo] })).toEqual(demo);
    expect(matchParty({ party: party("Демоа"), contour: "UA", options: [demo] })).toBeNull();
  });
  it("does not guess between two identical canonical names", () => {
    expect(
      matchParty({
        party: party("Демо"),
        contour: "UA",
        options: [demo, { ...other, name: "Демо" }],
      }),
    ).toBeNull();
  });
  it("distinguishes Russian branches by KPP", () => {
    const branch = { ...demo, taxId: "7707083893/770101001" };
    expect(
      matchParty({
        party: party("Демо", "7707083893", "770101001"),
        contour: "RU",
        options: [branch],
      }),
    ).toEqual(branch);
    expect(
      matchParty({
        party: party("Демо", "7707083893", "770101002"),
        contour: "RU",
        options: [branch],
      }),
    ).toBeNull();
  });

  it("allows missing branch evidence only for explicit same-INN selection", () => {
    const inn = "1111111117";
    const kpp = "111101001";
    const full = `${inn}/${kpp}`;
    const legacy = { ...demo, taxId: inn, kpp: null };
    expect(partyTaxRelation(full, legacy, "RU")).toBe("promote");
    expect(partyTaxRelation(full, { ...legacy, kpp }, "RU")).toBe("promote");
    expect(partyTaxRelation(full, { ...legacy, kpp: "111102001" }, "RU")).toBe("conflict");
    expect(partyTaxRelation(full, { taxId: "2222222223" }, "RU")).toBe("conflict");
    expect(partyTaxRelation(full, { taxId: full, kpp: "111102001" }, "RU")).toBe("conflict");
    expect(partyTaxRelation(inn, { taxId: full }, "RU")).toBe("compatible");
    expect(partyTaxRelation(full, legacy, "UA")).toBe("conflict");
    expect(hasTaxConflict(full, legacy.taxId)).toBe(true);
    expect(
      matchParty({ party: party(legacy.name, inn, kpp), contour: "RU", options: [legacy] }),
    ).toBeNull();
    expect(
      matchParty({ party: party(legacy.name, inn), contour: "RU", options: [{ ...legacy, kpp }] }),
    ).toBeNull();
  });

  it("does not trust a checksum-invalid Russian INN as a canonical identifier", () => {
    expect(sourceTaxId(party("OCR seller", "2630034788", "263001001"), "RU")).toBeNull();
    expect(sourceTaxId(party("Seller", "2630034789", "263001001"), "RU")).toBe(
      "2630034789/263001001",
    );
    // Ukrainian identifiers follow their own existing contour semantics.
    expect(sourceTaxId(party("Seller", "2630034788"), "UA")).toBe("2630034788");
  });

  it("requires confirmation for corrupted RU identifiers despite matching a name, alias or legacy bad ID", () => {
    const legacy = { id: 8, name: "Демо", taxId: "2630034788" };
    expect(
      matchParty({
        party: party("Демо", "2630034788"),
        contour: "RU",
        options: [demo, legacy],
        alias: demo,
      }),
    ).toBeNull();
    expect(matchParty({ party: party("Демо"), contour: "RU", options: [demo] })).toEqual(demo);
  });
  it("uses one known name on a scan with an unreadable INN and retains readable branch evidence", () => {
    const edition = { id: 10, name: "ООО «Семейная пресса»", taxId: "7707083893/770101001" };
    const scan = party('Семейная пресса" о00', "7707083894", "770101001");
    expect(matchParty({ party: scan, contour: "RU", options: [edition], scanned: true })).toEqual(
      edition,
    );
    expect(
      matchParty({
        party: { ...scan, kpp: "770101002" },
        contour: "RU",
        options: [edition],
        scanned: true,
      }),
    ).toBeNull();
    expect(
      matchParty({
        party: { ...scan, kpp: null },
        contour: "RU",
        options: [edition, { ...edition, id: 11, taxId: "7707083893/770101002" }],
        scanned: true,
      }),
    ).toBeNull();
    expect(
      matchParty({
        party: { ...scan, taxId: "2630034789" },
        contour: "RU",
        options: [edition],
        scanned: true,
      }),
    ).toBeNull();
  });
});
