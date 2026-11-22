# Loader OCR

Loader OCR is a standalone Rust CLI for reading printed Cyrillic and Latin text in scanned PDFs, PNGs and JPEGs. It runs locally with pretrained models and produces text with the geometry needed to check it against the source.

## Setup

Use Rust 1.93 or later and Python 3.11 or later. The asset setup command below provisions the pinned models and ONNX Runtime for Apple Silicon macOS. PDF input also requires Poppler's `pdfinfo` and `pdftoppm` on `PATH`.

Run from the repository root.

```sh
python3 ocr/setup_assets.py
cargo build --locked --release --manifest-path ocr/Cargo.toml
```

Setup downloads and verifies the PP-OCRv5 mobile detector, East Slavic recognizer, Cyrillic recognizer for checking uncertain INN labels, PP-LCNet page orientation model and ONNX Runtime. Use `--offline-dir` to install from existing upstream downloads. The local directory must contain the files under `detector/`, `recognizer/`, `header_recognizer/` and `orientation/`, and the runtime archive at its root. The pinned revisions and hashes are in [assets.lock.json](assets.lock.json).

Recognition and inspection run offline. The CLI receives the asset locations as explicit arguments.

## Recognize a scan

```sh
ocr_cli=ocr/target/release/loader-ocr
ocr_models=tmp/ocr-assets/models
ocr_runtime=tmp/ocr-assets/runtime/libonnxruntime.1.31.1.dylib
ocr_input='/path/to/scan.pdf'

"$ocr_cli" recognize "$ocr_input" --models-dir "$ocr_models" --ort-library "$ocr_runtime"
```

Text is the default format. The CLI writes UTF-8 to stdout, separates pages with newline, form feed and newline, and ends the output with a newline. Use `--format json` for a single versioned JSON result.

```sh
mkdir -p tmp/ocr-example
"$ocr_cli" recognize "$ocr_input" --models-dir "$ocr_models" --ort-library "$ocr_runtime" \
  --format json > tmp/ocr-example/result.json
```

The JSON has `schemaVersion` (currently `1`), `models` identifying the detector, recognizers and orientation model, and `pages` in source order. Each page has a one-based `pageNumber`, raster `width` and `height`, reading-order `text`, `lines` and `warnings`. A line has recognized `text`, the model's raw `confidence` score and a four-point `quad`. Each point is an `[x, y]` pair in pixels with origin at the upper left of the source raster. The CLI maps coordinates back to this raster when it rotates the page for inference. A blank page has empty text and lines.

Pages can report `orientation_uncertain` or `low_confidence_text` as signals to inspect the source.

The OCR normalizes visually equivalent mixed Cyrillic and Latin letters in known invoice labels. A second recognizer can confirm an ambiguous INN label when it independently reads the same complete, checksummed ID. On larger pages the detector also tries 1280 pixels. It uses that result when it adds invoice labels and preserves the original labels and confidently read numbers in the same areas, including signs, decimals and percentages.

After the numeric repairs, the OCR can reread up to two damaged short table labels. The label must overlap a confidently read goods header, sit to its right, and have a continuing physical rule that can be inset. Both pinned recognizers must read the same full label from both inset variants. Numeric strings, names outside this header context, and case-only corrections are excluded. These score and agreement gates are evidence checks, not calibrated probabilities.

A role-bound `ИНН/КПП` line with an opaque extra digit can retry only its source prefix, at most twice per page. Exactly one supplier, buyer or payer role must overlap the line to its left. Both recognizers on both prefix views must read the same literal slash-separated pair, preserving every existing ID digit. The checksum only rejects inconsistent readings; it never supplies a digit or separator. The original suffix, geometry and confidence ceiling stay unchanged.

When a detected line joins a number and letters across a visible table rule, the OCR can reread the two cells separately. It emits two regions only if the second reading confirms the number and finds a separate letter group. The first reading supplies the letter text and score when the passes disagree.

On a payment table with a visible header, row count and subtotal, the OCR can isolate an uncertain ordinal or amount and read that crop with both pinned recognizers. It replaces a value only when the models agree and the visible row or subtotal corroborates the reading. A second read can also separate a quantity and its unit when a visible rule crosses the merged region and both recognizers confirm the two parts. The recognition decoder drops a weak third decimal digit only when its response falls far into model padding outside the source crop.

The payment table retry also handles a dotted rule shared by several item rows. It uses printed ordinals and a reconciled subtotal to identify the rows and checks each freshly read quantity against its printed price and amount. Crops can be inset to avoid the rules while keeping the source line's vertical band in the output.

When a blue stamp obscures the price column of a single-row payment table, the OCR can reread the empty price and header regions inside the printed grid. Both pinned recognizers must return the same readings from two color reductions. The printed quantity and amount provide an additional check on the recovered price.

The ruled-table retry can confirm an ambiguous item unit using both recognizers on the physical cell. A preliminary invoice with a malformed gross cell can retry it when the printed row and footer agree on the base and VAT. A successful gross reread adds `preliminary_gross_rechecked` to the page signals so the local QA adapter can verify the remaining header evidence before changing the review decision.

For a bounded printed table, a tiny weak digit region beside an already read amount can be removed only after both recognizers read that same amount, preserving its exact digit sequence, from two whole-cell views that retain the entire suspect region. Physical column rules, printed row count, observed row arithmetic and the literal subtotal must corroborate the cell. The printed amount and all other regions remain unchanged. At most two such cells are retried per page; a weak score alone cannot delete a sign, percent or amount.

A missing quantity can retry its own closed grid cell when all printed ordinals, row count, prices, amounts and subtotal identify the table. Existing numeric or merged regions occupying the cell block insertion. Two different border-inset crops, normalized from their actual ink, must give an identical positive quantity from both models at raw scores of at least 0.95. Arithmetic only rejects inconsistent reads. At most three cells are retried; existing units, prices, amounts, lines and warning signals are preserved. These agreement gates do not establish calibrated accuracy or remove the need for review.

The input limit is 100 MiB and a PDF can contain up to 100 pages. Raster input is limited to 8192 pixels per side and 20 megapixels. PDF pages are rendered one at a time from the crop box with a longest side of 3508 pixels.

Diagnostics go to stderr. Exit status `0` means the command completed, `1` means the input, processing or output failed, and `2` means the arguments or required local dependencies could not be used.

## Inspect recognition

```sh
"$ocr_cli" overlay "$ocr_input" --results tmp/ocr-example/result.json \
  --output-dir tmp/ocr-example/overlays
```

The overlay command uses the same renderer and draws each recognized quadrilateral on the raster. It reads the source and matching JSON and writes one PNG per result page, such as `page-0001.png`. Keep real scan outputs and overlays in the ignored `tmp/` directory. The images and JSON can contain private document data.

## Verify locally

```sh
cargo test --locked --manifest-path ocr/Cargo.toml
```

With the optional test dependencies Pillow and pypdf installed, run the synthetic CLI smoke test using the same variables as above.

```sh
python3 ocr/tests/smoke.py --cli "$ocr_cli" --models-dir "$ocr_models" --ort-library "$ocr_runtime"
```

For corpus grouping and comparison, see the [QA workflow](qa/README.md).
