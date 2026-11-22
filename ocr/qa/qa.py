#!/usr/bin/env python3
"""Private, paired OCR evaluation for the historical Russian invoice corpus."""

import argparse
import csv
import hashlib
import io
import json
import math
import os
from pathlib import Path
import platform
import re
import shutil
import struct
import subprocess
import sys
import time
import unicodedata

from scoring import percentile, score_regions


ROOT = Path(__file__).resolve().parents[2]
PRIVATE = ROOT / "tmp" / "ocr-qa"
MANIFEST = PRIVATE / "manifest.json"
ANNOTATIONS = PRIVATE / "annotations.json"
RASTERS = PRIVATE / "rasters"
FAMILIES = {
    "single-300dpi": (1, 2, 3, 4, 9, 11, 12, 13, 21, 23),
    "multipage-150dpi": (5, 6, 8, 10, 24),
    "attachment-bundles-200dpi": (14, 15, 16, 17, 18, 22),
    "rendered-letter": (7,),
    "digital-or-mixed": (19, 20),
}
WAVES = (
    (2, 12),
    (5, 6),
    (15, 22),
    (7, 19, 20),
    (4, 11, 21),
    (1, 3, 9),
    (13, 23, 8),
    (10, 24, 14),
    (16, 17, 18),
)
ENV = {**os.environ, "LC_ALL": "C", "OMP_THREAD_LIMIT": "1"}
LONG_EDGE = 3508


def private_path(value):
    path = Path(value).resolve()
    if not path.is_relative_to(PRIVATE):
        raise argparse.ArgumentTypeError("QA output must stay under tmp/ocr-qa")
    return path


def digest(data):
    return hashlib.sha256(data).hexdigest()


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    temporary.replace(path)


def capture(command, data=None, timeout=180):
    return subprocess.run(command, input=data, capture_output=True, timeout=timeout, env=ENV)


def require_output(result, operation):
    if result.returncode:
        raise ValueError(f"{operation} failed with exit code {result.returncode}")
    return result.stdout


def inventory(root):
    root = root.resolve()
    paths = sorted(path for path in root.rglob("*") if path.is_file() and path.suffix.lower() == ".pdf")
    if len(paths) != 24:
        raise ValueError("Historical cohort must contain 24 PDF files")
    groups = {index: family for family, indices in FAMILIES.items() for index in indices}
    waves = {index: wave for wave, indices in enumerate(WAVES) for index in indices}
    files = []
    first_by_digest = {}
    for index, path in enumerate(paths, 1):
        info = require_output(capture(["pdfinfo", str(path)]), "pdfinfo")
        pages = re.search(rb"^Pages:\s+(\d+)$", info, re.MULTILINE)
        if pages is None:
            raise ValueError("pdfinfo did not supply a page count")
        file_id = f"{index:02d}"
        sha256 = digest(path.read_bytes())
        files.append(
            {
                "id": file_id,
                "path": str(path.relative_to(root)),
                "sha256": sha256,
                "family": groups[index],
                "packetGroup": first_by_digest.setdefault(sha256, file_id),
                "wave": waves[index],
                "pages": int(pages.group(1)),
            }
        )
    if sum(item["pages"] for item in files) != 62:
        raise ValueError("Historical cohort must contain 62 pages")
    return {"schemaVersion": 1, "cohort": "historical", "corpusRoot": str(root), "files": files}


def selected_files(manifest, waves):
    if manifest["schemaVersion"] != 1 or manifest["cohort"] not in {"historical", "holdout"}:
        raise ValueError("Unsupported corpus manifest")
    files = manifest["files"]
    ids = [item["id"] for item in files]
    if len(ids) != len(set(ids)) or any(not re.fullmatch(r"[a-zA-Z0-9_-]{1,40}", key) for key in ids):
        raise ValueError("Manifest contains invalid or duplicate PDF identifiers")
    return [item for item in files if not waves or item["wave"] in waves]


