export type DocumentContour = "UA" | "RU";

export type ParsedParty = {
  name: string;
  taxId: string | null;
  kpp: string | null;
};

export type ParsedLineItem = {
  lineNo: number;
  description: string;
  sourceRowCode: string | null;
  serviceCode: string | null;
  itemTypeCode: string | null;
  unitName: string | null;
  unitCode: string | null;
  quantity: string;
  unitPrice: string;
  vatRate: string | null;
  benefitCode: string | null;
  lineBaseAmount: string;
  lineVatAmount: string;
  exciseAmount: string | null;
  lineTotalAmount: string | null;
  countryCode: string | null;
  countryName: string | null;
  customsDeclarationNumber: string | null;
  rawRowText: string;
};

export type ParsedVatInvoice = {
  documentType: string;
  documentNumber: string;
  documentDate: string;
  supplier: ParsedParty;
  recipient: ParsedParty;
  totalAmount: string;
  vatAmount: string | null;
  baseAmount: string | null;
  lineItems: ParsedLineItem[];
  incompleteLineItems?: ParsedIncompleteLineItem[];
  rawText: string;
  reviewRequired: boolean;
};

/** Observed source row whose unreadable numeric cells must not become invented zeros. */
export type ParsedIncompleteLineItem = {
  lineNo: number;
  sourceLineNo?: number | null;
  inferredFields?: InferredInvoiceField[];
  description: string;
  unitName: string | null;
  quantity: string | null;
  unitPrice: string | null;
  vatRate: string | null;
  lineBaseAmount: string | null;
  lineVatAmount: string | null;
  lineTotalAmount: string | null;
  rawRowText: string;
};

export type InferredInvoiceField =
  | "quantity"
  | "unitPrice"
  | "lineBaseAmount"
  | "lineVatAmount"
  | "lineTotalAmount";

export type ParsedPublicationIssue = {
  publicationName: string;
  rawIssueNumber: string;
  canonicalIssueNumber: string;
};
