"""Record today's SQLite-qmd results as the parity baseline (run before any storage change).

Runs the installed `qmd` as a subprocess against the real index and writes baseline.json.
`rel_path` is the `file` field of each result (qmd://collection/relative-path; the baseline keeps the old scheme, test_parity.py compares without it).
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

QMD = "/Users/yakubrabiutheen/.local/bin/qmd"
OUT = Path(__file__).with_name("baseline.json")

QUERIES = [
    ("echo-alger", ["search", "L'Écho d'Alger", "-n", "3", "--format", "json"]),
    ("al-umma", ["search", "Al-Umma", "-n", "3", "--format", "json"]),
    ("ben-badis-shihab", ["search", "Ben Badis Shihab", "-n", "3", "--format", "json"]),
    ("ocr-typo", ["search", "UEcho d'Alger", "-n", "3", "--format", "json"]),
    (
        "radio-query",
        [
            "query",
            "--intent",
            "How Algerian listeners received the 1939 radio propaganda war",
            "--lex",
            "Radio-Bari Radio-Algiers war of the waves",
            "--vec",
            "Algerians were not persuaded by competing French and Italian radio propaganda",
            "-n",
            "3",
            "--format",
            "json",
        ],
    ),
]
GET_ARGV = ["get", "#55cb55:8274:22", "--no-line-numbers"]


def run(argv: list[str]) -> str:
    proc = subprocess.run([QMD, *argv], capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        sys.exit(f"qmd {argv} failed ({proc.returncode}): {proc.stderr}")
    return proc.stdout


def main() -> None:
    queries = []
    shapes: dict[str, list[str]] = {}
    for name, argv in QUERIES:
        results = json.loads(run(argv))
        top = [
            {"docid": r["docid"], "line": r["line"], "rel_path": r["file"]} for r in results[:3]
        ]
        if len(top) != 3:
            sys.exit(f"{name}: expected 3 hits, got {len(top)}")
        queries.append({"name": name, "argv": argv, "top": top})
        shapes.setdefault(argv[0], sorted(results[0].keys()))
    baseline = {
        "queries": queries,
        "get": {"argv": GET_ARGV, "text": run(GET_ARGV)},
        "shapes": shapes,
    }
    OUT.write_text(json.dumps(baseline, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
