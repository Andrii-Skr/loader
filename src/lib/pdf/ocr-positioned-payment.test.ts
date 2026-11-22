import { describe, expect, it } from "vitest";
import { formatPositionedRuPaymentTable } from "./ocr-positioned-payment";
import type { OcrRegion } from "./ocr-reading-order";

function region(text: string, x: number, y: number, width: number): OcrRegion {
  return {
    text,
    confidence: 0.98,
    quad: [
      [x, y - 8],
      [x + width, y - 8],
      [x + width, y + 8],
      [x, y + 8],
    ],
  };
}

const headings = [
  region("№o$", 20, 103, 28),
  region("Наименование", 92, 98, 95),
  region("товара", 105, 111, 50),
  region("Единица", 233, 92, 45),
  region("Коли-", 315, 101, 35),
  region("чество", 315, 113, 40),
  region("Цена", 395, 102, 38),
  region("Сумма", 474, 102, 45),
];
const detail = [
  region("1", 30, 148, 12),
  region("Печать журнала № 5", 49, 148, 157),
  region("WT", 244, 148, 24),
  region("14,00", 394, 148, 51),
  region("28,00", 473, 148, 57),
  region("2 Печать каталога", 31, 177, 165),
  region("подписных изданий", 50, 195, 158),
  region("шт", 246, 195, 22),
  region("10", 322, 195, 20),
  region("15-55", 393, 195, 53),
  region("155-50", 471, 195, 61),
  region("Итого:", 398, 227, 36),
];
const caption = "№o$ Наименование Единица Коли-\nтовара чество Цена Сумма";
const trailer = "Итого: ?\nВсего наименований 2\nДополнительные сведения";
const baseline = [
  "   Служебная строка перед таблицей",
  caption,
  "Печать журнала № 5 WT 14,00 28,00\n1",
  "2 Печать каталога\nподписных изданий шт 10 15-55 155-50",
  trailer,
].join("\n");

describe("formatPositionedRuPaymentTable", () => {
  it("keeps physical columns, a missing quantity and wrapped item text without a readable subtotal", () => {
    const text = formatPositionedRuPaymentTable([...headings, ...detail], baseline);
    expect(text).toBe(
      [
        "   Служебная строка перед таблицей",
        "№ Наименование товара Единица измерения Количество Цена Сумма",
        "1\tПечать журнала № 5\tWT\t\t14,00\t28,00",
        "2\tПечать каталога подписных изданий\tшт\t10\t15-55\t155-50",
        trailer,
      ].join("\n"),
    );
  });

  it("keeps an unreadable ordinal empty when the printed count proves its position", () => {
    const regions = [
      ...headings,
      ...detail.filter((word) => word.text !== "1"),
      region("2", 325, 148, 20),
    ];
    const first = formatPositionedRuPaymentTable(regions, baseline);
    expect(first?.split("\n")[2]).toBe("\tПечать журнала № 5\tWT\t2\t14,00\t28,00");
    expect(
      formatPositionedRuPaymentTable(regions, baseline.replace("Всего наименований 2\n", "")),
    ).toBeNull();
    expect(
      formatPositionedRuPaymentTable(
        regions,
        baseline.replace("Всего наименований 2", "Всего наименований 3"),
      ),
    ).toBeNull();
  });

  it("preserves disciplined inputs and forms with additional fiscal columns", () => {
    const aligned = [
      caption,
      "1 Печать журнала № 5 WT 14,00 28,00",
      "2 Печать каталога подписных изданий шт 10 15-55 155-50",
      trailer,
    ].join("\n");
    expect(formatPositionedRuPaymentTable([...headings, ...detail], aligned)).toBeNull();
    expect(
      formatPositionedRuPaymentTable(
        [...headings, region("Скидка", 448, 100, 39), ...detail],
        baseline.replace("Цена Сумма", "Цена Скидка Сумма"),
      ),
    ).toBeNull();
  });

  it("recognizes a shared quantity and unit heading without moving the money columns", () => {
    const regions = [
      region("№", 20, 101, 28),
      region("Товары (работы, услуги)", 90, 101, 128),
      region("Кол-во Ед.", 238, 101, 111),
      region("Цена", 395, 101, 38),
      region("Сумма", 474, 101, 45),
      region("1", 30, 149, 12),
      region("Печать журнала", 48, 149, 160),
      region("2шт", 258, 149, 52),
      region("14,00", 394, 149, 51),
      region("28,00", 473, 149, 57),
      region("Итого:", 398, 200, 36),
    ];
    const text = formatPositionedRuPaymentTable(
      regions,
      [
        "№ Товары (работы, услуги) Кол-во Ед. Цена Сумма",
        "Печать журнала 2шт 14,00 28,00",
        "1",
        "Итого:",
      ].join("\n"),
    );
    expect(text?.split("\n")[1]).toBe("1\tПечать журнала\tшт\t2\t14,00\t28,00");
  });

  it("keeps a physically corroborated row whose item name is unreadable", () => {
    const regions = [...headings, ...detail.filter((word) => word.text !== "Печать журнала № 5")];
    const text = formatPositionedRuPaymentTable(
      regions,
      baseline.replace("Печать журнала № 5 WT 14,00 28,00\n1", "1 WT 14,00 28,00"),
    );
    expect(text?.split("\n")[2]).toBe("1\t\tWT\t\t14,00\t28,00");
  });
});
