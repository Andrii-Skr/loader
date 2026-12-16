const undatedIssue = /^0*([1-9]\d*)(?:\/\d+)?(?:\s*\(.+\))?$/u;

export const isEarlyIssueNumber = (number: string) => /^0*[12]$/u.test(number);

export const isUndatedEarlyIssueAtYearEnd = (issueNumber: string, documentDate: string) => {
  const number = undatedIssue.exec(issueNumber)?.[1];
  const month = /^\d{2}\.(11|12)\.\d{4}$/u.exec(documentDate)?.[1];
  return month === "12"
    ? number !== undefined && isEarlyIssueNumber(number)
    : month === "11" && number === "1";
};
