# Local OCR evaluation

Run from the repository root. The harness needs Python 3.10+, Poppler `pdfinfo` and `pdftoppm`, Tesseract 5 with Russian, Ukrainian and English traineddata, and the built Rust CLI with its prepared assets. It renders and recognizes locally.

```sh
python3 -B -m unittest discover -s ocr/qa
node --import tsx --test ocr/qa/*.test.ts
python3 -B ocr/qa/qa.py inventory

OCR_BINARY=ocr/target/release/loader-ocr
OCR_MODELS=tmp/ocr-assets/models
OCR_RUNTIME=tmp/ocr-assets/runtime/libonnxruntime.1.31.1.dylib
python3 -B ocr/qa/qa.py compare --wave 0 \
  --binary "$OCR_BINARY" --models-dir "$OCR_MODELS" --ort-library "$OCR_RUNTIME" \
  --output tmp/ocr-qa/run-0
python3 -B ocr/qa/qa.py pdf-contract --wave 0 \
  --binary "$OCR_BINARY" --models-dir "$OCR_MODELS" --ort-library "$OCR_RUNTIME" \
  --results tmp/ocr-qa/run-0/results.private.json
node --import tsx ocr/qa/loader-parser.ts tmp/ocr-qa/run-0/results.private.json
```

Set the binary and runtime paths for the current build and OS. The baseline defaults to the traineddata cached under `storage/ocr`. Use `--tessdata` for a different local cache. Pass multiple `--wave` flags to select several waves. Omitting them runs the whole historical corpus.

After running separate waves, merge their folders with `qa.py combine --output tmp/ocr-qa/all tmp/ocr-qa/run-0 tmp/ocr-qa/run-1`. The combiner checks the frozen manifest, page coverage, build, model hashes and baseline configuration. To rerun a Rust candidate against earlier Tesseract results, pass `--reuse-tesseract tmp/ocr-qa/run-0`. Reuse requires matching raster, executable, traineddata and settings. The summary identifies reused baseline pages and preserves their original timings.

## Historical waves

The manifest records the path, SHA-256, whole-PDF packet, page count and layout family for each anonymous ID. Inventory freezes the observed 24 PDFs and 62 physical pages, and retains a previously written manifest if an input changes. Both engines receive identical Poppler CropBox rasters with a 3508-pixel long edge. All pages in a PDF enter together. Every PDF is historical because the existing Loader experiments already processed this corpus.

| Wave | PDF IDs | Coverage added |
| --- | --- | --- |
| 0 | 02, 12 | Native 300-DPI single-page tables |
| 1 | 05, 06 | Repeating 150-DPI multipage forms |
| 2 | 15, 22 | 200-DPI attachment bundles |
| 3 | 07, 19, 20 | Letter render, born-digital and mixed controls |
| 4 | 04, 11, 21 | More compact single-page layouts |
| 5 | 01, 03, 09 | More native single-page scans |
| 6 | 13, 23, 08 | Single-page variations and another multipage form |
| 7 | 10, 24, 14 | Remaining 150-DPI forms and a large attachment bundle |
| 8 | 16, 17, 18 | Remaining attachment bundles |

## Scoring

The summary reports page and region counts, structural failures, and p50/p95 wall-clock times for successful one-process-per-page invocations. Rust reports detected lines and Tesseract reports words. Times include model initialization and exclude the shared render. PDF contract checks validate page count, order, dimensions, and geometry. With `--results` they also check that direct PDF recognition matches each paired raster's output.

Place manual source-image labels in `tmp/ocr-qa/annotations.json` before reviewing engine outputs. The format uses `schemaVersion: 1`, `provenance: "independent-source-image"` and a `pages` array. Each entry gives `id`, `pageNumber`, `rasterSha256` from its raster sidecar and `regions`. Each region gives `label`, `box: [left, top, right, bottom]` in original pixels, `text` and `kind` of `text`, `number` or `blank`. Use legible, nonoverlapping regions and transcribe punctuation as printed. The scorer assigns output by region center, so differing engine box granularity affects narrow cells. CER and WER use NFC, collapsed whitespace and Levenshtein edits. Number exactness removes whitespace but preserves signs, decimal marks and digits. Failed recognition counts as missing text. Missing labels produce unknown rates.

The optional Loader adapter runs the existing parser on the paired OCR text. For Rust results, it uses source quads to align table cells, tries to associate separately oriented supporting pages with a uniquely corroborated payment, and checks preliminary rows against the printed payment footer. It preserves existing parsed fields on fallback and keeps regrouped packets under review. Use `--baseline-layout` with a separate result directory to compare the prior adapter on the same OCR output.

Tested-field precision counts unique labeled groups eligible under the parser. Coverage counts judged documents associated with an eligible group. The historical fixture contains partial judgments. Complete-document accuracy and production auto-accept precision and coverage remain unknown.

