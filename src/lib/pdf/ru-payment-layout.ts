import { hasConsistentPrintedAmount } from "./printed-amount";
import { parseOcrCellValue } from "./scan-layout";
import { normalizeMoney, normalizeSpaces } from "./shared";
import { isValidRuTaxId } from "./tax-id";
import type { ParsedParty } from "./types";

const RU_PAYMENT_MONEY = String.raw`(?:\d{1,3}(?: \d{3}){1,5}|\d{1,18})[,.]\d{2}`;

const sellerLabel = /^Поставщик(?=\s|:|$)\s*:?\s*/iu;
const buyerLabel = /^Покупатель(?=\s|:|$)\s*:?\s*/iu;
const endParty = /^(?:Основание|Валюта|Грузополучатель|Грузоотправитель)\s*:/iu;
const taxLabel = /(?<![\p{L}\d])ИНН\s*(\/\s*КПП)?\s*:?\s*/iu;
const branchLabel = /^[\s,;]*КПП\s*:?\s*(\d{9})(?![\p{L}\d])/iu;
const roleAlias = /\((?:Исполнитель|Заказчик)\)\s*:?\s*/giu;
const descriptionLabel =
  /(?:^|\s)(?:Товар(?:ы)?(?:\s*\(работы,\s*услуги\))?|Наименование товара)(?=\s|$)/iu;
