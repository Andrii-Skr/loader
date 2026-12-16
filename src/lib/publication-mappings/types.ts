export type PublicationMappingDto = {
  id: number;
  sourceCode: string;
  sourceDisplayName: string;
  externalEditionId: number;
  externalEditionName: string;
};

export type PublicationCandidateDto = {
  externalEditionId: number;
  externalEditionName: string;
  isExactMatch: boolean;
  score: number;
};

export type IssueNumberCandidateDto = {
  externalIssueId: number;
  externalIssueNumber: string;
  isExactMatch: boolean;
  score: number;
};

export type ReceiptIssueCandidate = Pick<
  DocumentIssueMatchDto,
  "externalIssueId" | "externalIssueNumber"
>;

export type ExpectedIssuePreview = { templateIssueId: number; expectedIssueNumber: string };

export type ExpectedIssueSuggestion =
  | { kind: "expected"; preview: ExpectedIssuePreview }
  | { kind: "received"; candidates: ReceiptIssueCandidate[] }
  | { kind: "unavailable" };

export type SavedExpectedIssue = {
  externalEditionId: number;
  externalEditionName: string;
  expectedIssueNumber: string;
  receiptCandidates: ReceiptIssueCandidate[];
  reviewDocumentId?: number;
};

export type LoadPublicationIssueEditorData = {
  publicationCandidates: PublicationCandidateDto[];
  autoSelectedPublicationCandidateId: number | null;
  initialIssueNumberCandidatesByEditionId: Record<number, IssueNumberCandidateDto[]>;
  initialIssueSuggestionsByEditionId?: Record<number, ExpectedIssueSuggestion>;
};

export type PublicationDraftSelection = {
  externalEditionId: number;
  externalEditionName: string;
};

export type IssueNumberDraftSelection = {
  externalIssueId: number;
  externalIssueNumber: string;
};

export type DocumentIssueMatchDto = {
  externalEditionId: number;
  externalEditionName?: string;
  externalIssueId: number;
  externalIssueNumber: string;
};

export type DocumentExternalMatchDetailDto = {
  externalEditionId: number;
  externalEditionName: string;
  externalIssueId: number | null;
  externalIssueNumber: string | null;
  quantity: string;
  unitPrice: string | null;
  lineBaseAmount: string | null;
  lineVatAmount: string | null;
  lineTotalAmount: string | null;
  currency: string;
  isPrimary: boolean;
};

export type CollectionPresetDto = {
  id: number;
  name: string;
  editions: Array<{ externalEditionId: number; externalEditionName: string }>;
  unavailable: boolean;
};

export type DocumentLineAllocationDto = {
  parsedPublicationName?: string | null;
  collectionPreset?: CollectionPresetDto | null;
  presetIssueCandidates?: Record<number, IssueNumberCandidateDto[]>;
  specialDocumentId: number;
  lineNo: number;
  description: string;
  publicationIssueId: number | null;
  quantity: string;
  unitPrice: string;
  vatRate: string | null;
  lineBaseAmount: string;
  lineVatAmount: string;
  lineTotalAmount: string | null;
  currency: string;
  allocations: DocumentExternalMatchDetailDto[];
};

export type SaveDocumentLineAllocationsInput = {
  locale: string;
  documentId: number;
  allocations: Array<{
    specialDocumentId: number;
    matchDetails: Array<{
      externalEditionId: number;
      externalEditionName: string;
      externalIssueId: number;
      externalIssueNumber: string;
      quantity: string;
      unitPrice: string;
    }>;
  }>;
};

export type PublicationIssueMappingRow = {
  rowId: string;
  kind: "saved" | "draft";
  parsedPublicationName: string;
  parsedIssueNumber: string;
  savedPublicationMapping: PublicationMappingDto | null;
  draftPublicationSelection: PublicationDraftSelection | null;
  draftIssueSelection: IssueNumberDraftSelection | null;
  draftExpectedIssue?: ExpectedIssuePreview | { expectedIssueNumber: string } | null;
  expectedEditionOnly?: boolean;
};

export type SavePublicationIssueMappingRegistryInput = {
  locale: string;
  documentId?: number;
  publicationSelections: Array<{
    publicationId: number;
    selectionIds: number[];
  }>;
  issueMatches: Array<{
    publicationIssueId: number;
    documentId?: number;
    matchDetails?: DocumentExternalMatchDetailDto[];
    matchedIssue: DocumentIssueMatchDto | null;
    expectedIssue?:
      | { externalEditionId: number; templateIssueId: number }
      | { externalEditionId: number; manualIssueNumber: string }
      | null;
  }>;
};

export type PublicationIssueMatchSummary = {
  publicationIssueId: number;
  publicationId: number;
  issueNumberId: number;
  publicationName: string;
  parsedIssueNumber: string;
  canonicalIssueNumber: string;
  publicationMappingCount: number;
  publicationCandidateCount: number;
  issueNumberCandidateCount: number;
  fullyMatched: boolean;
  publicationMappings: PublicationMappingDto[];
};

export type PublicationIssueDocumentOccurrence = {
  documentNumber: string | null;
  sourceFileName: string;
  description: string;
  rawRowText: string | null;
};

export type PublicationIssueRegistryItem = PublicationIssueMatchSummary & {
  expectedIssue?: SavedExpectedIssue;
  hasConfirmedDocumentMatch: boolean;
  documentOccurrences: PublicationIssueDocumentOccurrence[];
  documentOccurrenceCount: number;
  hasMultipleDocumentIssueMatches: boolean;
  documentIssueMatchCount: number;
  mappingDocumentId: number | null;
  savedDocumentIssueMatch: DocumentIssueMatchDto | null;
  savedDocumentIssueMatchDetails: DocumentExternalMatchDetailDto[];
};

export type PublicationIssueRegistryFilter = "all" | "matched" | "unmatched" | "document-unmatched";
