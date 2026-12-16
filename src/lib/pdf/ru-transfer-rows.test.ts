import { describe, expect, it } from "vitest";
import { detectAndParseDocument } from "./registry";

const transfer = `Счет-фактура № 90 Oт 08.12.2031 (1)
Продавец: ООО "Демо-печать" (2)
Адрес: город А
ИНН/КПП продавца: 1111111117/111111111
Покупатель: ООО "Демо-пресса" (6)
Адрес: город Б
ИНН/КППП покупателя: 2222222223/222222222
A 1 1a 16 2 2a 3 4 5 6 7 8 9 10 10a 11 12 12a 13 14
100 Журнал "При 6e3
1 меры 796 шт 40 25.00 1 000.00 акциза 22% 220.00 1220.00
" №2
101 Газета "В 6e3
2 ести 796 шт 20 25.00 500.00 акциза 22% 110.00 610.00
" N3
Всего к оплате (9) 1 500.00 330.00 1 830.00

100 Журнал "Примеры"
2 101 Газета "Городские
вести" №3
Прочие элементы файлов`;

describe("scanned Russian transfer form", () => {
  it("matches supplemental titles to reconciled table rows by code", () => {
    const detected = detectAndParseDocument(transfer);

    expect(detected.documentTypeId).toBe(1);
    expect(detected.parsed).toMatchObject({
      documentNumber: "90",
      documentDate: "08.12.2031",
      recipient: { taxId: "2222222223", kpp: "222222222" },
      totalAmount: "1830.00",
      lineItems: [
        { lineNo: 1, description: 'Журнал "Примеры" №2', lineTotalAmount: "1220.00" },
        { lineNo: 2, description: 'Газета "Городские вести" №3', lineTotalAmount: "610.00" },
      ],
    });
  });

  it("rejects conflicting issue numbers and unmatched totals", () => {
    expect(() => detectAndParseDocument(transfer.replace('вести" №3', 'вести" №4'))).toThrow();
    expect(() => detectAndParseDocument(transfer.replace("1 830.00", "1 930.00"))).toThrow();
  });
});
