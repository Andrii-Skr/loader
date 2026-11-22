#!/usr/bin/env python3
"""Compare fixed Rust crop tensors with local ONNX/Paddle preprocessing references.

Optional diagnostic dependencies: numpy, opencv-python-headless, onnxruntime, pyyaml.
All documents and predictions stay local; stdout contains aggregate counts only.
Resize/warp references derive from Apache-2.0 PaddleX/PaddleOCR implementations:
PaddleX processors.py blob cbde2ef2644d6ea9fc69a220e8a4bf6ecebbdab0;
PaddleOCR v3.7.0 tools/infer/utility.py blob fb4833459b845f00bfd4cde2c4d1b6e47395406d.
"""

import argparse
import hashlib
import json
import math
from pathlib import Path

import cv2
import numpy as np
import onnxruntime as ort
import yaml

from scoring import distance, normalize


ROOT = Path(__file__).resolve().parents[2]


def read_json(path):
    return Path(path).read_text(encoding="utf-8")


def decode(scores, dictionary):
    indices = scores.argmax(-1).ravel()
    confidence = scores.max(-1).ravel()
    selected = (indices != 0) & np.r_[True, indices[1:] != indices[:-1]]
    text = "".join(dictionary[index] for index in indices[selected]).strip()
    return text, float(confidence[selected].mean()) if selected.any() else 0.0


def recognition_tensor(image, width=None):
    height, source_width = image.shape[:2]
    if width is None:
        width = min(3200, max(320, int(48 * max(320 / 48, source_width / height))))
    resized_width = min(width, math.ceil(48 * source_width / height))
    resized = cv2.resize(image, (resized_width, 48)).astype("float32")
    normalized = (resized.transpose(2, 0, 1) / 255 - 0.5) / 0.5
    padded = np.zeros((3, 48, width), dtype=np.float32)
    padded[:, :, :resized_width] = normalized
    return padded[None]


def upstream_crop(image, quad):
    points = np.asarray(quad, dtype=np.float32)
    width = int(max(np.linalg.norm(points[0] - points[1]), np.linalg.norm(points[2] - points[3])))
    height = int(max(np.linalg.norm(points[0] - points[3]), np.linalg.norm(points[1] - points[2])))
    if min(width, height) < 2:
        raise ValueError("Degenerate reference crop")
    target = np.float32([[0, 0], [width, 0], [width, height], [0, height]])
    transform = cv2.getPerspectiveTransform(points, target)
    crop = cv2.warpPerspective(
        image, transform, (width, height), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE
    )
    return np.rot90(crop) if height / width >= 1.5 else crop


def score_variants(results, labels):
    summary = {}
    for variant in sorted({key for result in results for key in result["variants"]}):
        summary[variant] = {}
        for kind in ("number", "text"):
            selected = [result for result in results if labels.get(result["id"], {}).get("kind") == kind]
            exact = 0
            edits = 0
            for result in selected:
                expected = normalize(labels[result["id"]]["text"])
                actual = normalize(result["variants"][variant]["text"])
                exact += ("".join(expected.split()) == "".join(actual.split())) if kind == "number" else (expected == actual)
                edits += distance(expected, actual)
            summary[variant][kind] = {"total": len(selected), "exact": exact, "characterEdits": edits}
    return summary


