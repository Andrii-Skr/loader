# Project review and scanned invoice recognition

Review date: 2026-11-03. Scope: the existing working tree, including pre-existing uncommitted changes. Those changes were preserved; the full Git diff is not attributable to this review alone.

**Current final result:** 24 PDFs / 62 pages yield 39 parsed groups and 84 extracted rows, with no extraction/parser exceptions. Independent partial source-image annotations cover 17 difficult invoices: all 17 parse, 13 match every annotated critical field, and zero mismatching tested fields are accepted automatically. Four annotated invoices still require correction/review: 86, 157, 144 and 109. Unannotated fields remain unmeasured. Exact-final-state checks pass: TypeScript, lint, 622 tests and production build; the updated browser scenarios pass 3/3.

## Architecture and integration contract

- Next.js App Router and React 19; localized server pages pass serializable view models to client components.
- Authentication uses NextAuth credentials and JWT sessions. The JWT callback refreshes account existence and role from PostgreSQL. Mutations use authenticated Server Actions; downloads use authenticated Route Handlers.
- Prisma 7 owns persistence. Document versions, counterparties, publication mappings, tax coverage and reconciliation are separate service domains under `src/lib`.
- PDF processing runs on the server: PDF.js/unpdf text extraction, local Tesseract OCR where needed, document detection/parsing, page grouping, counterparties, persistence and coverage matching.
- Manual review uses the same `createDocumentReviewSchema()` on both client and server. Decimal values cross the boundary as strings; dates/timestamps as strings. `expectedUpdatedAt` provides optimistic concurrency control.
- UI uses Tailwind/shadcn, RHF/Zod and next-intl; English is the translation catalogue reference. Tests use Vitest; browser scenarios use Playwright.

The Tech Lead retained ownership of public interfaces and Zod schemas. `extractPdfPages(Uint8Array): Promise<string[]>`, `extractPdfText(string): Promise<string>`, parser output types and existing action result shapes were preserved. Contract changes must be agreed through the Tech Lead before consumers change.

## Agent ownership

| Role | Files | Responsibility |
| --- | --- | --- |
| Backend | `src/lib/pdf/**`, `scripts/ocr-benchmark.ts` | Extraction, parsing, grouping, OCR regressions and corpus baseline |
| Frontend | Localized dashboard pages, upload form, translation catalogues | Upload/review UX, request failures, client orchestration tests |
| QA | Explicitly assigned auth/review-action tests and reconciliation period/query files | Independent domain review, regression coverage and final integration checks |
| Tech Lead | Auth action, Vitest config, catalogue parity test, comparison tools, this report | Contracts, cross-agent decisions, independent OCR comparison and integration |

Backend and Frontend ran concurrently. Findings and integration decisions were exchanged through agent messages. QA independently inspected auth/actions, counterparty management, mapping transactions, reconciliation, revisions, source downloads and deployment configuration, then received isolated files for confirmed fixes.

## Confirmed issues addressed

- Upload selection could change during a long OCR request and be overwritten when the previous request completed. Selection is now disabled while pending. PDF extension fallback supports browsers supplying an empty MIME type; drop processing no longer happens twice.
- Several client action handlers did not handle transport rejection. Upload/version selection, tax coverage, user creation and mapping workflows now retain the current data and show localized feedback.
- Logout was declared inline in a layout. It is now a file-level Server Action with a validated locale.
- A draft retained unchanged row mappings and could still enter monthly reconciliation. Reports now require the current, processed, reviewed document.
- Reconciliation month parsing silently converted years 0001–0099 into 1901–1999 through `Date.UTC`. Explicit UTC full-year construction fixes this; year zero is rejected.
- Added regressions for deleted/demoted accounts, login/logout redirects, invalid review payloads, stale updates, preserved save tokens, post-commit matching failures and translation key parity.
- OCR selection now considers the parser's review flag and retries an empty first attempt. Canvas globals are initialized before PDF.js, fixing mixed/vector/scanned rendering; the regression uses a real clipped PDF render with only the recognition worker mocked.
- Russian scan parsing handles observed table border noise, wrapped descriptions, decimal separators, split tax-ID spacing and narrowly scoped unit glyph variants. Quantity/price plausibility checks prevent internally consistent totals from hiding an obviously misread quantity. Uncertain recovered values continue to require review.

## Recognition evaluation

The supplied Russian directory contains 24 PDFs (62 physical pages) plus one XLS. The PDF corpus includes image-only scans, invisible OCR layers, multiple independent invoices in one file, attachments and a mixed digital/scanned document. Recognizing a page, grouping its document and extracting correct business fields are separate checks.

The baseline and revised extraction are measured by `scripts/ocr-benchmark.ts`. Independent PaddleOCR recognition runs through RapidOCR 3.10.0 / ONNX Runtime 1.31.1 using PP-OCRv5 server detection and the Cyrillic mobile recognition model. Page images are rendered at a longest side of 2400 pixels. Comparison tools do not replace the production engine or add Python packages to the application dependencies.

