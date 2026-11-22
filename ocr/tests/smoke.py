#!/usr/bin/env python3
"""Run CLI acceptance against the pinned models using fictional documents."""

import argparse
import json
from pathlib import Path
import subprocess
import tempfile

from PIL import Image, ImageDraw, ImageFont
from pypdf import PdfReader, PdfWriter


def invoice(font_path, number):
    page = Image.new("RGB", (1200, 1600), "white")
    draw = ImageDraw.Draw(page)
    heading = ImageFont.truetype(font_path, 58)
    body = ImageFont.truetype(font_path, 42)
    draw.text((100, 125), "СЧЕТ НА ОПЛАТУ", fill="black", font=heading)
    for y, text in [
        (300, f"Invoice {number}"),
        (480, "Рахунок на оплату"),
        (630, "Підсумок Київ"),
        (780, "TEST DOCUMENT"),
        (980, "1   1000.00   1000.00"),
    ]:
        draw.text((100, y), text, fill="black", font=body)
    return page


def assert_geometry(result, count):
    assert result["schemaVersion"] == 1
    assert set(result["models"]) == {"detector", "recognizer", "orientation", "headerRecognizer"}
    pages = result["pages"]
    assert [page["pageNumber"] for page in pages] == list(range(1, count + 1))
    for page in pages:
        for line in page["lines"]:
            assert line["text"]
            assert 0 <= line["confidence"] <= 1
            assert len(line["quad"]) == 4
            assert all(
                0 <= x < page["width"] and 0 <= y < page["height"] for x, y in line["quad"]
            ), "quad escaped the source raster"
    return pages


def number_center(page, number):
    matching = [line["quad"] for line in page["lines"] if number in line["text"]]
    assert len(matching) == 1, f"expected exactly one region for {number}"
    return [sum(value) / 4 for value in zip(*matching[0])]


def smoke(args, directory):
    command = [
        args.cli,
        "recognize",
        "--models-dir",
        args.models_dir,
        "--ort-library",
        args.ort_library,
    ]

    def invoke(path, *options, code=0):
        result = subprocess.run(
            [*command, path, *options], capture_output=True, timeout=90
        )
        assert result.returncode == code, result.stderr.decode(errors="replace")
        if code:
            assert not result.stdout and result.stderr
        return result.stdout

    def recognize(path, count):
        return assert_geometry(json.loads(invoke(path, "--format", "json")), count)

    source = invoice(args.font, "10022")
    source_file = directory / "Синтетический счёт.png"
    source.save(source_file)
    [page] = recognize(source_file, 1)
    assert all(text in page["text"] for text in ("СЧЕТ", "Invoice 10022", "Рахунок", "Київ"))
    x, y = number_center(page, "10022")
    width, height = source.size
    rotations = [
        (Image.Transpose.ROTATE_90, (y, width - 1 - x)),
        (Image.Transpose.ROTATE_180, (width - 1 - x, height - 1 - y)),
        (Image.Transpose.ROTATE_270, (height - 1 - y, x)),
    ]
    for index, (rotation, expected) in enumerate(rotations, 1):
        rotated = directory / f"rotation-{index}.png"
        source.transpose(rotation).save(rotated)
        [page] = recognize(rotated, 1)
        center = number_center(page, "10022")
        assert all(abs(a - b) < 12 for a, b in zip(center, expected)), (
            "number box did not map back to its original raster coordinates"
        )

    dense = Image.new("RGB", (1000, 1400), "white")
    draw = ImageDraw.Draw(dense)
    dense_font = ImageFont.truetype(args.font, 36)
    for index in range(22):
        draw.text(
            (55, 128 + index * 52),
            "ТЕСТОВЫЙ СЧЁТ   Кількість   Quantity   1234,56",
            fill="black",
            font=dense_font,
            anchor="ls",
        )
    dense_file = directory / "dense-quarter-turn.png"
    dense.transpose(Image.Transpose.ROTATE_90).save(dense_file)
    [dense_page] = recognize(dense_file, 1)
    assert dense_page["text"].count("1234,56") == 22

    jpeg = directory / "scan.jpg"
    source.save(jpeg, quality=88)
    [page] = recognize(jpeg, 1)
    assert "Invoice 10022" in page["text"]

    pdf = directory / "packet.pdf"
    blank = Image.new("RGB", source.size, "white")
    source.save(
        pdf, save_all=True, append_images=[blank, invoice(args.font, "804466")], resolution=150
    )
    first, second, third = recognize(pdf, 3)
    assert "10022" in first["text"] and "804466" in third["text"]
    assert second["text"] == "" and second["lines"] == []
    text = invoke(pdf).decode("utf-8").split("\n\f\n")
    assert len(text) == 3 and not text[1] and "804466" in text[2]

    encrypted = directory / "encrypted.pdf"
    writer = PdfWriter(clone_from=PdfReader(pdf))
    writer.encrypt("synthetic password")
    with encrypted.open("wb") as output:
        writer.write(output)
    invoke(encrypted, code=1)

    corrupt = directory / "corrupt.pdf"
    corrupt.write_bytes(b"%PDF-1.7\n")
    invoke(corrupt, code=1)
    invoke(source_file, "--models-dir", directory / "absent", code=2)
    invoke(source_file, "--ort-library", source_file, code=2)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", type=Path, required=True)
    parser.add_argument("--models-dir", type=Path, required=True)
    parser.add_argument("--ort-library", type=Path, required=True)
    parser.add_argument("--font", default="/System/Library/Fonts/Supplemental/Arial.ttf")
    with tempfile.TemporaryDirectory(prefix="loader-ocr-smoke-") as temporary:
        smoke(parser.parse_args(), Path(temporary))
    print("Pinned-model CLI smoke passed")
