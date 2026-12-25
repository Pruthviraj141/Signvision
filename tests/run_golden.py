#!/usr/bin/env python3
"""Run the human-review golden sentences against a running SignVision API."""

import argparse
import json
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", default="http://127.0.0.1:8000")
    parser.add_argument("--delay", type=float, default=0, help="Seconds to wait between requests")
    args = parser.parse_args()
    if args.delay < 0:
        parser.error("--delay must be zero or greater")

    cases = [
        json.loads(line)
        for line in (Path(__file__).with_name("golden.jsonl")).read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    failures = 0
    changed = 0
    unavailable_baselines = 0
    for index, case in enumerate(cases, start=1):
        if args.delay and index > 1:
            time.sleep(args.delay)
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

        baseline = case.get("baseline_glosses")
        if baseline is None:
            comparison = case.get("baseline_status", "baseline unavailable")
            unavailable_baselines += 1
        else:
            is_changed = glosses != baseline
            comparison = "baseline changed" if is_changed else "baseline match"
            changed += is_changed
        error = result.get("error")
        error_note = f"; error={error!r}" if error and not passed else ""
        print(
            f"{index:02d}: {'OK' if passed else 'ERROR'} {glosses!r} "
            f"({comparison}; {case['review_status']}{error_note})"
        )
        if baseline is not None and glosses != baseline:
            print(f"    baseline={baseline!r}")
        failures += not passed

    print(
        f"Completed {len(cases)} cases; {failures} request(s) failed, "
        f"{changed} baseline changed, {unavailable_baselines} baseline(s) unavailable. "
        "Glosses are not automatically certified."
    )
    return 1 if failures or changed else 0


if __name__ == "__main__":
    raise SystemExit(main())
