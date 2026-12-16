import { beforeEach, describe, expect, it, vi } from "vitest";
import { enrichScannedPublications } from "./scanned-publications";
import type { ParsedIncompleteLineItem } from "./types";

const catalogue = vi.hoisted(() => ({
  listExternalEditionsForOcr: vi.fn(),
  findExternalIssuesForOcr: vi.fn(),
}));
vi.mock("@/lib/publication-mappings/external-repository", () => catalogue);

const description = "Заказ 2026-01123, Журнал периодич. Лучшие детские кросворды NО7-26";
const row: ParsedIncompleteLineItem = {
  lineNo: 1,
  description,
  rawRowText: description,
  quantity: "1",
  unitName: "шт",
  unitPrice: null,
  vatRate: null,
  lineBaseAmount: null,
  lineVatAmount: null,
  lineTotalAmount: null,
};
const invoice = {
  documentDate: "15.07.2026",
  lineItems: [],
  incompleteLineItems: [row],
};

describe("OCR edition matching", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    catalogue.listExternalEditionsForOcr.mockResolvedValue([
      { id: 12, name: "Лучшие детские кроссворды" },
      { id: 20, name: "Лучшие японские кроссворды" },
    ]);
    catalogue.findExternalIssuesForOcr.mockResolvedValue([
      { editionId: 12, id: 125, number: "07-26" },
    ]);
  });

  it("uses the canonical title and the matching issue from the same edition", async () => {
    const result = await enrichScannedPublications(invoice, "RU");
    expect(result.incompleteLineItems[0]).toMatchObject({
      description: "Заказ 2026-01123, Лучшие детские кроссворды №07-26",
      rawRowText: description,
      unitPrice: null,
    });
    expect(catalogue.findExternalIssuesForOcr).toHaveBeenCalledWith(
      expect.arrayContaining([{ editionId: 12, number: "07-26" }]),
    );
  });

  it("keeps a first issue unqualified at year-end even when the old issue is in receipts", async () => {
    catalogue.findExternalIssuesForOcr.mockResolvedValue([
      { editionId: 12, id: 101, number: "01-26" },
    ]);

    const result = await enrichScannedPublications(
      {
        ...invoice,
        documentDate: "20.12.2026",
        incompleteLineItems: [{ ...row, description: "Лучшие детские кроссворды №1" }],
      },
      "RU",
    );

    expect(result.incompleteLineItems[0].description).toBe("Лучшие детские кроссворды №1");
    expect(catalogue.findExternalIssuesForOcr).toHaveBeenCalledWith([
      { editionId: 12, number: "1" },
    ]);
  });

  it("leaves a dubious issue under review if no catalogue pair confirms the reading", async () => {
    catalogue.findExternalIssuesForOcr.mockResolvedValue([
      { editionId: 20, id: 125, number: "07-26" },
    ]);
    const result = await enrichScannedPublications(invoice, "RU");
    expect(result.incompleteLineItems[0].description).toContain("№О7-26");
  });

  it("keeps the source row through catalogue ambiguity and an unavailable connection", async () => {
    catalogue.listExternalEditionsForOcr.mockResolvedValueOnce([
      { id: 12, name: "Лучшие детские кроссворды" },
      { id: 13, name: "Лучшие детские кроссворды" },
    ]);
    catalogue.listExternalEditionsForOcr.mockRejectedValueOnce(new Error("offline"));
    expect(await enrichScannedPublications(invoice, "RU")).toBe(invoice);
    expect(await enrichScannedPublications(invoice, "RU")).toBe(invoice);
  });
});