def compare(options):
    cases = json.loads(read_json(options.cases))
    ids = [case["id"] for case in cases]
    if len(ids) != len(set(ids)):
        raise ValueError("Duplicate crop identifiers")
    rust = {record["id"]: record for record in json.loads(read_json(options.rust_dir / "readings.private.json"))}
    labels = {}
    if options.labels:
        entries = json.loads(read_json(options.labels))
        labels = {entry["id"]: entry for entry in entries}
    output = options.output.resolve()
    if not output.is_relative_to(ROOT / "tmp"):
        raise ValueError("Private diagnostic outputs must stay under ignored tmp")
    output.mkdir(parents=True, exist_ok=False)
    ort.disable_telemetry_events()
    settings = ort.SessionOptions()
    settings.intra_op_num_threads = 2
    settings.log_severity_level = 3
    sessions = {}
    dictionaries = {}
    model_hashes = {}
    for role, folder in (("primary", "recognizer"), ("secondary", "header_recognizer")):
        directory = options.models_dir / folder
        model = directory / "inference.onnx"
        model_hashes[role] = hashlib.sha256(model.read_bytes()).hexdigest()
        sessions[role] = ort.InferenceSession(str(model), sess_options=settings, providers=["CPUExecutionProvider"])
        config = yaml.safe_load((directory / "inference.yml").read_text())
        dictionaries[role] = [""] + config["PostProcess"]["character_dict"] + [" "]
    results = []
    tensor_checks = []
    for case in cases:
        key = case["id"]
        source_hash = hashlib.sha256(Path(case["image"]).read_bytes()).hexdigest()
        for expected_hash in (case.get("rasterSha256"), rust[key].get("rasterSha256")):
            if expected_hash and source_hash != expected_hash:
                raise ValueError("Source raster checksum differs from crop results")
        if "quad" in rust[key] and not np.allclose(case["quad"], rust[key]["quad"], atol=0.002, rtol=0):
            raise ValueError("Source crop quad differs from exported tensor provenance")
        source = cv2.imread(case["image"])
        pixels = cv2.imread(str(options.rust_dir / f"{key}.png"))
        if source is None or pixels is None:
            raise ValueError("Cannot read source or exported crop")
        reference = upstream_crop(source, case["quad"])
        result = {"id": key, "rasterSha256": source_hash, "variants": {}}
        for role, session in sessions.items():
            meta = rust[key][role]
            dictionary = dictionaries[role]
            tensor = np.fromfile(options.rust_dir / f"{key}.{role}.input.f32", dtype="<f4").reshape(1, 3, 48, meta["inputWidth"])
            scores = np.fromfile(options.rust_dir / f"{key}.{role}.scores.f32", dtype="<f4").reshape(1, meta["steps"], meta["classes"])
            replay = session.run(None, {session.get_inputs()[0].name: tensor})[0]
            same_pixels = recognition_tensor(pixels, meta["inputWidth"])
            raw_text, _ = decode(replay, dictionary)
            tensor_checks.append({
                "id": key, "role": role,
                "inputMaxAbsoluteError": float(np.abs(tensor - same_pixels).max()),
                "scoresMaxAbsoluteError": float(np.abs(scores - replay).max()),
                "rawGreedyDiffersFromRustText": raw_text != meta["text"],
            })
            variants = {
                "same-tensor": tensor,
                "rust-pixels-paddlex-width": recognition_tensor(pixels),
                "upstream-warp": recognition_tensor(reference),
            }
            for name, candidate in variants.items():
                predicted = replay if name == "same-tensor" else session.run(None, {session.get_inputs()[0].name: candidate})[0]
                text, confidence = decode(predicted, dictionary)
                result["variants"][f"{role}-{name}"] = {
                    "text": text, "confidence": confidence, "inputWidth": candidate.shape[-1]
                }
        results.append(result)
    summary = {
        "cases": len(cases), "onnxRuntime": ort.__version__, "opencv": cv2.__version__,
        "casesSha256": hashlib.sha256(options.cases.read_bytes()).hexdigest(), "modelSha256": model_hashes,
        "maximumSamePixelsInputError": max((check["inputMaxAbsoluteError"] for check in tensor_checks), default=0),
        "maximumSameTensorScoresError": max((check["scoresMaxAbsoluteError"] for check in tensor_checks), default=0),
        "rawGreedyRustTextDifferences": sum(check["rawGreedyDiffersFromRustText"] for check in tensor_checks),
        "note": "Raw reference CTC does not apply Loader's intentional padding-suffix suppression. Width and source-warp variants are separate experiments, not tensor parity.",
        "labeledVariants": score_variants(results, labels),
    }
    for filename, value in (("results.private.json", results), ("tensor-checks.json", tensor_checks), ("summary.json", summary)):
        (output / filename).write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(summary))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", type=Path, required=True)
    parser.add_argument("--rust-dir", type=Path, required=True)
    parser.add_argument("--models-dir", type=Path, required=True)
    parser.add_argument("--labels", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    compare(parser.parse_args())
