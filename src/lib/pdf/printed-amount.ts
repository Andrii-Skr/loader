import Decimal from "decimal.js";

const ExactDecimal = Decimal.clone({ precision: 40 });
export const hasConsistentPrintedAmount = (
  quantity: string,
  unitPrice: string,
  amount: string,
): boolean => {
  try {
    const q = new ExactDecimal(quantity);
    const p = new ExactDecimal(unitPrice);
    const a = new ExactDecimal(amount);
    return (
      q.isFinite() &&
      p.isFinite() &&
      a.isFinite() &&
      q.gt(0) &&
      p.gte(0) &&
      a.gte(0) &&
      q.times(p).minus(a).abs().lte(q.times("0.005").plus("0.01"))
    );
  } catch {
    return false;
  }
};
