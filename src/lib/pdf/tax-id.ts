import { z } from "zod";

const hasValidCheckDigits = (value: string): boolean => {
  const digits = [...value].map(Number);
  const check = (weights: number[]) =>
    (weights.reduce((sum, weight, index) => sum + weight * digits[index], 0) % 11) % 10;
  return value.length === 10
    ? check([2, 4, 10, 3, 5, 9, 4, 6, 8]) === digits[9]
    : check([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === digits[10] &&
        check([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === digits[11];
};

/** Printed INN syntax/check digits only: this does not verify registration/existence. */
const ruTaxIdSchema = z
  .string()
  .regex(/^\d{10}(?:\d{2})?$/u)
  .refine((value) => !/^0+$/u.test(value))
  .refine(hasValidCheckDigits);
export const isValidRuTaxId = (value: string): boolean => ruTaxIdSchema.safeParse(value).success;