const quantityLabel = /(?:^|\s)(?:Кол\s*[-–]\s*во|Количество)(?=\s|Е[дd]\.|$)/iu;
const codeLabel = /(?:^|\s)(?:Код|Артикул)(?=\s|$)/iu;
const amountLabel = /(?:^|\s)[сc][уy][мm][мm][аa](?=[\s,]|$)/iu;
const priceLabel = /(?:^|\s)Цена(?=[\s.,:]|$)/iu;
const unitLabel = /(?:^|\s|во)Е[дd]\.?(?=\s|$)/iu;
const ordinalLabel = /^(?:№[oо]*|N[oоeеº°]?|М[оo])(?=\s|$)/iu;
const subtotalPattern = new RegExp(`^Итого\\s*:\\s*(${RU_PAYMENT_MONEY})(?![\\d,.])`, "iu");
const duePattern = new RegExp(
  `^(?:Всего\\s+к\\s+оплате|Итого\\s+с\\s+НДС)\\s*:\\s*(${RU_PAYMENT_MONEY})(?![\\d,.])`,
  "iu",
);
const countPattern = /^Всего наименований\s+(\d{1,3})(?=[,\s]|$)/iu;
const countDuePattern = new RegExp(`(?:^|\\s)на сумму\\s+(${RU_PAYMENT_MONEY})(?![\\d,.])`, "iu");
const noTax = /^(?:Без\s+(?:налога\s*\(НДС\)|НДС)|НДС\s+не\s+облагается)\s*:?\s*[-—]?$/iu;
const taxHeading = /^(В\s+том\s+числе|В\s*т\.\s*ч\.|Сумма)\s*:?\s*НДС\s*:?\s*/iu;
const damagedTaxHeading = /^В\s*т\.\s*[\p{L}\d]\.\s*НДС\s*:/iu;
const rateAndMoney = new RegExp(
  `^(?:\\(\\s*(\\d+(?:[,.]\\d+)?)\\s*%\\s*\\)|(?:(\\d+(?:[,.]\\d+)?)\\s*%))?\\s*:?\\s*(${RU_PAYMENT_MONEY})(?![\\d,.])`,
  "u",
);
const quantityValue = String.raw`(?:\d{1,3}(?: \d{3}){1,3}|\d{1,12})(?:[,.]\d{1,3})?`;
const unitValue = String.raw`\p{L}[\p{L}\d./²³-]{0,11}`;
const literalQuantity = new RegExp(`^${quantityValue}$`, "u");
const quantityAndUnit = new RegExp(`^(${quantityValue})\\s*(${unitValue})?$`, "u");
const trailingUnit = new RegExp(`^(.+?) (${unitValue})$`, "u");
const commonUnit = /^(?:шт|экз|усл|упак|компл|бут|рул|ед|кг|час|набор)\.?$/iu;
const lastMoney = new RegExp(`^(${RU_PAYMENT_MONEY})$`, "u");
const priceAndAmount = new RegExp(`^(${RU_PAYMENT_MONEY}) (${RU_PAYMENT_MONEY})$`, "u");
const priceCountAndAmount = new RegExp(
  `^(${RU_PAYMENT_MONEY}) (${quantityValue}) (${RU_PAYMENT_MONEY})$`,
  "u",
);
const rowStart = /^[|\[]?\s*([1-9]\d{0,2})\s+(.+)$/u;
const attachedRowStart = /^[|\[]?\s*([1-9]\d{0,2})(?=\p{L})(.+)$/u;
const stockCode = /^(?=[\p{L}\d._/-]*\d)([\p{L}\d][\p{L}\d._/-]{2,23})\s+(?=\p{L})/u;

type TableHeader = {
  hasCode: boolean;
  hasPrice: boolean;
  hasUnit: boolean;
  quantityFirst: boolean;
};
type Vat = { amount: string; rate: string | null; included: boolean };
type Row = {
  lineNo: number;
  sourceLineNo: number;
  code: string | null;
  description: string;
  quantity: string | null;
  unitName: string | null;
  unitPrice: string | null;
  amount: string | null;
  raw: string;
};
type RowCells = {
  prefix: string;
  price: string | null;
  amount: string | null;
  count: string | null;
  unitName: string | null;
  continuation: string[];
};
type RequiredRowCells = RowCells & { price: string; amount: string; count: string };

const tableCaption = (text: string) => normalizeSpaces(text.replace(/[|\[\]_$]/gu, " "));

const parseTableHeader = (raw: string): TableHeader | null => {
  const text = tableCaption(raw);
  const description = descriptionLabel.exec(text);
  const quantity = quantityLabel.exec(text);
  const amount = amountLabel.exec(text);
  const price = priceLabel.exec(text);
  const hasCode = codeLabel.test(text);
  if (!description || !quantity || !amount || (!ordinalLabel.test(text) && !hasCode)) return null;
  return {
    hasCode,
    hasPrice: Boolean(price),
    hasUnit: unitLabel.test(text),
    quantityFirst: !price || quantity.index < price.index,
  };
};

const trimRole = (text: string) =>
  normalizeSpaces(text.replace(roleAlias, " ")).replace(/^[,;:| ]+|[,;:| ]+$/gu, "");

const roleNameBeforeAddress = (text: string) => {
  const name = trimRole(text);
  const address = [
    ...name.matchAll(
      /"[^"]*"|«[^»]*»|,\s*(?=\d{6}(?!\d)|(?:Российская Федерация|Россия|РФ)(?=\s|,|$)|г\.)/giu,
    ),
  ].find((part) => part[0].startsWith(","));
  if (address) return name.slice(0, address.index).trimEnd();
  return /^(?:"[^"]*"|«[^»]*»|[^,"«])*/u.exec(name)?.[0].trimEnd() ?? "";
};