Reproduction, with a separate virtual environment:

```sh
python3 -m venv /tmp/loader-ocr-compare-venv
/tmp/loader-ocr-compare-venv/bin/python -m pip install rapidocr==3.10.0 onnxruntime==1.31.1
node --import tsx scripts/ocr-compare.ts render 'temp/счета апрель-май р' /tmp/loader-ocr-images
# Models download on first use; initialize with a synthetic image if network access is restricted.
/tmp/loader-ocr-compare-venv/bin/python scripts/ocr-rapidocr.py /tmp/loader-ocr-images /tmp/loader-rapidocr-results.json
node --import tsx scripts/ocr-compare.ts score /tmp/loader-rapidocr-results.json /tmp/loader-rapidocr-scored
node --import tsx scripts/ocr-benchmark.ts 'temp/счета апрель-май р' /tmp/loader-ocr-revised
```

All document recognition was local. Only public packages/models were downloaded. No invoices were submitted to cloud OCR providers. OCR outputs/images remain in `/tmp`; source documents were not modified or added to Git.

Parser acceptance and `reviewRequired=false` are operational diagnostics, not ground-truth accuracy. A full labelled corpus is still needed to measure exact field/line accuracy and false automatic acceptance. Current text parsers are optimized for the existing extraction layout; their acceptance rate alone does not rank OCR engines fairly.

The parser-only review flag also does not include all persistence decisions: publication/issue parsing and counterparty resolution can still require operator input. Benchmark duration is not a controlled performance comparison: the revised run overlapped with other CPU-intensive tests and independent OCR inference.

### Corpus results

| Diagnostic | Initial pipeline | Revised pipeline | Independent RapidOCR Cyrillic + current parser |
| --- | ---: | ---: | ---: |
| PDF files | 24 | 24 | 24 |
| Physical pages in corpus | 62 | 62 | 62 |
| File-level extraction errors | 1 | 0 | 0 |
| Detected document groups | 32 | 37 | 36 |
| Groups parsed | 27 | 32 | 21 |
| Extracted line items | 39 | 75 | 47 |
| Groups with parser review flag clear | 7 | 25 | 7 |

Group counts differ because the revised pipeline separates previously merged invoices. The remaining five group parse errors are not the same five inputs as the initial errors. These diagnostics cannot be converted into percentages of correct invoices or manual work avoided.

An additional RapidOCR East Slavic (`eslav`) recognition pass covered a 10-file subset: it recovered all ten rows in the difficult invoice 157, but still produced problematic quantities/requisites and did not justify a production switch. The Cyrillic pass read one quantity 9000 as 0006; the plausibility check now routes that output to review. A separate Tesseract `PSM.AUTO` experiment on five problematic pages did not resolve the missing footer/recipient issues and was not added to production.

A controlled reparse of the unchanged initial OCR text recovered 61 rows versus 39 originally, isolating parser improvements from changes in rendered OCR candidates. The full revised extraction recovered 75 rows. Visual inspection confirmed the source row counts of 11 for invoice 142 and 10 for invoice 157; the revised pipeline recovers 11 and 9 respectively, correctly keeping the latter in review.

### Remaining exceptions after the first iteration (superseded below)

- `2 счета (1).pdf`: damaged headers still prevent safe separation of the two invoices.
- `2 счета.pdf`, first page: required base amount unreadable.
- `4 счета.pdf`, fourth page: payer/recipient missing; it is now separated instead of silently merged with the preceding invoice.
- `5 счетов.pdf`: first invoice's base amount unreadable; final two invoices still merge because their headers are corrupted.
- Successfully parsed but still requiring review: invoice 157 has 9/10 rows; invoice 62 has 1/2 rows; invoice 144 in `Отгрузка 20.05.26.pdf`, invoice 66 in `Счет.pdf` and invoice 109 in `отгрузка 08.04.pdf` lack readable rows; invoices 193/194 in `счета ляс №23.pdf` have uncertain recognized amounts.

Do not remove these exceptions by substituting inferred business identities or by suppressing review flags. The next evaluation candidate is a layout/table-aware document model, compared against human-labelled expected fields and rows on these exceptions. A cloud model benchmark requires a configured provider and authorization to transmit the invoice contents; neither was assumed here. The current evidence supports improving the existing production pipeline and keeping RapidOCR as an offline comparison tool, rather than switching engines globally.

## Alternatives researched

