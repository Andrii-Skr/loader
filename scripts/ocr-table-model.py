"""Offline SLANet table experiment. Install rapid_table==3.0.2 in the OCR virtualenv.

Usage: python scripts/ocr-table-model.py IMAGE_DIRECTORY OUTPUT_DIRECTORY [FILENAME_REGEX]
Public model weights must be downloaded before running in an offline environment.
Source PDFs/images are never modified. No inference service is used.
"""

import json
import re
import sys
from html.parser import HTMLParser
from pathlib import Path

import cv2
import numpy as np
from rapid_table import ModelType, RapidTable, RapidTableInput
from rapidocr import LangRec, ModelType as OCRModelType, OCRVersion


class Rows(HTMLParser):
    def __init__(self):
        super().__init__()
        self.rows = []
        self.row = None
        self.cell = None

    def handle_starttag(self, tag, attrs):
        if tag == "tr":
            self.row = []
        if tag in ("td", "th"):
            self.cell = {"text": "", **dict(attrs)}

    def handle_data(self, data):
        if self.cell is not None:
            self.cell["text"] += data

    def handle_endtag(self, tag):
        if tag in ("td", "th") and self.cell is not None:
            if self.row is not None:
                self.row.append(self.cell)
            self.cell = None
        if tag == "tr" and self.row is not None:
            self.rows.append(self.row)
            self.row = None


def table_regions(image):
    height, width = image.shape[:2]
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    dark = cv2.threshold(gray, 185, 255, cv2.THRESH_BINARY_INV)[1]
    horizontal = cv2.morphologyEx(dark, cv2.MORPH_OPEN, np.ones((1, max(30, width // 16)), np.uint8))
    vertical = cv2.morphologyEx(dark, cv2.MORPH_OPEN, np.ones((max(15, height // 120), 1), np.uint8))
    grid = cv2.dilate(horizontal | vertical, np.ones((5, 5), np.uint8))
    contours = cv2.findContours(grid, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)[0]
    regions = []
    for contour in contours:
        x, y, w, h = cv2.boundingRect(contour)
        if w < width * 0.5 or h < height * 0.02:
            continue
        regions.append((max(0, x - 8), max(0, y - 8), min(width, x + w + 8), min(height, y + h + 8)))
    return sorted(regions, key=lambda box: box[1])


directory = Path(sys.argv[1])
output = Path(sys.argv[2])
selected = sys.argv[3] if len(sys.argv) > 3 else ""
output.mkdir(parents=True, exist_ok=True)
engine = RapidTable(RapidTableInput(
    model_type=ModelType.SLANETPLUS,
    engine_cfg={"intra_op_num_threads": 2, "inter_op_num_threads": 2},
    ocr_params={
        "Det.ocr_version": OCRVersion.PPOCRV5,
        "Det.model_type": OCRModelType.SERVER,
        "Rec.ocr_version": OCRVersion.PPOCRV5,
        "Rec.lang_type": LangRec.ESLAV,
        "Rec.model_type": OCRModelType.MOBILE,
        "Global.model_root_dir": str(directory / "models"),
        "EngineConfig.onnxruntime.intra_op_num_threads": 2,
        "EngineConfig.onnxruntime.inter_op_num_threads": 2,
    },
))
records = []
for entry in json.loads((directory / "manifest.json").read_text()):
    if selected and not re.search(selected, entry["name"]):
        continue
    image = cv2.imread(str(directory / entry["file"]))
    tables = []
    for index, box in enumerate(table_regions(image)):
        x1, y1, x2, y2 = box
        crop = image[y1:y2, x1:x2]
        result = engine(crop)
        html = result.pred_htmls[0]
        rows = Rows()
        rows.feed(html)
        stem = f'{Path(entry["file"]).stem}-{index}'
        (output / f'{stem}.html').write_text(html)
        cv2.imwrite(str(output / f'{stem}.png'), crop)
        tables.append({
            "region": box,
            "rows": rows.rows,
            "cells": result.cell_bboxes[0].tolist(),
            "logic": result.logic_points[0].tolist(),
            "seconds": result.elapse,
        })
    records.append({**entry, "tables": tables})
    (output / "results.json").write_text(json.dumps(records, ensure_ascii=False, indent=2))
    print(json.dumps({"file": entry["name"], "page": entry["page"], "tables": [t["rows"] for t in tables]}, ensure_ascii=False), flush=True)
