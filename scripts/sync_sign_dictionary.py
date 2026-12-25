#!/usr/bin/env python3
"""Copy the canonical backend sign dictionary to its frontend mirrors."""

import json
import shutil
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "backend" / "data" / "sign_language_data.json"
DESTINATIONS = (
    ROOT / "data" / "sign_language_data.json",
    ROOT / "Application" / "src" / "data" / "sign_language_data.json",
)


def main() -> None:
    json.loads(SOURCE.read_text(encoding="utf-8"))
    for destination in DESTINATIONS:
        shutil.copyfile(SOURCE, destination)
        print(f"Synced {destination.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
