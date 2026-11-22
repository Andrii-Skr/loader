const EXTERNAL_MONTH_NAMES = [
  "январь",
  "февраль",
  "март",
  "апрель",
  "май",
  "июнь",
  "июль",
  "август",
  "сентябрь",
  "октябрь",
  "ноябрь",
  "декабрь",
] as const;

const MONTH_KEY_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

export const parseReconciliationMonthKey = (monthKey: string) => {
  const match = MONTH_KEY_PATTERN.exec(monthKey);

  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year === 0) return null;

  // Date.UTC treats years below 100 as 1900–1999. Set the calendar year explicitly.
  const start = new Date(0);
  start.setUTCFullYear(year, month - 1, 1);
  const end = new Date(0);
  end.setUTCFullYear(year, month, 1);

  return {
    year,
    month,
    externalPeriod: `${year} ${EXTERNAL_MONTH_NAMES[month - 1]}`,
    start,
    end,
  };
};
