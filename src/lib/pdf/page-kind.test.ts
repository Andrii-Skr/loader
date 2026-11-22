import { describe, expect, it } from "vitest";
import { getSupportingVatEvidence } from "./page-kind";

const supporting = `| Счет-фактура № 100 от 2 мая 2031 г.
ИНН/КПП продавца: 1111111117
ИНН/КПП покупателя: 2222222223
Всего к оплате 20,00 X 0,00 20,00`;

describe("supporting VAT evidence", () => {
  it("reads explicit role IDs without requiring KPP", () => {
    expect(getSupportingVatEvidence(supporting)).toMatchObject({
      seller: "1111111117",
      buyer: "2222222223",
      date: "02.05.2031",
      gross: "20.00",
    });
  });

  it("does not accept the digit prefix of a longer opaque role identifier", () => {
    expect(getSupportingVatEvidence(supporting.replace("1111111117", "1111111117А"))).toBeNull();
  });

  it("rejects competing anchored VAT headings before the same parties and footer", () => {
    const mixed = supporting.replace(
      "\nИНН/КПП продавца",
      "\nСчет-фактура № 200 от 2 июня 2031 г.\nИНН/КПП продавца",
    );
    expect(getSupportingVatEvidence(mixed)).toBeNull();
  });

  it("keeps an inline reference distinct from a second heading", () => {
    const referred = `${supporting}\nПримечание к счету: Счет-фактура № 200 от 2 июня 2031 г.`;
    expect(getSupportingVatEvidence(referred)?.date).toBe("02.05.2031");
  });
});