def png_dimensions(data):
    if data[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR" or len(data) < 24:
        raise ValueError("Poppler did not supply a PNG raster")
    return struct.unpack(">II", data[16:24])


def renderer_version():
    result = capture(["pdftoppm", "-v"])
    if result.returncode:
        raise ValueError("Cannot identify Poppler version")
    return (result.stderr or result.stdout).decode(errors="replace").splitlines()[0]


def render_pages(manifest, waves):
    renderer = renderer_version()
    root = Path(manifest["corpusRoot"]).resolve()
    rasters = RASTERS if manifest["cohort"] == "historical" else RASTERS / "holdout"
    rasters.mkdir(parents=True, exist_ok=True)
    for item in selected_files(manifest, waves):
        source = (root / item["path"]).resolve()
        if not source.is_relative_to(root) or digest(source.read_bytes()) != item["sha256"]:
            raise ValueError(f"Source changed after inventory for PDF {item['id']}")
        for number in range(1, item["pages"] + 1):
            key = f"{item['id']}-{number:02d}"
            image = rasters / f"{key}.png"
            meta = rasters / f"{key}.json"
            cached = read_json(meta) if meta.exists() and image.exists() else {}
            if (
                cached.get("sourceSha256") == item["sha256"]
                and cached.get("renderer") == renderer
                and cached.get("family") == item["family"]
                and cached.get("wave") == item["wave"]
            ):
                data = image.read_bytes()
                if digest(data) == cached["rasterSha256"]:
                    yield image, cached
                    continue
            result = capture(
                [
                    "pdftoppm", "-cropbox", "-f", str(number), "-l", str(number),
                    "-singlefile", "-png", "-scale-to", str(LONG_EDGE), str(source),
                ]
            )
            data = require_output(result, f"Poppler render for {key}")
            width, height = png_dimensions(data)
            if max(width, height) != LONG_EDGE:
                raise ValueError(f"Unexpected Poppler raster size for {key}")
            details = {
                "id": item["id"],
                "family": item["family"],
                "wave": item["wave"],
                "pageNumber": number,
                "width": width,
                "height": height,
                "sourceSha256": item["sha256"],
                "rasterSha256": digest(data),
                "renderer": renderer,
            }
            image.write_bytes(data)
            write_json(meta, details)
            yield image, details


def rust_command(options, input_path):
    return [
        str(options.binary.resolve()), "recognize", str(input_path),
        "--models-dir", str(options.models_dir.resolve()),
        "--ort-library", str(options.ort_library.resolve()), "--format", "json",
    ]


def validate_rust(data, expected):
    document = json.loads(data)
    if document["schemaVersion"] != 1 or not isinstance(document["models"], dict):
        raise ValueError("Unknown Rust output schema")
    pages = document["pages"]
    if len(pages) != len(expected):
        raise ValueError("Rust output page count differs from source")
    for number, (page, raster) in enumerate(zip(pages, expected), 1):
        width, height = raster["width"], raster["height"]
        if (page["pageNumber"], page["width"], page["height"]) != (number, width, height):
            raise ValueError("Rust page order or raster dimensions differ from source")
        if page["text"] != "\n".join(line["text"] for line in page["lines"]):
            raise ValueError("Rust page text differs from its ordered lines")
        if not isinstance(page["warnings"], list):
            raise ValueError("Rust page warnings must be a list")
        for line in page["lines"]:
            if not line["text"].strip() or not 0 <= line["confidence"] <= 1:
                raise ValueError("Invalid Rust line text or confidence")
            quad = line["quad"]
            if len(quad) != 4 or any(
                not (math.isfinite(x) and math.isfinite(y) and 0 <= x < width and 0 <= y < height)
                for x, y in quad
            ):
                raise ValueError("Rust line quad is outside the original raster")
            area = sum(
                x * next_y - next_x * y
                for (x, y), (next_x, next_y) in zip(quad, quad[1:] + quad[:1])
            )
            if area <= 0:
                raise ValueError("Rust line quad is degenerate or ordered counterclockwise")
    return pages


def tesseract_page(data, raster):
    words = []
    rows = {}
    columns = csv.DictReader(io.StringIO(data.decode("utf-8-sig")), delimiter="\t", quoting=csv.QUOTE_NONE)
    for row in columns:
        text = row["text"].strip()
        if row["level"] != "5" or not text:
            continue
        x, y, width, height = (int(row[key]) for key in ("left", "top", "width", "height"))
        x1, y1 = x + width - 1, y + height - 1
        if not (0 <= x <= x1 < raster["width"] and 0 <= y <= y1 < raster["height"]):
            raise ValueError("Tesseract word box is outside the original raster")
        words.append(
            {
                "text": text,
                "confidence": float(row["conf"]) / 100,
                "quad": [[x, y], [x1, y], [x1, y1], [x, y1]],
            }
        )
        key = tuple(row[field] for field in ("page_num", "block_num", "par_num", "line_num"))
        rows.setdefault(key, []).append(text)
    return {
        "pageNumber": raster["pageNumber"],
        "width": raster["width"],
        "height": raster["height"],
        "text": "\n".join(" ".join(row) for row in rows.values()),
        "lines": words,
        "warnings": [],
    }


def engine_attempt(command, parse, data=None):
    start = time.perf_counter()
    try:
        result = capture(command, data)
    except subprocess.TimeoutExpired:
        return {"milliseconds": round((time.perf_counter() - start) * 1000, 1), "error": "timeout"}
    duration = round((time.perf_counter() - start) * 1000, 1)
    try:
        output = require_output(result, "OCR process")
        return {"milliseconds": duration, "page": parse(output)}
    except (ValueError, KeyError, TypeError, IndexError) as error:
        return {
            "milliseconds": duration,
            "error": type(error).__name__,
            "stderr": result.stderr.decode(errors="replace")[-4000:],
            "detail": str(error),
        }


def paired_page(image, raster, options, prior):
    tesseract = [
        "tesseract", "stdin", "stdout", "--tessdata-dir", str(options.tessdata.resolve()),
        "-l", "rus+ukr+eng", "--oem", "1", "--psm", "3", "-c", "tessedit_create_tsv=1",
    ]

    def rust_page(data):
        page, = validate_rust(data, [raster])
        return {**page, "pageNumber": raster["pageNumber"]}

    reusable = prior.get((raster["id"], raster["pageNumber"]))
    if reusable and reusable["rasterSha256"] == raster["rasterSha256"] and "page" in reusable["engines"]["tesseract"]:
        baseline = {**reusable["engines"]["tesseract"], "reused": True}
    else:
        baseline = engine_attempt(tesseract, lambda data: tesseract_page(data, raster), image.read_bytes())
    return {
        **raster,
        "engines": {
            "rust": engine_attempt(rust_command(options, image), rust_page),
            "tesseract": baseline,
        },
    }


def summary(records, annotations):
    aggregate = {}
    details = {}
    for engine in ("rust", "tesseract"):
        attempts = [item["engines"][engine] for item in records]
        good = [attempt for attempt in attempts if "page" in attempt]
        timings = [attempt["milliseconds"] for attempt in good]
        scores, details[engine] = score_regions(records, annotations, engine)
        aggregate[engine] = {
            "expectedPages": len(records),
            "validPages": len(good),
            "failedPages": len(attempts) - len(good),
            "pagesWithText": sum(bool(attempt["page"]["text"].strip()) for attempt in good),
            "regions": sum(len(attempt["page"]["lines"]) for attempt in good),
            "reusedPages": sum(bool(attempt.get("reused")) for attempt in good),
            "coldP50Milliseconds": percentile(timings, 0.50),
            "coldP95Milliseconds": percentile(timings, 0.95),
            **scores,
        }
    return aggregate, details


def read_annotations(path):
    if not path.exists():
        print("No independent OCR region annotations available", file=sys.stderr)
        return []
    document = read_json(path)
    if document["schemaVersion"] != 1 or document["provenance"] != "independent-source-image":
        raise ValueError("Unknown annotation schema or provenance")
    return document["pages"]


def annotations_for(manifest, path):
    if manifest["cohort"] == "holdout" and (path == ANNOTATIONS or not path.is_file()):
        raise ValueError("Holdout runs require their own independent --annotations file")
    return read_annotations(path)


def run_environment(options):
    tesseract = shutil.which("tesseract")
    if tesseract is None:
        raise ValueError("Cannot find Tesseract")
    version = require_output(capture([tesseract, "--version"]), "Tesseract version")
    return {
        "machine": platform.machine(),
        "system": platform.system(),
        "rustBinarySha256": digest(options.binary.read_bytes()),
        "onnxRuntimeSha256": digest(options.ort_library.read_bytes()),
        "modelFiles": {
            file.relative_to(options.models_dir).as_posix(): digest(file.read_bytes())
            for file in sorted(options.models_dir.rglob("*"))
            if file.is_file() and file.suffix in {".onnx", ".yml", ".yaml", ".txt"}
        },
        "tesseract": {
            "version": version.decode(errors="replace").splitlines()[0],
            "binarySha256": digest(Path(tesseract).read_bytes()),
            "traineddataSha256": {
                language: digest((options.tessdata / f"{language}.traineddata").read_bytes())
                for language in ("rus", "ukr", "eng")
            },
            "settings": {"psm": 3, "oem": 1, "threadLimit": 1},
        },
    }


def publish(output, cases, annotations, manifest, environment):
    renderers = {item["renderer"] for item in cases}
    if len(renderers) != 1:
        raise ValueError("Expected at least one page and a consistent Poppler version")
    aggregate, details = summary(cases, annotations)
    write_json(output / "region-scores.private.json", details)
    families = {
        family: summary([item for item in cases if item["family"] == family], annotations)[0]
        for family in sorted({item["family"] for item in cases})
    }
    report = {
        "cohort": manifest["cohort"],
        "manifestSha256": digest(json.dumps(manifest, sort_keys=True).encode()),
        "waves": sorted({item["wave"] for item in cases}),
        "sourceFiles": len({item["id"] for item in cases}),
        "exactDuplicateRasters": len(cases) - len({item["rasterSha256"] for item in cases}),
        "rendering": {"longEdge": LONG_EDGE, "cropBox": True, "version": renderers.pop()},
        "environment": environment,
        "timing": "fresh process wall time includes model load; reused Tesseract pages retain original timings",
        "aggregate": aggregate,
        "families": families,
        "byWave": {
            wave: summary([item for item in cases if item["wave"] == wave], annotations)[0]
            for wave in sorted({item["wave"] for item in cases})
        },
    }
    write_json(output / "summary.json", report)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return int(not cases or any(engine["failedPages"] for engine in aggregate.values()))


def compare_run(options):
    manifest = read_json(options.manifest)
    annotations = annotations_for(manifest, options.annotations)
    environment = run_environment(options)
    reusable = {}
    for directory in options.reuse_tesseract:
        previous = read_json(directory / "summary.json")["environment"]
        if any(previous.get(key) != environment[key] for key in ("system", "machine", "tesseract")):
            raise ValueError("Tesseract reuse requires identical baseline environment")
        for entry in read_json(directory / "results.private.json")["pages"]:
            reusable.setdefault((entry["id"], entry["pageNumber"]), entry)
    cases = []
    for image, raster in render_pages(manifest, options.wave):
        cases.append(paired_page(image, raster, options, reusable))
        write_json(options.output / "results.private.json", {"schemaVersion": 1, "pages": cases})
        print(f"Compared PDF {raster['id']} page {raster['pageNumber']}", file=sys.stderr)
    if environment != run_environment(options):
        raise ValueError("Binary, models or baseline changed during the benchmark")
    return publish(options.output, cases, annotations, manifest, environment)


def combine_runs(options):
    manifest = read_json(options.manifest)
    annotations = annotations_for(manifest, options.annotations)
    manifest_sha256 = digest(json.dumps(manifest, sort_keys=True).encode())
    environment = None
    records = {}
    for directory in options.inputs:
        report = read_json(directory / "summary.json")
        if report["manifestSha256"] != manifest_sha256:
            raise ValueError("Cannot combine benchmark runs from different manifests")
        if environment is not None and report["environment"] != environment:
            raise ValueError("Cannot combine benchmark runs with different binaries, models or baseline")
        environment = report["environment"]
        for entry in read_json(directory / "results.private.json")["pages"]:
            key = (entry["id"], entry["pageNumber"])
            if key in records:
                raise ValueError("Cannot combine overlapping runs")
            records[key] = entry
    waves = {entry["wave"] for entry in records.values()}
    expected = {
        (item["id"], number)
        for item in selected_files(manifest, waves)
        for number in range(1, item["pages"] + 1)
    }
    if set(records) != expected:
        raise ValueError("Combined benchmark has missing or extra pages")
    cases = [entry for _, entry in sorted(records.items())]
    write_json(options.output / "results.private.json", {"schemaVersion": 1, "pages": cases})
    return publish(options.output, cases, annotations, manifest, environment)


def pdf_contract(options):
    manifest = read_json(options.manifest)
    expected = {item["id"]: [] for item in selected_files(manifest, options.wave)}
    for _, raster in render_pages(manifest, options.wave):
        expected[raster["id"]].append(raster)
    files = [item for item in manifest["files"] if item["id"] in expected]
    prior = {}
    if options.results:
        prior = {
            (item["id"], item["pageNumber"]): item["engines"]["rust"].get("page")
            for item in read_json(options.results)["pages"]
        }
    checks = []
    for item in files:
        path = Path(manifest["corpusRoot"]) / item["path"]
        result = capture(rust_command(options, path), timeout=900)
        require_output(result, f"Rust PDF contract for {item['id']}")
        pages = validate_rust(result.stdout, expected[item["id"]])
        if options.results and any(
            prior.get((item["id"], page["pageNumber"])) != page for page in pages
        ):
            raise ValueError(f"Rust PDF pages differ from the paired rasters for PDF {item['id']}")
        checks.append({"id": item["id"], "pages": len(pages)})
        print(f"Checked PDF {item['id']} ({len(pages)} pages)", file=sys.stderr)
    report = {
        "checkedFiles": len(checks),
        "checkedPages": sum(item["pages"] for item in checks),
        "exactRasterOutput": True if options.results else None,
    }
    if options.output:
        write_json(options.output, report)
    print(json.dumps(report))
    return int(not checks)


def corpus_default():
    return next(
        (path for path in (ROOT / "temp").iterdir()
         if unicodedata.normalize("NFC", path.name) == "счета апрель-май р"),
        ROOT / "temp" / "счета апрель-май р",
    )


def cli():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    prepare = commands.add_parser("inventory")
    prepare.add_argument("--corpus", type=Path)
    prepare.add_argument("--output", type=private_path, default=MANIFEST)
    render = commands.add_parser("render")
    compare = commands.add_parser("compare")
    combine = commands.add_parser("combine")
    contract = commands.add_parser("pdf-contract")
    for command in (render, compare, contract):
        command.add_argument("--manifest", type=private_path, default=MANIFEST)
        command.add_argument("--wave", action="append", type=int, choices=range(len(WAVES)))
    for command in (compare, contract):
        command.add_argument("--binary", type=Path, required=True)
        command.add_argument("--models-dir", type=Path, required=True)
        command.add_argument("--ort-library", type=Path, required=True)
    compare.add_argument("--tessdata", type=Path, default=ROOT / "storage" / "ocr")
    for command in (compare, combine):
        command.add_argument("--annotations", type=private_path, default=ANNOTATIONS)
        command.add_argument("--output", type=private_path, required=True)
    compare.add_argument("--reuse-tesseract", type=private_path, action="append", default=[])
    combine.add_argument("--manifest", type=private_path, default=MANIFEST)
    combine.add_argument("inputs", nargs="+", type=private_path)
    contract.add_argument("--results", type=private_path)
    contract.add_argument("--output", type=private_path)
    options = parser.parse_args()
    if options.command == "inventory":
        manifest = inventory(options.corpus or corpus_default())
        if options.output.exists() and manifest != read_json(options.output):
            raise ValueError("Historical manifest differs from existing frozen inventory")
        write_json(options.output, manifest)
        print(json.dumps({"files": len(manifest["files"]), "pages": sum(item["pages"] for item in manifest["files"])}))
        return 0
    if options.command == "render":
        count = sum(1 for _ in render_pages(read_json(options.manifest), options.wave))
        print(json.dumps({"renderedPages": count}))
        return int(not count)
    if options.command == "compare":
        return compare_run(options)
    if options.command == "combine":
        return combine_runs(options)
    return pdf_contract(options)


if __name__ == "__main__":
    try:
        sys.exit(cli())
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
