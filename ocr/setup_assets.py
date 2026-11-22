#!/usr/bin/env python3
"""Install the pinned macOS arm64 OCR assets, verifying each before publication."""

import argparse
import hashlib
import json
from pathlib import Path
import platform
import shutil
import sys
import tarfile
import tempfile
from urllib.request import urlopen


OCR_DIR = Path(__file__).resolve().parent


def sha256(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def verify(path, expected, name):
    if sha256(path) != expected:
        raise ValueError(f"SHA-256 mismatch for {name}")


def fetch(target, url, local_source=None):
    source = local_source.open("rb") if local_source else urlopen(url, timeout=60)
    with source, target.open("wb") as output:
        shutil.copyfileobj(source, output)


def install(destination, offline_dir):
    manifest = json.loads((OCR_DIR / "assets.lock.json").read_text(encoding="utf-8"))
    destination.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".setup-", dir=destination) as directory:
        staging = Path(directory)
        for role, model in manifest["models"].items():
            for name, checksum in model["files"].items():
                relative = Path(role) / name
                output = destination / "models" / relative
                if output.is_file() and sha256(output) == checksum:
                    continue
                url = (
                    f"https://huggingface.co/PaddlePaddle/{model['repository']}"
                    f"/resolve/{model['revision']}/{name}"
                )
                asset = staging / name
                fetch(asset, url, offline_dir / relative if offline_dir else None)
                verify(asset, checksum, relative)
                output.parent.mkdir(parents=True, exist_ok=True)
                asset.replace(output)

        runtime = manifest["runtime"]
        library = runtime["library"]
        output = destination / "runtime" / library
        if output.is_file() and sha256(output) == runtime["librarySha256"]:
            return
        name = runtime["archive"]
        archive = staging / name
        url = (
            "https://github.com/microsoft/onnxruntime/releases/download"
            f"/v{runtime['version']}/{name}"
        )
        fetch(archive, url, offline_dir / name if offline_dir else None)
        verify(archive, runtime["archiveSha256"], name)
        asset = staging / library
        with tarfile.open(archive, "r:gz") as package:
            member = package.getmember(f"{name.removesuffix('.tgz')}/lib/{library}")
            if not member.isfile():
                raise ValueError(f"Expected a regular file for {library}")
            with package.extractfile(member) as source, asset.open("wb") as target:
                shutil.copyfileobj(source, target)
        verify(asset, runtime["librarySha256"], library)
        output.parent.mkdir(parents=True, exist_ok=True)
        asset.replace(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--destination", type=Path, default=OCR_DIR.parent / "tmp" / "ocr-assets"
    )
    parser.add_argument(
        "--offline-dir", type=Path, help="Use a local copy of the pinned upstream files"
    )
    args = parser.parse_args()
    if (platform.system(), platform.machine()) != ("Darwin", "arm64"):
        parser.error("the pinned runtime package is for macOS arm64")
    try:
        install(args.destination, args.offline_dir)
    except (OSError, ValueError, KeyError, tarfile.TarError) as error:
        parser.exit(1, f"Asset setup failed: {error}\n")
    print(f"Verified OCR assets: {args.destination.resolve()}")


if __name__ == "__main__":
    main()
