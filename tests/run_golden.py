#!/usr/bin/env python3
"""Run the human-review golden sentences against a running SignVision API."""

import argparse
import json
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    args = parser.parse_args()

    cases = [
        json.loads(line)
        for line in (Path(__file__).with_name("golden.jsonl")).read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    failures = 0
    for index, case in enumerate(cases, start=1):
        body = json.dumps({"text": case["text"], "language": case["language"]}).encode("utf-8")
        request = Request(
            f"{args.base_url.rstrip('/')}/process",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urlopen(request, timeout=12) as response:
                result = json.loads(response.read().decode("utf-8"))
            glosses = [item["gloss"]["gloss"] for item in result.get("results", [])]
            passed = result.get("success") is True
        except HTTPError as error:
            print(f"{index:02d}: HTTP ERROR {error.code}")
            failures += 1
            continue
        except URLError:
            print(f"{index:02d}: NETWORK ERROR")
            failures += 1
            continue

        print(f"{index:02d}: {'OK' if passed else 'ERROR'} {glosses!r} ({case['review_status']})")
        failures += not passed

    print(f"Completed {len(cases)} cases; {failures} request(s) failed. Glosses are not automatically certified.")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