The adapter also writes `loader-review.private.json` with anonymous source IDs, page numbers, review categories, OCR warnings and evidence decisions. Missing warning metadata is reported separately. The legacy parser reports and summary stdout retain their format.

Use `--review-policy evidence` to evaluate the stricter reconstruction path for a single Russian payment page. It requires physically complete rows, independently printed totals and role-bound party fields. A preliminary invoice with a gross-cell reread needs corroborated header fields as well. The legacy policy reproduces the prior acceptance decisions on prior raw results. Keep the same recognition results and choose separate report directories when comparing policies.

## Independent holdout

Keep rasters, manifests, transcripts, annotations and per-document reports under the ignored `tmp/ocr-qa` directory. Summary stdout contains aggregate counts and rates.

For a 99% document-level claim, freeze the binary, models and heuristics, then independently label critical fields and document boundaries in new packets from unseen layout and supplier families. Group confirmed duplicate scans and packets before selection. Evaluate that cohort once, report sample sizes and review coverage, and replace it with fresh packets if its results drive any tuning.

Prepare a separate manifest with `schemaVersion: 1`, `cohort: "holdout"`, an absolute `corpusRoot`, and a `files` array. Each file uses a unique ASCII `id`, relative `path`, `sha256`, `pages`, `family`, `packetGroup`, and `wave: 0`. Give `render` and `compare` the manifest with `--manifest`. Pass its independent region labels via `--annotations` for `compare`. For parser scoring, pass that manifest and separate source-image field labels via `--manifest` and `--expectations`. Use unique PDF basenames for parser labels. A holdout report requires recognition records and source judgments to cover every physical page exactly once. Record both parties and each printed item field where possible, including explicit absent IDs as null. Report extra accepted groups without a source judgment separately.

## Fixed-crop diagnostics

The opt-in `ocr-diagnostic` binary reads specified source quads directly, without running a detector. It is excluded from normal builds and the production CLI. Use anonymous IDs and independently transcribe the source image before inspecting recognition. Region labels spanning several lines are not line-level oracle crops; retain the original region score and separately inspect segmentation and reading order.

Create a private JSON array of `{ "id": "crop-01", "image": "/absolute/source.png", "quad": [[10,20],[210,20],[210,60],[10,60]], "rasterSha256": "..." }`. Quads use source raster pixels in reading orientation. The optional hash is checked when supplied; the actual source hash is always recorded. Expected text is deliberately absent from the Rust interface. Duplicate IDs, nonfinite/out-of-bounds quads and nonempty output directories are rejected. Outputs must stay under ignored `tmp/`.

```sh
cargo build --locked --release --manifest-path ocr/Cargo.toml --features diagnostics --bin ocr-diagnostic
ocr/target/release/ocr-diagnostic --cases tmp/crop-cases.private.json \
  --models-dir tmp/ocr-assets/models \
  --ort-library tmp/ocr-assets/runtime/libonnxruntime.1.31.1.dylib \
  --output-dir tmp/crop-rust --export-tensors --cell-variants
```

Each case exports its rectified PNG and both recognizer readings. `--export-tensors` also writes little-endian float32 CHW inputs and NTC scores with shapes in `readings.private.json`; tensors are released per crop. `--cell-variants` additionally reads existing raw/contrast/inset cell variants, ordered by view and then primary/secondary model. All predictions and images are private; stdout reports only the crop count. The min/p10/margin features explicitly describe greedy emissions before padding-suffix suppression. They are not probabilities of field correctness or measurements of the final selected multi-pass result.

For a local Python reference, install optional `numpy`, `opencv-python-headless`, `onnxruntime` and `pyyaml` in a temporary environment. Match the pinned runtime version for runtime parity. The following command separates same-pixel input checks, same-tensor runtime/greedy CTC replay, PaddleX dynamic-width preprocessing on the Rust pixels, and upstream source-warp preprocessing:

```sh
python ocr/qa/crop_parity.py --cases tmp/crop-cases.private.json \
  --rust-dir tmp/crop-rust --models-dir tmp/ocr-assets/models \
  --labels tmp/crop-labels.private.json --output tmp/crop-parity
```

The optional labels are a separate array of `{ "id": "crop-01", "kind": "text", "text": "independent transcript" }`; `number` exactness removes whitespace only. No labels enter model inference. The raw Python CTC reference omits Loader's deliberate padding-suffix suppression, so a raw-text difference is not automatically a decoder bug. Same-tensor zero error says nothing about the separate source-warp/width variants, their numeric losses, detection recall or layout quality. Compare those as paired experiments and preserve previously exact critical fields. Run diagnostics tests and Clippy with `--all-features` so the optional Rust code is checked.
