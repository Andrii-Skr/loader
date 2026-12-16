-- CreateTable
CREATE TABLE "expected_publication_issues" (
    "special_document_id" INTEGER NOT NULL,
    "external_edition_id" INTEGER NOT NULL,
    "external_edition_name" TEXT NOT NULL,
    "canonical_issue_number" TEXT NOT NULL,
    "expected_issue_number" TEXT NOT NULL,
    "receipt_candidates" JSONB,

    CONSTRAINT "expected_publication_issues_pkey" PRIMARY KEY ("special_document_id")
);

-- CreateTable
CREATE TABLE "publication_receipt_check_runs" (
    "local_date" DATE NOT NULL,

    CONSTRAINT "publication_receipt_check_runs_pkey" PRIMARY KEY ("local_date")
);

-- AddForeignKey
ALTER TABLE "expected_publication_issues" ADD CONSTRAINT "expected_publication_issues_special_document_id_fkey" FOREIGN KEY ("special_document_id") REFERENCES "special_documents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
