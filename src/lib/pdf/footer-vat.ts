import Decimal from "decimal.js";

const ExactDecimal = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });

/** Shared allocation policy for complete and incomplete rows on footer-only VAT forms. */
export const allocateFooterVatAmounts = (
  amounts: string[],
  subtotal: string,
  vatAmount: string,
): { shares: string[]; complete: boolean } => {
  const sum = amounts.reduce((value, amount) => value.plus(amount), new ExactDecimal(0));
  const complete = sum.eq(subtotal);
  let allocated = new ExactDecimal(0);
  const shares = amounts.map((amount, index) => {
    const share =
      complete && index === amounts.length - 1
        ? new ExactDecimal(vatAmount).minus(allocated)
        : new ExactDecimal(amount)
            .times(vatAmount)
            .div(new ExactDecimal(subtotal).isZero() ? 1 : subtotal)
            .toDecimalPlaces(2);
    allocated = allocated.plus(share);
    return share.toFixed(2);
  });
  return { shares, complete };
};
