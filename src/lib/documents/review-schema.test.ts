import { readFileSync } from "node:fs";
import { detectAndParseDocument } from "@/lib/pdf/registry";
import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { type DocumentReviewValues, createDocumentReviewSchema } from "./review-schema";

const reviewFixture = (): DocumentReviewValues => ({
  documentId: 1,
  expectedUpdatedAt: "2026-10-30T00:00:00.000Z",
  intent: "confirm",
  documentTypeId: 2,
  contour: "RU",
  documentType: "Счёт",
  documentNumber: "123",
  documentDate: "2026-05-01",
  supplierId: 1,
  recipientId: 2,
  baseAmount: "100",
  vatAmount: "20",
  totalAmount: "120",
  lineItems: [
    {
      id: 10,
      description: "Поставка",
      unitName: "шт",
      quantity: "2",
      unitPrice: "50",
      vatRate: "20",
      lineBaseAmount: "100",
      lineVatAmount: "20",
      lineTotalAmount: "120",
    },
  ],
});
const schema = createDocumentReviewSchema((key) => key);

describe("document review validation", () => {
  const footerVatFixture = (): DocumentReviewValues => {
    const input = reviewFixture();
    input.contour = "UA";
    input.lineItems[0].lineVatAmount = "0";
    input.lineItems[0].lineTotalAmount = "100";
    return input;
  };
  it("accepts UA invoice VAT printed only in the footer", () => {
    expect(schema.safeParse(footerVatFixture()).success).toBe(true);
  });
  it.each(["baseAmount", "totalAmount"] as const)(
    "rejects inconsistent footer-only UA totals: %s",
    (field) => {
      const input = footerVatFixture();
      input[field] = "999";
      expect(schema.safeParse(input).success).toBe(false);
    },
  );
  it.each(["RU", "UA"] as const)("still checks row VAT for tax invoices in %s", (contour) => {
    const input = footerVatFixture();
    input.contour = contour;
    input.documentTypeId = 1;
    expect(schema.safeParse(input).success).toBe(false);
  });
  it("still checks VAT totals when UA invoice rows have explicit VAT", () => {
    const input = reviewFixture();
    input.contour = "UA";
    input.vatAmount = "21";
    input.totalAmount = "121";
    expect(schema.safeParse(input).success).toBe(false);
  });
  it.each(["9001", "9002", "9003", "9004", "9005", "9006"])(
    "confirms unchanged imported UA invoice %s using the stored precision",
    (number) => {
      const text = readFileSync(
        new URL(`../pdf/fixtures/order-invoices/${number}.txt`, import.meta.url),
        "utf8",
      );
      const { parsed } = detectAndParseDocument(text);
      expect(parsed.reviewRequired).toBe(false);
      const money = (value: string) => new Decimal(value).toDecimalPlaces(2).toString();
      const input = footerVatFixture();
      input.baseAmount = parsed.baseAmount ?? "0";
      input.vatAmount = parsed.vatAmount ?? "0";
      input.totalAmount = parsed.totalAmount;
      input.lineItems = parsed.lineItems.map((line, index) => ({
        id: index + 1,
        description: line.description,
        unitName: line.unitName ?? "",
        quantity: line.quantity,
        unitPrice: money(line.unitPrice),
        vatRate: line.vatRate ?? "",
        lineBaseAmount: money(line.lineBaseAmount),
        lineVatAmount: money(line.lineVatAmount),
        lineTotalAmount: money(
          line.lineTotalAmount ??
            new Decimal(line.lineBaseAmount).plus(line.lineVatAmount).toString(),
        ),
      }));
      expect(schema.safeParse(input).success).toBe(true);
    },
  );
  it.each(["draft", "confirm"] as const)(
    "accepts imported percent VAT rates in a %s without changing them",
    (intent) => {
      const input = reviewFixture();
      input.intent = intent;
      input.lineItems[0].vatRate = "22%";
      expect(schema.parse(input).lineItems[0].vatRate).toBe("22%");
    },
  );
  it.each(["", "20", "7,5%", "7.5 %", "100%"])("accepts supported VAT rate %s", (vatRate) => {
    const input = reviewFixture();
    input.lineItems[0].vatRate = vatRate;
    expect(schema.safeParse(input).success).toBe(true);
  });
  it.each(["101%", "-1%", "%22", "22%%", "abc", "22% junk"])(
    "rejects malformed VAT rate %s",
    (vatRate) => {
      const input = reviewFixture();
      input.lineItems[0].vatRate = vatRate;
      expect(schema.safeParse(input).success).toBe(false);
    },
  );
  it("normalizes Russian number formatting without losing precision", () => {
    const input = reviewFixture();
    input.lineItems[0].unitPrice = "1 234,56";
    expect(schema.parse(input).lineItems[0].unitPrice).toBe("1234.56");
  });
  it.each(["2026-02-30", "2025-02-29", "0000-01-01", "2026-13-01"])(
    "rejects invalid date %s",
    (date) => {
      expect(schema.safeParse({ ...reviewFixture(), documentDate: date }).success).toBe(false);
    },
  );
  it.each(["oops", "NaN", "Infinity", "-1", "1.001", "10000000000000"])(
    "rejects invalid money %s without throwing",
    (value) => {
      expect(schema.safeParse({ ...reviewFixture(), totalAmount: value }).success).toBe(false);
    },
  );
  it("permits inconsistent totals in drafts but blocks confirmation", () => {
    const input = reviewFixture();
    input.lineItems[0].lineTotalAmount = "119";
    const result = schema.safeParse(input);
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.map((issue) => issue.message)).toContain("rowTotalsMismatch");
    expect(schema.safeParse({ ...input, intent: "draft" }).success).toBe(true);
  });
  it("requires positive quantity and at least one row to confirm", () => {
    const input = reviewFixture();
    input.lineItems[0].quantity = "0";
    expect(schema.safeParse(input).success).toBe(false);
    expect(schema.safeParse({ ...input, lineItems: [] }).success).toBe(false);
  });
  it("rejects duplicate row IDs even in drafts", () => {
    const input = reviewFixture();
    expect(
      schema.safeParse({
        ...input,
        intent: "draft",
        lineItems: [input.lineItems[0], input.lineItems[0]],
      }).success,
    ).toBe(false);
  });
  it("checks header totals against sums of rows", () => {
    expect(
      schema.safeParse({ ...reviewFixture(), baseAmount: "101", totalAmount: "121" }).success,
    ).toBe(false);
  });
  it.each([
    "description",
    "quantity",
    "unitPrice",
    "lineBaseAmount",
    "lineVatAmount",
    "lineTotalAmount",
  ] as const)(
    "round-trips missing %s in a draft but blocks confirmation without inventing zero",
    (field) => {
      const input = reviewFixture();
      input.lineItems[0][field] = "";
      const draft = schema.parse({ ...input, intent: "draft" });
      expect(draft.lineItems[0][field]).toBe("");
      const result = schema.safeParse(input);
      expect(result.success).toBe(false);
      if (!result.success)
        expect(result.error.issues).toContainEqual(
          expect.objectContaining({ path: ["lineItems", 0, field], message: "required" }),
        );
    },
  );
  it("rejects malformed nonblank numeric cells even in drafts", () => {
    const input = reviewFixture();
    input.intent = "draft";
    input.lineItems[0].unitPrice = "1671?";
    expect(schema.safeParse(input).success).toBe(false);
  });
  it("rejects duplicate draft source keys", () => {
    const input = reviewFixture();
    input.intent = "draft";
    input.lineItems = [1, 2].map(() => ({ ...input.lineItems[0], id: null, draftKey: "source:9" }));
    expect(schema.safeParse(input).success).toBe(false);
  });
});
