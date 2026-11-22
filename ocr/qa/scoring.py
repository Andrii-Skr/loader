"""Score independently transcribed regions in the original raster coordinates."""

import math
import re
import unicodedata


def normalize(text):
    return " ".join(unicodedata.normalize("NFC", text).split())


def distance(reference, prediction):
    row = list(range(len(prediction) + 1))
    for index, expected in enumerate(reference, 1):
        next_row = [index]
        for position, actual in enumerate(prediction, 1):
            next_row.append(
                min(
                    row[position] + 1,
                    next_row[position - 1] + 1,
                    row[position - 1] + (expected != actual),
                )
            )
        row = next_row
    return row[-1]


def recognize_region(lines, box):
    left, top, right, bottom = box
    contents = []
    for line in lines:
        quad = line["quad"]
        center_x = sum(x for x, _ in quad) / 4
        center_y = sum(y for _, y in quad) / 4
        if left <= center_x < right and top <= center_y < bottom:
            contents.append(line["text"])
    return normalize(" ".join(contents))


def score_regions(records, annotation_entries, engine):
    pages = {(item["id"], item["pageNumber"]): item for item in records}
    totals = {
        "annotatedPages": 0,
        "annotatedRegions": 0,
        "unavailableRegions": 0,
        "characterEdits": 0,
        "referenceCharacters": 0,
        "wordEdits": 0,
        "referenceWords": 0,
        "printedNumbers": 0,
        "exactPrintedNumbers": 0,
        "blankRegions": 0,
        "blankRegionsWithText": 0,
    }
    details = []
    for entry in annotation_entries:
        record = pages.get((entry["id"], entry["pageNumber"]))
        if record is None:
            continue
        if entry["rasterSha256"] != record["rasterSha256"]:
            raise ValueError("Annotation raster checksum differs from benchmark raster")
        totals["annotatedPages"] += bool(entry["regions"])
        page = record["engines"][engine].get("page")
        for region in entry["regions"]:
            totals["annotatedRegions"] += 1
            x0, y0, x1, y1 = region["box"]
            if not (0 <= x0 < x1 <= record["width"] and 0 <= y0 < y1 <= record["height"]):
                raise ValueError("Annotation region is outside the raster")
            if page is None:
                totals["unavailableRegions"] += 1
            expected = normalize(region["text"])
            actual = recognize_region(page["lines"], region["box"]) if page else ""
            character_edits = distance(expected, actual)
            word_edits = distance(expected.split(), actual.split())
            totals["characterEdits"] += character_edits
            totals["referenceCharacters"] += len(expected)
            totals["wordEdits"] += word_edits
            totals["referenceWords"] += len(expected.split())
            if region["kind"] == "number":
                totals["printedNumbers"] += 1
                totals["exactPrintedNumbers"] += (
                    page is not None and re.sub(r"\s+", "", expected) == re.sub(r"\s+", "", actual)
                )
            if region["kind"] == "blank":
                totals["blankRegions"] += 1
                totals["blankRegionsWithText"] += bool(actual)
            details.append(
                {
                    "id": entry["id"],
                    "pageNumber": entry["pageNumber"],
                    "label": region["label"],
                    "expected": expected,
                    "actual": actual,
                    "characterEdits": character_edits,
                    "wordEdits": word_edits,
                }
            )
    for rate, errors, reference in (
        ("cer", "characterEdits", "referenceCharacters"),
        ("wer", "wordEdits", "referenceWords"),
        ("printedNumberAccuracy", "exactPrintedNumbers", "printedNumbers"),
    ):
        totals[rate] = totals[errors] / totals[reference] if totals[reference] else None
    return totals, details


def percentile(values, fraction):
    if not values:
        return None
    ordered = sorted(values)
    return round(ordered[math.ceil(len(ordered) * fraction) - 1], 1)
