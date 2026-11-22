import Decimal from "decimal.js";
import { hasConsistentPrintedAmount } from "./printed-amount";

const ExactDecimal = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
const moneyFits = /^\d{1,13}\.\d{2}$/u;
const quantityFits = /^\d{1,12}(?:\.\d{1,3})?$/u;

/** Quantities have a unit-dependent scale, and the printed price may have been rounded. */
export function inferPaymentQuantity(price: string, amount: string, scale: 0 | 3): string | null {
  const unitPrice = new ExactDecimal(price);
  if (unitPrice.lte(0)) return null;
  const step = new ExactDecimal(scale === 0 ? "1" : "0.001");
  const candidate = new ExactDecimal(amount).div(unitPrice).toDecimalPlaces(scale);
  const value = candidate.toString();
  if (!quantityFits.test(value) || !hasConsistentPrintedAmount(value, price, amount)) return null;
  for (const neighbor of [candidate.minus(step), candidate.plus(step)]) {
    if (hasConsistentPrintedAmount(neighbor.toString(), price, amount)) return null;
  }
  return value;
}

/** The quotient must identify one representable price and reproduce the observed line amount. */
export function inferPaymentPrice(quantity: string, amount: string): string | null {
  const count = new ExactDecimal(quantity);
  if (count.lte(0)) return null;
  const total = new ExactDecimal(amount);
  const price = total.div(count).toDecimalPlaces(2);
  const reproducesAmount = (value: Decimal) =>
    value.gte(0) && value.times(count).toDecimalPlaces(2).eq(total);
  const value = price.toFixed(2);
  return moneyFits.test(value) &&
    reproducesAmount(price) &&
    !reproducesAmount(price.minus("0.01")) &&
    !reproducesAmount(price.plus("0.01"))
    ? value
    : null;
}

/** A printed subtotal can corroborate a single missing row amount. */
export function inferPaymentAmount(
  quantity: string,
  price: string,
  subtotal: string,
  otherAmounts: string[],
): string | null {
  const candidate = otherAmounts
    .reduce((remaining, amount) => remaining.minus(amount), new ExactDecimal(subtotal))
    .toFixed(2);
  return moneyFits.test(candidate) && hasConsistentPrintedAmount(quantity, price, candidate)
    ? candidate
    : null;
}
