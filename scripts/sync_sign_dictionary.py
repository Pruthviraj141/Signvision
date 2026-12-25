#!/usr/bin/env python3
"""Copy the canonical backend sign dictionary to its frontend mirrors."""

import json
import shutil
from pathlib import Path
from urllib.parse import unquote, urlparse


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "backend" / "data" / "sign_language_data.json"
DESTINATIONS = (
    ROOT / "data" / "sign_language_data.json",
    ROOT / "Application" / "src" / "data" / "sign_language_data.json",
    ROOT / "web" / "src" / "data" / "sign_language_data.json",
)
ASSET_SOURCE = ROOT / "data" / "Initial-sigml-files"
ASSET_DESTINATION = ROOT / "web" / "public" / "signs"


def main() -> None:
    data = json.loads(SOURCE.read_text(encoding="utf-8"))
    for destination in DESTINATIONS:
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(SOURCE, destination)
        print(f"Synced {destination.relative_to(ROOT)}")

    ASSET_DESTINATION.mkdir(parents=True, exist_ok=True)
    assets = list(ASSET_SOURCE.glob("*.sigml"))
    for asset in assets:
        shutil.copy2(asset, ASSET_DESTINATION / asset.name)

    missing = []
    for word, entry in data.items():
        filename = Path(unquote(urlparse(entry.get("s3_url") or "").path)).name
        if not filename or not (ASSET_SOURCE / filename).is_file():
            missing.append((word, filename or "<no filename>"))
    print(f"Copied {len(assets)} SiGML files ({sum(asset.stat().st_size for asset in assets)} bytes) to web/public/signs")
    print(f"Dictionary entries without a local SiGML file: {len(missing)}")
    for word, filename in missing:
        print(f"  {word}: {filename}")


if __name__ == "__main__":
    main()