const partyName = (beforeId: string, afterId: string, taxId: string | null) => {
  const name = trimRole(beforeId) || roleNameBeforeAddress(afterId);
  // The alphabetic form before a quoted entity may contain OCR zeros.
  return taxId && isValidRuTaxId(taxId) ? name.replace(/^[оo0]{3}(?=\s+["«])/iu, "ООО") : name;
};

const parseRole = (block: string): ParsedParty => {
  const label = taxLabel.exec(block);
  if (!label) return { name: roleNameBeforeAddress(block), taxId: null, kpp: null };
  const afterLabel = block
    .slice(label.index + label[0].length)
    .replace(roleAlias, " ")
    .trimStart();
  if (label[1]) {
    const pair = /^(\d{10}|\d{12})\s*\/\s*(\d{9})(?![\p{L}\d])/u.exec(afterLabel);
    const compact = /^(\d{19}|\d{21})(?![\p{L}\d])/u.exec(afterLabel);
    const compactInn = compact?.[1].slice(0, -9);
    const usableCompact = compactInn && isValidRuTaxId(compactInn) ? compact : null;
    const taxId = pair?.[1] ?? (usableCompact ? (compactInn ?? null) : null);
    const prefix = block.slice(0, label.index);
    const rawToken = /^\d[\p{L}\d]*(?:\s*\/\s*[\p{L}\d]+)?/u.exec(afterLabel);
    const rest = afterLabel.slice((pair ?? compact ?? rawToken)?.[0].length ?? 0);
    return {
      name: partyName(prefix, rest, taxId),
      taxId,
      kpp: pair?.[2] ?? usableCompact?.[1].slice(-9) ?? null,
    };
  }
  const token = /^\d[\p{L}\d]*/u.exec(afterLabel)?.[0];
  const tail = afterLabel.slice(token?.length ?? 0);
  const branch = token ? branchLabel.exec(tail) : null;
  const rest = tail.slice(branch?.[0].length ?? 0);
  const taxId = token && /^(?:\d{10}|\d{12})$/u.test(token) ? token : null;
  return {
    name: partyName(block.slice(0, label.index), rest, taxId),
    taxId,
    kpp: branch?.[1] ?? null,
  };
};

const parseParties = (before: string[], body: string[]) => {
  const buyers = body.flatMap((line, index) => (buyerLabel.test(line) ? [index] : []));
  if (buyers.length !== 1) return null;
  const [buyer] = buyers;
  const sellers = body.flatMap((line, index) =>
    index < buyer && sellerLabel.test(line) ? [index] : [],
  );
  if (sellers.length > 1) return null;
  const seller = sellers[0] ?? -1;
  // Some forms put a seller declaration above the payment heading and show bank
  // remittance examples below it. The declaration must carry its own identity.
  const declaration = before.filter((line) => /^Поставщик\s*:/iu.test(line) && taxLabel.test(line));
  if (seller < 0 && declaration.length !== 1) return null;
  const sellerBlock =
    seller < 0
      ? declaration[0].replace(sellerLabel, "")
      : [body[seller].replace(sellerLabel, ""), ...body.slice(seller + 1, buyer)].join(" ");
  let supplier = parseRole(sellerBlock);
  // Slight skew can place the right-hand value one OCR line above an empty label.
  if (
    seller > 0 &&
    !body[seller].replace(sellerLabel, "") &&
    !supplier.taxId &&
    taxLabel.test(body[seller - 1])
  ) {
    const adjacent = parseRole(body[seller - 1]);
    if (adjacent.name && adjacent.taxId && isValidRuTaxId(adjacent.taxId)) supplier = adjacent;
  }
  const boundary = body.findIndex((line, index) => index > buyer && endParty.test(line));
  const recipientBlock = [
    body[buyer].replace(buyerLabel, ""),
    ...body.slice(buyer + 1, boundary < 0 ? undefined : boundary),
  ].join(" ");
  let recipient = parseRole(recipientBlock);
  const leadingName = body[buyer - 1];
  if (
    seller >= 0 &&
    buyer > seller + 1 &&
    supplier.taxId &&
    recipient.taxId &&
    isValidRuTaxId(supplier.taxId) &&
    isValidRuTaxId(recipient.taxId) &&
    supplier.taxId !== recipient.taxId &&
    recipient.name &&
    leadingName &&
    /^(?:[\p{L}]+ )*(?:организация|учреждение|общество|предприятие|фонд|союз|товарищество)\s*«[^»]+$/iu.test(
      leadingName,
    ) &&
    !taxLabel.test(leadingName)
  )
    recipient = { ...recipient, name: normalizeSpaces(`${leadingName} ${recipient.name}`) };
  return { supplier, recipient };
};

const parseVat = (line: string): Vat | null => {
  const heading = taxHeading.exec(line);
  const text = heading ? line.slice(heading[0].length) : line;
  if (noTax.test(text)) return { amount: "0.00", rate: null, included: false };
  if (!heading) return null;
  const match = rateAndMoney.exec(text);
  if (!match) return null;
  const rate = match[1] ?? match[2];
  return {
    amount: normalizeMoney(match[3]),
    rate: rate ? normalizeMoney(rate) : null,
    included: /^В/iu.test(heading[1]),
  };
};

const parseFooter = (lines: string[], subtotal: string | null) => {
  const gross = new Set<string>();
  const grossByCount = new Set<string>();
  const taxes = new Map<string, Vat>();
  const counts = new Set<number>();
  for (const [index, line] of lines.entries()) {
    const next = lines[index + 1] ?? "";
    const footerLine = /:\s*$/u.test(line) ? `${line} ${next}` : line;
    const due = duePattern.exec(footerLine)?.[1];
    if (due) gross.add(normalizeMoney(due));
    const count = countPattern.exec(line)?.[1];
    if (count) {
      counts.add(Number(count));
      const stated = countDuePattern.exec(line)?.[1];
      if (stated) grossByCount.add(normalizeMoney(stated));
    }
    const tax = parseVat(footerLine);
    if (tax) taxes.set(JSON.stringify(tax), tax);
  }
  const vat = [...taxes.values()][0] ?? null;
  if (taxes.size > 1 || gross.size > 1 || (!gross.size && grossByCount.size > 1)) return null;
  const taxWitness = lines.some(
    (line) =>
      taxHeading.test(line) ||
      /^В том числе\s*:\s*$/iu.test(line) ||
      (subtotal === null && damagedTaxHeading.test(line)),
  );
  if (!vat && !taxWitness) return null;
  if (
    subtotal === null &&
    (gross.size !== 1 ||
      grossByCount.size !== 1 ||
      !grossByCount.has([...gross][0]) ||
      counts.size !== 1)
  )
    return null;
  const total =
    [...gross][0] ??
    [...grossByCount][0] ??
    (vat?.included || vat?.amount === "0.00" ? subtotal : null);
  if (total === null) return null;
  return { subtotal, total, vat, count: counts.size === 1 ? [...counts][0] : null };
};

const suffixes = (text: string, limit: number) => {
  const words = text.split(" ");
  return words.slice(-limit).map((_, index, tail) => {
    const start = words.length - tail.length + index;
    return { prefix: words.slice(0, start).join(" "), suffix: words.slice(start).join(" ") };
  });
};

const unique = <T>(values: T[]): T | undefined => {
  const distinct = new Map(values.map((value) => [JSON.stringify(value), value]));
  return distinct.size === 1 ? [...distinct.values()][0] : undefined;
};

const unitGlyphs = (value: string): string => {
  // These exact twins have identical printed shapes in Cyrillic and Latin/Greek.
  if (/^[Шш]T\.?$/u.test(value)) return value.replace("T", "т");
  if (/^[КкKk][ГгΓ]\.?$/u.test(value)) return value.replace(/[КKk]/u, "к").replace(/[ГΓ]/u, "г");
  return value;
};

const splitUnit = (text: string, seen: ReadonlySet<string> | undefined) => {
  const match = trailingUnit.exec(text);
  if (!match || !/\p{L}/u.test(match[1])) return null;
  const unitName = unitGlyphs(match[2]);
  return commonUnit.test(unitName) || seen?.has(unitName.toLowerCase())
    ? { prefix: match[1], unitName }
    : null;
};

const readRowCells = (
  text: string,
  continuation: string[],
  heading: TableHeader,
  seenUnits?: ReadonlySet<string>,
): RowCells => {
  const tails = suffixes(text, 16);
  const prices = tails.flatMap(({ prefix, suffix }) => {
    if (!heading.hasPrice) return [];
    const match = (heading.quantityFirst ? priceAndAmount : priceCountAndAmount).exec(suffix);
    if (!match) return [];
    return [
      {
        prefix,
        price: normalizeMoney(match[1]),
        amount: normalizeMoney(match[heading.quantityFirst ? 2 : 3]),
        postPriceCount: heading.quantityFirst ? null : normalizeMoney(match[2]),
      },
    ];
  });
  const complete = prices.flatMap<RequiredRowCells>(({ prefix, price, amount, postPriceCount }) => {
    if (postPriceCount)
      return [{ prefix, price, amount, count: postPriceCount, unitName: null, continuation }];
    const inline = suffixes(prefix, 6).flatMap<RequiredRowCells>(
      ({ prefix: description, suffix }) => {
        const match = quantityAndUnit.exec(suffix);
        if (!match || !/\p{L}/u.test(description)) return [];
        return [
          {
            prefix: description,
            price,
            amount,
            count: normalizeMoney(match[1]),
            unitName: match[2] ? unitGlyphs(match[2]) : null,
            continuation,
          },
        ];
      },
    );
    const separate = continuation[0];
    if (separate && literalQuantity.test(separate)) {
      const unit = heading.hasUnit ? splitUnit(prefix, seenUnits) : null;
      inline.push({
        prefix: unit?.prefix ?? prefix,
        price,
        amount,
        count: normalizeMoney(separate),
        unitName: unit?.unitName ?? null,
        continuation: continuation.slice(1),
      });
    }
    return inline;
  });
  const matched = unique(
    complete.filter((row) => hasConsistentPrintedAmount(row.count, row.price, row.amount)),
  );
  if (matched) return matched;
  if (heading.hasUnit && heading.quantityFirst) {
    const delimited = unique(
      prices.flatMap(({ prefix, price, amount }) => {
        const unit = splitUnit(prefix, seenUnits);
        return unit ? [{ ...unit, price, amount }] : [];
      }),
    );
    if (delimited) return { ...delimited, count: null, continuation };
  }
  const pair = unique(prices);
  if (pair) return { ...pair, count: null, unitName: null, continuation };
  const sharedAmount = unique(prices.map((row) => row.amount));
  const totals = tails.flatMap(({ prefix, suffix }) => {
    const amount = lastMoney.exec(suffix)?.[1];
    return amount ? [{ prefix, amount: normalizeMoney(amount) }] : [];
  });
  // A grouped amount may also look like an ungrouped suffix. Without an
  // independent column split there is insufficient evidence to choose one.
  const total = unique(totals.filter((row) => !sharedAmount || row.amount === sharedAmount));
  if (total && !heading.hasPrice) {
    const literal = unique(
      suffixes(total.prefix, 6).flatMap(({ prefix, suffix }) => {
        const match = quantityAndUnit.exec(suffix);
        return match?.[2] && /\p{L}/u.test(prefix)
          ? [{ prefix, count: normalizeMoney(match[1]), unitName: unitGlyphs(match[2]) }]
          : [];
      }),
    );
    if (literal) return { ...literal, price: null, amount: total.amount, continuation };
  }
  return {
    prefix: total?.prefix ?? text,
    price: null,
    amount: total?.amount ?? null,
    count: null,
    unitName: null,
    continuation,
  };
};

function readRuPaymentRows(
  lines: string[],
  heading: TableHeader,
  count: number | null,
  subtotal: string | null,
): Row[] {
  const starts = lines.flatMap((line, index) => {
    const text = normalizeSpaces(line.replace(/\|/gu, " "));
    const ordinary = rowStart.exec(text);
    const attached = !ordinary && count !== null ? attachedRowStart.exec(text) : null;
    const attachedCells =
      attached && Number(attached[1]) <= (count ?? 0)
        ? readRowCells(attached[2], [], heading)
        : null;
    const row = ordinary ?? (attachedCells?.count && attachedCells.price ? attached : null);
    return row && /\p{L}/u.test(row[2]) ? [{ index, number: Number(row[1]), body: row[2] }] : [];
  });
  const prepared = starts.map((start, index) => {
    const end = starts[index + 1]?.index ?? lines.length;
    const continuation = lines.slice(start.index + 1, end);
    const code = heading.hasCode ? (stockCode.exec(start.body)?.[1] ?? null) : null;
    const body = code ? start.body.slice(code.length).trimStart() : start.body;
    return {
      start,
      end,
      code,
      body,
      continuation,
      cells: readRowCells(body, continuation, heading),
    };
  });
  const seenUnits = new Set(
    prepared.flatMap(({ cells }) =>
      cells.count && cells.price && cells.unitName ? [cells.unitName.toLowerCase()] : [],
    ),
  );
  const seen = new Set<number>();
  let next = Math.max(0, ...starts.map((row) => row.number)) + 1;
  return prepared.map(({ start, end, code, body, continuation, cells }) => {
    const row =
      !cells.count && heading.hasUnit && seenUnits.size
        ? readRowCells(body, continuation, heading, seenUnits)
        : cells;
    // In a single printed item with price before quantity, skew can put its
    // right-hand cells on the OCR line immediately above the ordinal.
    const preceding =
      !heading.quantityFirst &&
      count === 1 &&
      starts.length === 1 &&
      start.number === 1 &&
      start.index === 1 &&
      row.amount === null
        ? readRowCells(lines[0], [], heading)
        : null;
    const joined =
      subtotal !== null &&
      preceding?.amount === subtotal &&
      preceding.price &&
      preceding.count &&
      /\p{L}/u.test(preceding.prefix)
        ? {
            ...preceding,
            prefix: `${preceding.prefix} ${row.prefix}`,
            continuation: row.continuation,
          }
        : row;
    const lineNo = seen.has(start.number) ? next++ : start.number;
    seen.add(start.number);
    const unitName =
      heading.hasUnit && joined.unitName && joined.price !== null && joined.amount !== null
        ? (parseOcrCellValue(joined.unitName, "unit") ?? joined.unitName)
        : joined.unitName;
    return {
      lineNo,
      sourceLineNo: start.number,
      code,
      description: normalizeSpaces([joined.prefix, ...joined.continuation].join(" ")),
      quantity: joined.count,
      unitName,
      unitPrice: joined.price,
      amount: joined.amount,
      raw: lines.slice(joined === row ? start.index : start.index - 1, end).join("\n"),
    };
  });
}

/** Table-only extraction when a seller, date or monetary footer could not be parsed. */
export function readObservedRuPaymentTable(rawText: string) {
  const lines = rawText.split(/\r?\n/u).map(normalizeSpaces).filter(Boolean);
  const caption = findPaymentCaption(lines);
  if (!caption) return null;
  const footerIndex = lines.findIndex(
    (line, index) =>
      index >= caption.endHeading &&
      /^(?:Итого\s*:|Всего\s+(?:к\s+оплате|наименований)|В\s+том\s+числе\s+НДС)/iu.test(line),
  );
  if (footerIndex < 0) return null;
  const printed = subtotalPattern.exec(lines[footerIndex])?.[1];
  const subtotal = printed ? normalizeMoney(printed) : null;
  const footerLines = lines.slice(footerIndex, footerIndex + 12);
  const footer = parseFooter(footerLines, subtotal);
  return {
    subtotal,
    count: footer?.count ?? null,
    vat: footer?.vat ?? null,
    rows: readRuPaymentRows(
      lines.slice(caption.endHeading, footerIndex),
      caption.heading,
      footer?.count ?? null,
      subtotal,
    ),
  };
}

const findPaymentCaption = (lines: string[]) => {
  for (const [index, line] of lines.entries()) {
    const single = parseTableHeader(line);
    const next = lines[index + 1];
    const heading =
      single ??
      (next && !parseTableHeader(next) && ordinalLabel.test(tableCaption(line))
        ? parseTableHeader(`${line} ${next}`)
        : null);
    if (!heading) continue;
    return { index, endHeading: index + (single ? 1 : 2), heading };
  }
  return null;
};

const findPaymentTable = (lines: string[]) => {
  const caption = findPaymentCaption(lines);
  if (!caption) return null;
  const footerIndex = lines.findIndex(
    (value, row) => row >= caption.endHeading && subtotalPattern.test(value),
  );
  const subtotal = footerIndex < 0 ? null : subtotalPattern.exec(lines[footerIndex])?.[1];
  return subtotal ? { ...caption, footerIndex, subtotal: normalizeMoney(subtotal) } : null;
};

const readUnreconciledPayment = (beforeHeader: string, lines: string[]) => {
  const caption = findPaymentCaption(lines);
  if (!caption) return null;
  const { index, endHeading, heading } = caption;
  const footerIndex = lines.findIndex(
    (line, row) =>
      row >= endHeading &&
      (noTax.test(line) || taxHeading.test(line) || damagedTaxHeading.test(line)),
  );
  if (footerIndex < 0) return null;
  const footer = parseFooter(lines.slice(footerIndex, footerIndex + 12), null);
  if (!footer?.count) return null;
  const parties = parseParties(
    beforeHeader.split(/\r?\n/u).map(normalizeSpaces),
    lines.slice(0, index),
  );
  if (
    !parties?.supplier.taxId ||
    !parties.recipient.taxId ||
    !isValidRuTaxId(parties.supplier.taxId) ||
    !isValidRuTaxId(parties.recipient.taxId) ||
    parties.supplier.taxId === parties.recipient.taxId
  )
    return null;
  // With no readable subtotal, retain only rows which have a literal printed ordinal.
  const rowLines = lines.slice(endHeading, footerIndex).filter((line) => rowStart.test(line));
  const rows = readRuPaymentRows(rowLines, heading, footer.count, null);
  if (rows.length !== footer.count || rows.some((row, i) => row.sourceLineNo !== i + 1))
    return null;
  return { ...parties, ...footer, heading, rows };
};

/** Read alternate payment layouts using labels scoped to the actual table and its footer. */
export function readRuPaymentLayout(beforeHeader: string, afterHeader: string) {
  const lines = afterHeader.split(/\r?\n/u).map(normalizeSpaces).filter(Boolean);
  const table = findPaymentTable(lines);
  if (!table) return readUnreconciledPayment(beforeHeader, lines);
  const { index, endHeading, footerIndex, heading, subtotal } = table;
  const parties = parseParties(
    beforeHeader.split(/\r?\n/u).map(normalizeSpaces),
    lines.slice(0, index),
  );
  const footer = parseFooter(lines.slice(footerIndex + 1, footerIndex + 12), subtotal);
  if (!parties || !footer) return null;
  return {
    ...parties,
    ...footer,
    heading,
    rows: readRuPaymentRows(lines.slice(endHeading, footerIndex), heading, footer.count, subtotal),
  };
}

/** Replace the table body only. The original visible-text header and footer stay byte-for-byte. */
export function mergeVisibleRuPaymentRows(original: string, positioned: string) {
  const source = original.split("\n");
  const visual = positioned.split("\n");
  const sourceTable = findPaymentTable(source.map(normalizeSpaces));
  const visualTable = findPaymentTable(visual.map(normalizeSpaces));
  if (!sourceTable || !visualTable || sourceTable.subtotal !== visualTable.subtotal) return null;
  const sourceCaption = normalizeSpaces(
    source.slice(sourceTable.index, sourceTable.endHeading).join(" "),
  );
  const visualCaption = normalizeSpaces(
    visual.slice(visualTable.index, visualTable.endHeading).join(" "),
  );
  if (sourceCaption !== visualCaption) return null;

  const footer = source.slice(sourceTable.footerIndex);
  const totals = parseFooter(footer.slice(1, 12).map(normalizeSpaces), sourceTable.subtotal);
  const rowCount = totals?.count;
  if (!rowCount) return null;
  const body = visual.slice(visualTable.endHeading, visualTable.footerIndex);
  const rows = readRuPaymentRows(
    body.map(normalizeSpaces).filter(Boolean),
    visualTable.heading,
    rowCount,
    visualTable.subtotal,
  );
  if (
    rows.length !== rowCount ||
    rows.some(
      (row, index) =>
        row.sourceLineNo !== index + 1 || !row.quantity || !row.unitPrice || !row.amount,
    )
  )
    return null;
  return {
    text: [...source.slice(0, sourceTable.endHeading), ...body, ...footer].join("\n"),
    rowCount,
  };
}
