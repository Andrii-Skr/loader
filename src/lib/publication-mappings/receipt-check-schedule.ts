const kyivTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Kyiv",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  hourCycle: "h23",
});

export const getDueReceiptCheckDate = (now: Date) => {
  const parts = kyivTime.formatToParts(now);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((value) => value.type === type)?.value;
  if (Number(part("hour")) < 9) return null;
  return `${part("year")}-${part("month")}-${part("day")}`;
};
