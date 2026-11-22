import { getRuInvoiceIdentity } from "./invoice-ru";
import { parseRuInvoiceDate } from "./parser-ru";
import { isValidRuTaxId } from "./tax-id";

const heading = /(?:^|\n)[ \t|]*Плат[её]жное\s+поручение\s*(?:№|N[оo]?)\s*\d+/iu;
const numericAmount = String.raw`(\d{1,13}(?:[ \u00a0]\d{3})*)[ \t]*[-.,][ \t]*(\d{2})`;
const inlineAmount = new RegExp(
  `(?<![\\p{L}\\d])[СC][уy][мm]{2}[аa][ \\t|:]*${numericAmount}(?![\\d.,-])`,
  "giu",
);
const detachedAmount = new RegExp(`^[ \\t|]*${numericAmount}[ \\t|]*$`, "gmu");
const invoiceGross = new RegExp(
  `^[ \\t|]*(?:Всего\\s+к\\s+оплате\\s*:|Итого\\s+с\\s+НДС\\s*:|Всего\\s+наименований\\s+\\d{1,3}(?!\\d)[^\\n]{0,60}?[ \\t]+на[ \\t]+сумму)[ \\t|]*${numericAmount}(?![\\d.,-])`,
  "gimu",
);

export const isPaymentOrderPage = (text: string): boolean => {
  const title = heading.exec(text);
  return title !== null && getRuInvoiceIdentity(text.slice(0, title.index)) === null;
};

const readPartyId = (block: string): string | null => {
  const fields = [
    ...block.matchAll(
      /(?<![\p{L}\d])(?:Сч\.[ \t]*№[ \t]*\d{20}[ \t]*)?(?:ИНН|[HН]{3})[ \t|:]*(\d{12}|\d{10})(?![\p{L}\d])/giu,
    ),
  ];
  return fields.length === 1 && isValidRuTaxId(fields[0][1]) ? fields[0][1] : null;
};

/** Read the roles, numerical amount and invoice reference printed on a Russian bank order. */
export const getPaymentOrderEvidence = (text: string) => {
  const lines = text.split("\n").map((line) => line.trim());
  const payerLabel = lines.findIndex((line) => /^Плательщик(?=\s|$)/iu.test(line));
  const payerBank = lines.findIndex(
    (line, index) => index > payerLabel && /^Банк\s+плательщика(?=\s|$)/iu.test(line),
  );
  const recipientBank = lines.findIndex(
    (line, index) => index > payerBank && /^Банк\s+получателя(?=\s|$)/iu.test(line),
  );
  const recipientLabel = lines.findIndex(
    (line, index) => index > recipientBank && /^Получатель(?=\s|$)/iu.test(line),
  );
  if ([payerLabel, payerBank, recipientBank, recipientLabel].includes(-1)) return null;
  const signatures = lines.findIndex(
    (line, index) => index > recipientLabel && /^Подписи(?=\s|$)/iu.test(line),
  );
  const purpose = lines.slice(recipientLabel + 1, signatures < 0 ? undefined : signatures);
  if (!purpose.some((line) => /^Назначение\s+платежа(?=\s|$)/iu.test(line))) return null;

  const payerBlock = lines.slice(0, payerLabel).join("\n");
  const payer = readPartyId(payerBlock);
  const recipient = readPartyId(lines.slice(recipientBank + 1, recipientLabel).join("\n"));
  const amounts = [...payerBlock.matchAll(inlineAmount)];
  // Embedded PDF text may emit the numeric field just after the payer label.
  if (lines.slice(Math.max(0, payerLabel - 3), payerLabel).some((line) => /^Сумма$/iu.test(line)))
    amounts.push(
      ...lines
        .slice(payerLabel + 1, payerBank)
        .join("\n")
        .matchAll(detachedAmount),
    );
  const references = [
    ...purpose
      .join("\n")
      .matchAll(
        /(?<![\p{L}\d])Сч[её]т(?:а|у)?(?:[ \t]+на[ \t]+оплату)?[ \t]*(?:№|N[оo]?)[ \t]*([\p{L}\d./-]+)[ \t]+от[ \t]+(\d{1,2}[ \t]+[а-яё]+[ \t]+\d{4}|\d{1,2}[ \t]*\.[ \t]*\d{1,2}[ \t]*\.[ \t]*\d{4})(?!\d)/giu,
      ),
  ];
  if (
    !payer ||
    !recipient ||
    payer === recipient ||
    amounts.length !== 1 ||
    references.length !== 1
  )
    return null;
  try {
    const [, number, rawDate] = references[0];
    return {
      number,
      date: parseRuInvoiceDate(rawDate.replace(/[ \t]*\.[ \t]*/gu, ".")),
      payer,
      recipient,
      gross: `${amounts[0][1].replace(/\s/gu, "")}.${amounts[0][2]}`,
    };
  } catch {
    return null;
  }
};

/** Corroborate the physical link to an unparsed invoice without supplying its fields. */
export const corroboratesPaymentOrder = (
  text: string,
  evidence: NonNullable<ReturnType<typeof getPaymentOrderEvidence>>,
): boolean => {
  const totals = [...text.matchAll(invoiceGross)];
  const amounts = new Set(totals.map((match) => `${match[1].replace(/\s/gu, "")}.${match[2]}`));
  if (amounts.size !== 1 || !amounts.has(evidence.gross)) return false;
  const beforeTotal = text.slice(0, totals[0].index);
  return [evidence.payer, evidence.recipient].every((id) =>
    new RegExp(
      `(?<![\\p{L}\\d])ИНН[ \\t:]*${id}(?!\\d)|(?<!\\d)${id}[ \\t,;/]+КПП(?=[ \\t:]|$)`,
      "imu",
    ).test(beforeTotal),
  );
};