- [PaddleOCR PP-OCRv5 multilingual recognition](https://www.paddleocr.ai/main/en/version3.x/algorithm/PP-OCRv5/PP-OCRv5_multi_languages.html): local Cyrillic recognition, including Russian/Ukrainian. Actually evaluated through [RapidOCR](https://rapidai.github.io/RapidOCRDocs/main/en/model_list/), rather than relying on vendor benchmark claims.
- [Docling OCR engines](https://github.com/docling-project/docling/blob/main/docs/concepts/OCR.md): document layout/table pipeline with several OCR backends. Not itself an independent OCR recognition model; not installed or benchmarked here.
- [Mistral Document AI](https://docs.mistral.ai/studio/document-processing/basic_ocr) and [annotations](https://docs.mistral.ai/studio/document-processing/annotations): structural/table extraction and JSON-schema outputs. Documentation reviewed; no account/API or invoice upload used. Not benchmarked on this corpus.
- [Azure Document Intelligence invoices](https://learn.microsoft.com/en-us/azure/ai-services/document-intelligence/prebuilt/invoice?view=doc-intel-4.0.0): structured invoice extraction. Language/field support must be checked for the selected model/API version. Not benchmarked here.

The practical target is automatic processing for validated documents and an exception queue for unresolved discrepancies. A model confidence score alone cannot establish correctness: one independent OCR run read a quantity of 9000 as 0006 while preserving the correct line total. Arithmetic checks, row completeness, identity checks and source preservation remain necessary. Do not silently infer a payer from a consignee; they are distinct business roles.

## Coverage limits

This is a source review plus targeted fixes and regression testing, not proof that every possible project defect is absent. Hook-mocked component tests verify orchestration and feedback; they do not establish browser rendering, RHF resolver behavior or real pending-state transitions. Mocked Prisma tests do not establish actual transaction isolation under concurrent database load. Production Docker cold-start/offline OCR model availability requires a container-level check. External catalogue availability and cloud OCR performance cannot be inferred from unit tests.

The 10 MB Server Action body limit is not a page-count or OCR workload budget. Large scan batches still execute synchronously and need a separate bounded/background processing design before increasing production volume.

## Verification of the first iteration

| Check | Result |
| --- | --- |
| `pnpm install --frozen-lockfile` | Passed; dependencies already current |
| `pnpm exec tsc --noEmit` | Passed |
| `pnpm lint` | Passed, 211 files |
| `pnpm test` | Passed, 58 suites / 571 tests; initial baseline was 50 suites / 499 tests |
| `pnpm build` | Passed, including TypeScript and route generation |
| `pnpm test:e2e e2e/document-review.spec.ts` | Passed, 3 scenarios |

Browser scenarios exercise RU tax invoices, RU ordinary invoices and UA ordinary invoices: unauthenticated source access denied; authenticated source PDF returned; draft saved; inconsistent totals rejected; confirmation persisted; original OCR retained; repeated save accepted with the returned lock token; a stale browser save rejected. Test-created document records and source files are cleaned up. These scenarios do not upload the entire supplied scan corpus into the database.

## Follow-up: structure-aware extraction

The second iteration retains the Tech Lead / Backend / Frontend / QA division. Backend owns production PDF/layout extraction, Frontend owns the manual-review totals preview and an isolated coordinate experiment, QA owns independent source transcription and the corpus verifier, and Tech Lead owns the model experiment and integration decisions. Public extraction/action payloads remain coordinated through the Tech Lead.

### Independent expected data

`src/lib/pdf/fixtures/scan-expectations.json` contains source-image transcriptions for 17 difficult invoices. Each annotation explicitly lists its source pages, number/date, line count and known numeric/text fields. All 17 are partial: an omitted field is unknown, not implicitly correct. `scripts/ocr-verify-corpus.ts` compares cached extracted text through the actual grouping/parser code, reports mismatches and separately counts parsed documents whose review flag is clear despite a mismatch in a tested field.

Before this iteration, the frozen cached result had 10/17 documents parsed, 4/17 matching all annotated fields and one tested-field false acceptance. Invoice 112 contained an incorrect supplier INN, `2630034788`, instead of the printed `2630034789`. The source value's checksum is valid; the recognized value's checksum is not. This is evidence that parser acceptance alone was insufficient.

The independent transcription also exposed rotated delivery-note pages attached to the wrong invoice. Page grouping is part of correctness, even if the invoice's monetary values are correct.

### Actual table model experiment

[RapidTable](https://github.com/RapidAI/RapidTable) 3.0.2 / SLANet-plus was installed in the separate `/tmp` OCR environment. It predicts cell boxes and logical row/column spans; RapidOCR PP-OCRv5 East Slavic supplies recognized cell text. `scripts/ocr-table-model.py` detects ruled table regions, runs the model locally and exports cell coordinates, HTML, rows and crop images into a caller-selected output directory.

The experiment processed 31 pages of the remaining problematic source files. Table structure recovered separate quantity, base, VAT and gross columns on the four pages of the two `2 счета` PDFs; printed row amounts matched the independent transcription. On invoice 157 the cropped table recognition recovered all ten printed quantities/prices/gross row amounts, including the quantity 9000 that a previous full-page run misread.

An independent bounded native-OCR region experiment (`scripts/ocr-region-experiment.ts`) located rectangular number/date fields, read their interiors without table-line removal and compared results with the QA transcription only after recognition. All nine tested printed numbers/dates matched. Reading the larger header strip was less reliable because rectangular borders became extra digits. The interior experiment used a 3-pixel inset, white padding, 1.6× scaling and single-line recognition. This result demonstrates a useful region-selection technique; it is not a full-corpus accuracy measurement.

Failures remained independent of table structure: fragmented ruling caused the region detector to miss some tables or split a table into header/footer crops; a recognition run read the final amount of `Счет.pdf` as `000068` rather than the printed 8900. Some predicted footer cells merged a label with a monetary value. Therefore the model's HTML cannot be accepted as validated business data, and its benchmark is not a production replacement decision.

Reproduce the model experiment after the previously documented RapidOCR environment setup:

```sh
/tmp/loader-ocr-compare-venv/bin/python -m pip install rapid_table==3.0.2
# Initialize/download the public model before running offline:
/tmp/loader-ocr-compare-venv/bin/python -c 'from rapid_table import RapidTable, RapidTableInput; RapidTable(RapidTableInput(use_ocr=False))'
/tmp/loader-ocr-compare-venv/bin/python scripts/ocr-table-model.py /tmp/loader-ocr-images /tmp/loader-slanet-output '2 счета|5 счетов|157'
node --import tsx scripts/ocr-verify-corpus.ts /tmp/loader-ocr-improved /tmp/loader-ocr-verified.json
```

The verifier intentionally exits nonzero when any annotated field differs. Its report distinguishes an unresolved exception from a false automatic acceptance. Model/geometry experiments do not download or send invoice contents to an external inference service.

### Error controls

RU INN checksum rules are cross-checked against the [bank API validation documentation](https://developers.tochka.com/docs/cyclops/validation); the [FNS description](https://www.nalog.gov.ru/rn77/fl/interest/inn/) identifies the respective 10/12-digit formats and control digits. Checksum validity does not establish that an organization exists or that an OCR value belongs to it. A failed checksum must trigger re-reading/review, never replacement of a digit inferred solely from the checksum.

Manual review now previews the current footer totals, row-derived totals and their difference before replacing differing values. Equal numeric totals can still be formatted directly. This prevents the totals button from silently concealing missing OCR rows by shrinking the document's printed total; source rows are never invented by this feature.

Invalid printed RU INNs no longer participate in automatic exact-ID, alias or name matching. An explicit choice can select an existing canonical party without overwriting its valid identifiers; creating a party from such a source uses a synthetic identifier rather than the invalid OCR number. Alias backfill reports and skips invalid printed INNs. Existing database identities were not rewritten.

Extraction uncertainty is carried as metadata rather than inserted into OCR text: `extractPdfPageDetails()` returns page text and optional quality warnings, while the compatibility `extractPdfPages()` API still returns strings. Grouping preserves warnings and supplies a server-derived review flag to upload/persistence. Both ordinary invoices and VAT invoices retain that flag even if parsing succeeds. A browser-supplied field cannot suppress it. Benchmark sidecars preserve the page metadata; the verifier rejects stale sidecars whose text differs from the cached extraction.

### Final production changes and measured result

The production path uses local Tesseract with physical image crops, TSV word coordinates and table column/row reconstruction. It does not depend on Python, OpenCV or SLANet at runtime. Those packages are isolated evaluation tools. The successful boxed-field strategy was ported to native pixel border detection; it does not contain expected invoice numbers, filenames or known dates.

A separate integration defect explained otherwise-correct boxed date reads being discarded: the Russian date parser accepted one-digit day/month syntactically but forwarded them to strict `DD.MM.YYYY` validation without padding. It now normalizes `9.04.2026` to `09.04.2026` and `6.05.2026` to `06.05.2026`; impossible dates remain rejected. The correction separates the two invoices in `2 счета (1).pdf` and all five invoices in `5 счетов.pdf`.

The parser tolerates narrowly scoped table-border punctuation after a complete monetary token. It does not synthesize lost decimal separators/digits or interpret parenthesized negative amounts as positive values. Both cases have regressions. Attachment matching uses explicit gross-total footer phrases and a valid supplier INN; bare `Итого`, VAT-only totals and net-labelled totals cannot establish an automatic attachment association.

| Frozen corpus diagnostic | Before this follow-up | Final |
| --- | ---: | ---: |
| PDF files / physical pages | 24 / 62 | 24 / 62 |
| Extraction errors | 0 | 0 |
| Detected groups | 37 | 39 |
| Parsed groups | 32 | 39 |
| Parser errors | 5 | 0 |
| Extracted rows | 75 | 84 |

The final pipeline clears review for 21 groups and forces review from extraction/grouping diagnostics for 13 groups. These figures are not directly comparable with the earlier parser-only acceptance count: the new metadata adds error controls absent from that earlier measurement. Parsing every detected group does not establish that every invoice field or page association is correct.

| Independent source-image verification | Before this follow-up | Final |
| --- | ---: | ---: |
| Annotated difficult invoices | 17 | 17 |
| Parsed | 10 | 17 |
| All annotated critical fields match | 4 | 13 |
| Tested-field false automatic acceptance | 1 | 0 |
| Metadata sidecars checked | 0 (legacy text-only cache) | 17 |

All annotations are partial. The final report explicitly combines parser and pipeline review flags, rather than scoring flattened text alone. No percentage of complete-document accuracy or production operator time saved is inferred from these counts.

### Four remaining annotated exceptions

| Invoice / source | Remaining mismatch | Control |
| --- | --- | --- |
| 86, `5 счетов.pdf`, page 1 | Row base/gross recognized as 139098.35 / 167500.00 instead of printed 129098.35 / 157500.00; header/footer are readable | Review retained; row/footer inconsistency not hidden |
| 157, `157.pdf` | Nine of ten rows extracted; missing row 9 is quantity 6600, printed price 16.71, gross 110286.00 | Review retained; missing decimal separator is not invented |
| 144, `Отгрузка 20.05.26.pdf`, pages 4–6 | Printed row (quantity 5000, price 6.16, base 30800.00) not extracted | Review retained |
| 109, `отгрузка 08.04.pdf` | Printed row not extracted; ambiguous attachment group remains pages 1–5 rather than verified 1–3 | Review retained; ambiguous grouping is not accepted automatically |

These are explicit remaining recognition limitations, not successful automatic corrections. The local table model helped diagnose them but did not justify replacing the production engine globally or disabling checks.

### Final verification and artifacts

- `pnpm install --frozen-lockfile --store-dir /Users/macdark/Library/pnpm/store/v10`: passed; reused the existing dependency store.
- `pnpm exec tsc --noEmit`: passed.
- `pnpm lint`: passed, 224 files.
- `pnpm test`: passed, 63 suites / 622 tests.
- `pnpm build`: passed, including TypeScript and route generation.
- `pnpm test:e2e e2e/document-review.spec.ts`: passed, 3 scenarios, including unchanged totals until explicit preview application. UI/auth code was unchanged after this browser run.
- Independent metadata-aware verifier: 17 parsed / 13 matching / zero tested-field false acceptance. It intentionally exits 1 for the four remaining mismatches; this status must not be described as full corpus correctness.

Final local extraction and per-page diagnostic sidecars: `/tmp/loader-ocr-structured-final/`. Independent QA report: `/tmp/loader-qa-final-verification.json`. The target date-fix reruns were merged only after the main extraction process completed, then all groups were recalculated using the final parser/attachment guard without unnecessary repeat OCR. Initial evaluation caches were preserved.

## Follow-up: native scan resolution, cell OCR and incomplete rows

The measurements above describe the previous frozen pipeline. The following changes and measurements supersede its remaining-exceptions table where explicitly stated.

The OCR path no longer reduces scans to a fixed 2400-pixel long edge. It preserves eligible embedded scan pixels at their actual resolution and otherwise renders at 300 DPI. Independent PDF image inspection found that invoice 157 is a true 300-DPI scan, while the preliminary invoices in `5 счетов.pdf` contain roughly 150-DPI images; upsampling those cannot restore missing detail. Oversized pages fail explicitly at the pixel budget instead of silently losing resolution. Per-page diagnostic metadata records the actual pixel dimensions, DPI and native/render source. Pages are processed serially.

For unresolved low-resolution native scans, one bounded OCR pass enlarges glyphs toward 210 DPI while keeping the original pixel buffer and mapping word coordinates back to it. This is an additional recognition attempt, not a claim that a 150-DPI scan contains 300-DPI detail. A whitespace-only variation in the payment footer (`Всего коплате`) is accepted without changing monetary tokens.

Problematic table cells are reread as physical image crops using original and rule-cleaned pixels, bounded page budgets and Tesseract PSM 7/8/13. Invalid formats, arithmetic contradictions and footer discrepancies trigger retries regardless of OCR confidence. Replacement requires repeated agreeing readable values and the shared printed-price rounding check where the other row cells permit comparison. Unresolved row/footer checks continue to require review. Missing decimal separators are never inserted from expected totals. Optional evidence artifacts retain crop coordinates, attempts and chosen readings.

Parser output now distinguishes complete rows from observed incomplete rows. Unreadable numeric cells remain null; empty canonical table columns do not shift following values. Unreadable or repeated source ordinals cannot overwrite other physical rows. Preliminary invoices also preserve observed rows whose numeric columns remain unreadable. The source text and PDF remain available.

A nullable `documents.ocr_draft` JSONB column stores the entire authoritative row snapshot when any row is incomplete. Zod validates unique row keys and nullable numeric fields. This avoids introducing false zeroes or publishing only the complete subset. The migration `20261103122952_preserve_incomplete_ocr_rows` was applied locally and Prisma Client regenerated. No seed change was needed.

Review displays unknown cells as empty, retains source row text and stable keys across save/reload, and refuses totals preview while required row values are missing. Saving a draft retains nullable values. Explicit confirmation validates all rows and totals, materializes typed rows transactionally, and clears the JSON draft. Active drafts cannot enter publication mappings, tax coverage or reconciliation even if an inconsistent status flag says otherwise. Existing source PDF/raw text is not overwritten by review edits.

Independent source-image verification of invoice 157 passed all ten annotated rows and header/date/INN/totals: native 2480×3507 pixels at approximately 300 DPI, ten complete rows, zero incomplete rows, review not required. Row 9 now reads quantity 6600, printed unit price 16.71 and gross 110286.00. This is a measured result for that document, not a claim of full-corpus accuracy.

Full-corpus testing uncovered regressions that a successful parse alone would have missed: invoice 184 lost nine rows, invoice 52 lost one row and shifted a price into quantity, invoice 66 lost readable numeric fields, and invoice 193 lost its footer gross total. These were repaired before the final frozen run. Table recovery now also considers native Tesseract line groups and combines physical table and outside/footer regions across OCR variants. Repeated numeric word boxes cannot create a second row from a wrapped description. Partial parsing obeys the declared unit/quantity column order; ambiguous `3.000` remains unknown unless independent printed price/amount support its decimal interpretation.

The preliminary-footer retry uses physical numeric-band crops from original and processed pixels. It requires two agreeing fresh reads, three intact decimal markers, agreement with independently readable footer net/VAT fields, and net + VAT = gross. It never derives a replacement gross amount from invoice rows. On invoice 193 both PSM 7 reads returned printed 134262.29 / 29537.71 / 163800.00. Evidence: `/tmp/loader-footer193-evidence/`. Numeric OCR whitelists preserve parentheses, and parenthesized amounts remain rejected instead of being converted to positive numbers.

Independent crop testing also reproduced the original invoice-157 failure: the genuinely observed old token `1671` was replaced only after original and processed 300-DPI cell crops both freshly read `16-71` at confidence 95. Crop coordinates were 1396,1553,264,54 in the native 2480×3507 image. Evidence: `/tmp/loader-cell157-native-evidence/`.

The final integrated target run recovered nine complete rows for 184, two for 52, and the complete numeric row for 66; 193/194 both parsed. Invoice 184 remains under review because OCR source ordinals 74/778 were not guessed into 4/6.

### Checks after the final code freeze

- `pnpm exec tsc --noEmit`: passed.
- `pnpm lint`: passed, 236 files.
- `pnpm test --maxWorkers=4`: passed, 67 suites / 681 tests. Limiting workers avoided the IPC worker crash observed when the initial unrestricted test run competed with build/OCR workloads; that earlier interrupted run is not counted as a pass.
- `pnpm build`: passed, including TypeScript and all routes.
- Browser E2E: 4/4 passed against a fresh local development server, covering RU VAT invoice, RU payment invoice, UA payment invoice and nullable draft save/reload/confirmation. No UI/review/auth changes followed this run.

Final fresh extraction cache: `/tmp/loader-native-final-v3/`. Earlier v2 and forced-300-render caches are diagnostic snapshots and must not be substituted for the final results. The independent source annotation set now contains 18 invoices: the original 17 plus newly source-verified invoice 52. Comparisons must identify that expansion rather than silently changing the denominator.

### Final fresh-corpus result

The final v3 run processed all 24 PDFs / 62 physical pages using the frozen integrated code. No stale earlier result records were merged into this run.

| Metric | Previous frozen pipeline | Final v3 |
| --- | ---: | ---: |
| Detected / parsed invoice groups | 39 / 39 | 39 / 39 |
| Extraction / parser errors | 0 / 0 | 0 / 0 |
| Retained rows | 84 | 86 |
| Parser complete / fallback rows | Not separately measured | 85 / 1 |
| Groups cleared for automatic processing | 21 | 21 |
| Row-loss regressions against baseline | — | 0 |
| Original 17 annotations: all tested critical fields match | 13 | 15 |
| Expanded 18 annotations: all tested critical fields match | — | 16 |
| Tested-field false automatic acceptance | 0 | 0 |

Independent final report: `/tmp/loader-qa-native-v3-final.json`. All 18 scored documents have metadata sidecars. Source annotations remain partial, and the unchanged automatic-processing count must not be presented as a measured reduction in total operator time. The fallback row has readable numeric fields; its conservative parser classification is not a claim that financial values were replaced with zeroes. Database draft persistence stores the entire row snapshot, including complete companion rows.

The final run independently confirmed invoice 157 at native approximately 300 DPI with all ten annotated numeric rows matching. Invoice 52 now reads quantity 3000 from fresh physical original/processed cell crops, replacing the ambiguous OCR `3.000`; invoice 66 similarly reads 3100 from fresh cell OCR. Neither value was obtained from fixture data or by dividing totals.

Two scored exceptions remain, both under mandatory review:

- Invoice 144, `Отгрузка 20.05.26.pdf`, pages 4–6: the row and all annotated numeric values are now correct, and its ordinal is 1. The description still has reordered words and one OCR character error (`96n` instead of `96п`). Extraction retains an uncertain-attachment warning. This supersedes the earlier missing-row/ordinal diagnosis.
- Invoice 109, `отгрузка 08.04.pdf`: its source row remains unrecognized and the ambiguous group includes page 5 in addition to verified pages 1–3. It is not automatically accepted; manual review remains necessary.

Separately scored source-image verification of invoice 184 confirms all nine quantities/prices/gross amounts, date, VAT 149202.74 and total 827397.00. This supplemental check is excluded from the main 18-document score. Its OCR ordinals 74/778 still differ from printed 4/6, so the document remains under review. Full removal of manual work has not been established.

## Follow-up: invoices 109, 144 and 184

This follow-up keeps the existing review/persistence contract and adds source-based recovery rather than expected-value substitutions. Backend owns extraction/orientation/grouping, Frontend owns table and row-label OCR helpers, QA owns independent source fixtures and verification, and the Tech Lead coordinates shared contracts.

Invoice 109 had two distinct extraction defects: the price/unit crops included thin table borders, and the table replacement rectangle extended into the original VAT/payment footer. The replacement region now follows the actual reconstructed table. Numeric recovery uses fresh physical crops; geometric divider cleanup requires a corroborating slim separator in the table header. A real Roman `I` elsewhere is retained.

The packet also contains rotated VAT invoices, not additional continuation pages: VAT 107 corresponds to payment 109 and VAT 108 to payment 93. Supporting VAT classification is restricted to bundles containing payment invoices. Association requires a unique match of valid role-bound seller and buyer INNs and all three independently printed VAT-page net/VAT/gross amounts against the parsed payment-invoice amounts, compatible KPPs when available, and a VAT date not earlier than the payment date. Explicit malformed KPPs are rejected instead of treated as absent. A missing or conflicting anchor keeps a separate group under review and also holds compatible payment parents for review; if reliable anchors cannot narrow those parents, the payment bundle is held. No proximity-based assignment is used. Standalone VAT semantics are retained. An `uncertainAttachment` warning is resolved only for a positively linked supporting VAT page; raw metadata is retained, and identity/row-label warnings continue to force review.

For invoice 144, description order follows native TSV baseline groups and X positions. Suspect mixed-script text is reread in a physical description crop using a lazily created Russian worker; only a single token with agreeing fresh readings is replaced, while all numeric fragments and other source tokens remain intact. The original/processed crops independently read `96п`.

For invoice 184, ordinal crops are trimmed only at corroborated physical edge frames. Both original and processed readings independently confirm printed 4 and 6 rather than OCR 74/778, and also confirm 2/7. Sequential order is only a problem detector; no expected ordinal supplies a replacement. Unresolved structural or mixed-script conflicts produce the new `unresolvedRowLabel` quality warning. Low confidence alone does not override an otherwise consistent source value.

The source fixture now explicitly includes invoice 184 as the 19th annotation. The verifier reports comparable cohorts (original 17, expanded 18, expanded 19) separately, and tests null handling, ordinal mismatches, attachment boundaries and mandatory warning propagation without hiding a production bug behind an artificial review flag.

Residual supporting-VAT recovery uses a dedicated lazy `rus+eng` worker and the same upright source pixels, rather than relying on the multilingual page worker to reproduce numeric crop results. Its language/OEM/scale provenance is recorded with optional evidence. Footer replacements require independently agreeing original/processed reads of all three printed amounts, exact net + VAT = gross, and agreement with already readable values. A separate marker-only retry can confirm a physically observed nonnumeric cross without changing any monetary token; its OCR whitelist is empty and ambiguous readings remain rejected. Numeric recovery is bounded to 18 calls and marker recovery to six.

Final read-only helper review found that rejected row-label OCR calls did not consume the retry budget. The counter now decrements before recognition. A regression with 25 hard-conflict rows and a rejecting worker confirms the bounded call count, unchanged source words, retained error evidence and mandatory review. This failure-path correction does not change successful OCR reads or replacement rules.

### V5 verification and blocked QA signoff

The single fresh run in `/tmp/loader-native-final-v5/` completed all 24 PDFs / 62 pages in 687.125 seconds, with 39 detected and parsed groups, zero extraction/parser errors, and no row losses against V3 by file and invoice number. It retained 87 rows (86 complete and one incomplete), versus 86 in V3; the additional recovered row is invoice 109. Groups cleared for automatic processing increased from 21 to 27 of 39. These acceptance counts are pipeline decisions, not a claim that every unannotated field is correct or a measured operator-time reduction. The interrupted V4 run and recomposed focused packets were diagnostic artifacts and were not merged into this fresh run.

The row-label budget correction landed during V5 and only changes accounting for rejected OCR calls. All 18 row-label evidence files in V5 contain zero error/throw entries, so no successful source reads changed and no document required a repeat for that correction. Final code checks were run after the correction.

- `pnpm exec tsc --noEmit`: passed.
- `pnpm lint`: passed, 243 files.
- `pnpm test --maxWorkers=4`: passed, 71 suites / 797 tests.
- `pnpm build`: passed; font downloading required network access after the sandboxed attempt failed to reach Google Fonts.
- Production browser E2E: 4/4 passed for `document-review.spec.ts` and `document-review-partial.spec.ts`. The temporary server was stopped and the generated `next-env.d.ts` import restored to its baseline.
- `git diff --check`: passed.

The separate supplemental seven-packet source check reports six strict matches and zero tested-field false automatic accepts. All seven packets match their annotated financial values, parties, VAT anchors and page boundaries. Invoice 162 still reads ordinal 7 instead of printed 1 and remains under mandatory review. This supplemental set is excluded from the main 19-document denominator.

Invoice 144 now matches its source description, ordinal 1, financial fields and pages 4–6. It still requires review because page 6 has unreadable rotated attachment text and retains `uncertainAttachment`; fixing the description does not justify clearing an unrelated attachment warning.

Independent main-fixture QA blocked V5 signoff: 18/19 annotated documents matched, but invoice 62 regressed from source ordinal 2 (`__2` in V3) to OCR 3. All four fresh crop reads agreed, yet their confidence was only 36/13. The document remained under review and caused no tested-field false automatic acceptance, but zero row loss did not mean zero recognition regressions. The source fixture was kept unchanged. A per-read ordinal-confidence floor is required before final signoff; description-confidence gating already existed.

The follow-up fix rejects each fresh ordinal reading below confidence 70 before consensus; description readings still require 80. Insufficient-confidence agreement cannot overwrite the source label, and unresolved hard conflicts retain mandatory review. Regression tests cover both four agreeing low-confidence wrong reads and a corroborated correction above the floor. The floor is an exclusion guard, not a claim that OCR confidence proves correctness. All replacement requirements and source/arithmetic checks remain in place.

### Checks after the ordinal-confidence fix

- `pnpm exec tsc --noEmit`: passed.
- `pnpm lint`: passed, 243 files.
- `pnpm test --maxWorkers=4`: passed, 71 suites / 799 tests.
- `pnpm build`: passed.
- Production E2E: 4/4 passed after this fix. The owned server was stopped; port 3000 was free and the generated `next-env.d.ts` change was restored.

Fresh V6 subset QA confirms invoice 62 again matches annotated ordinals 1/2 and financial cells. The raw `__2` is retained because the low-confidence crop readings are rejected. Its mandatory warning/review and pre-existing incomplete row with unknown VAT rate remain explicit. Invoice 184 still matches all nine annotated rows and ordinals without requiring review. Full V6 scoring follows after the complete fresh run; these subset checks alone are not the corpus score.

### Final V6 result and independent QA signoff

The final fresh run `/tmp/loader-native-final-v6/` completed all 24 PDFs / 62 pages in 685.485 seconds using the frozen code. It contains 39 parsed groups, zero extraction/parser errors, 87 retained rows (86 complete, one incomplete), and 27 groups cleared for automatic processing. There are no missing documents, row-loss regressions or tested source-field regressions against V3. Only `62.pdf` differs from V5's page sidecars; its source ordinal is preserved and its unresolved warning remains explicit. No old extraction records were merged.

| Comparable independent source cohort | V3 | Final V6 |
| --- | ---: | ---: |
| Original 17: all annotated fields match | 15/17 | 17/17 |
| Expanded 18: all annotated fields match | 16/18 | 18/18 |
| Expanded 19: all annotated fields match | 16/19 | 19/19 |
| Tested-field false automatic acceptance | 0 | 0 |

All 19 main annotations are partial, have page metadata, and were kept source-based. Passing them does not establish correctness of unannotated fields or every invoice. The separate supplemental seven-packet result remains 6/7 strict matches with zero tested-field false automatic acceptance; invoice 162's ordinal mismatch is retained under review. It does not change the main denominator. All 39 production groups passed the hard-warning/incomplete-row safety audit, with zero lost mandatory review flags.

Final targets: invoice 109 matches all annotated fields, has pages 1–3 and needs no review; invoice 144 matches its description, ordinal and financial fields with pages 4–6, while retaining review for unreadable rotated attachment page 6; invoice 184 matches all nine annotated rows, ordinals 1–9 and financial values without review. Invoice 157 still matches its ten annotated rows at native 2480×3507 pixels, approximately 300 DPI. The remaining incomplete row and all uncertain attachments remain visible rather than being silently accepted.

Independent report: `/tmp/loader-qa-native-v6-final.json`, signoff `PASS_WITH_DOCUMENTED_REVIEW_LIMITATIONS`. Aggregate extraction report: `/tmp/loader-native-final-v6-summary.json`. All post-fix checks listed above passed; `git diff --check` also passed. Temporary OCR and production-server processes have finished.
