"""Local comparison tool; never submits documents to an external service.

Install rapidocr==3.10.0 and onnxruntime==1.31.1 into a separate virtualenv.
Models download on first use; run once on a dummy image before processing private files.
Usage: python scripts/ocr-rapidocr.py IMAGE_DIRECTORY OUTPUT_JSON [FILE_SUBSTRING] [cyrillic|eslav]
"""

import json
import sys
import time
from pathlib import Path

from rapidocr import LangRec, ModelType, OCRVersion, RapidOCR

directory = Path(sys.argv[1])
output = Path(sys.argv[2])
selected = sys.argv[3] if len(sys.argv) > 3 else ""
language = sys.argv[4] if len(sys.argv) > 4 else "cyrillic"
if language not in ("cyrillic", "eslav"):
    raise ValueError("Recognition language must be cyrillic or eslav")
engine = RapidOCR(params={
    "Det.ocr_version": OCRVersion.PPOCRV5,
    "Det.model_type": ModelType.SERVER,
    "Rec.ocr_version": OCRVersion.PPOCRV5,
    "Rec.lang_type": LangRec.CYRILLIC if language == "cyrillic" else LangRec.ESLAV,
    "Rec.model_type": ModelType.MOBILE,
    "Global.model_root_dir": str(directory / "models"),
    "Global.max_side_len": 2400,
    "EngineConfig.onnxruntime.intra_op_num_threads": 2,
    "EngineConfig.onnxruntime.inter_op_num_threads": 2,
})
records = []
for entry in json.loads((directory / "manifest.json").read_text()):
    if selected and selected not in entry["name"]:
        continue
    started = time.monotonic()
    result = engine(str(directory / entry["file"]))
    words = []
    if result.txts is not None:
        for text, box, score in zip(result.txts, result.boxes, result.scores):
            words.append({
                "text": text,
                "x": float(min(point[0] for point in box)),
                "y": float(min(point[1] for point in box)),
                "height": max(1, float(max(point[1] for point in box) - min(point[1] for point in box))),
                "confidence": float(score),
            })
    records.append({**entry, "words": words, "milliseconds": round((time.monotonic() - started) * 1000)})
    output.write_text(json.dumps(records, ensure_ascii=False, indent=2))
    print(f'{entry["name"]} page {entry["page"]}: {len(words)} boxes', flush=True)
