"""Parity check against baseline.json recorded from the SQLite qmd. Run with QMD_PARITY=1."""

from __future__ import annotations

import contextlib
import io
import json
import os
import re
from pathlib import Path

import pytest

from qmd_next import cli

pytestmark = pytest.mark.skipif(
    os.environ.get("QMD_PARITY") != "1", reason="set QMD_PARITY=1 to compare against the baseline"
)

BASELINE = json.loads(Path(__file__).with_name("baseline.json").read_text(encoding="utf-8"))


def _run(argv: list[str]) -> str:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        code = cli.main(argv)
    assert code in (0, None), f"qmd {argv} exited {code}"
    return buf.getvalue()


def test_runs_against_lancedb():
    status = json.loads(_run(["status", "--json"]))
    assert status["store_path"].endswith("qmd.lancedb"), status["store_path"]
    assert status.get("store_version") is not None


@pytest.mark.parametrize("q", BASELINE["queries"], ids=lambda q: q["name"])
def test_query_parity(q):
    results = json.loads(_run(q["argv"]))
    expected = q["top"]
    assert results, "no results"
    first = (results[0]["file"], results[0]["line"])
    assert first == (expected[0]["rel_path"], expected[0]["line"])
    got = {(r["file"], r["line"]) for r in results[:3]}
    assert got == {(t["rel_path"], t["line"]) for t in expected}
    kind = q["argv"][0]
    assert sorted(results[0].keys()) == BASELINE["shapes"][kind]


def _strip_docid(header: str) -> str:
    """Drop the `#xxxxxx` docid token from the header line (docids change after migration)."""
    return re.sub(r"\s+#[0-9a-f]+(?=\s|$)", "", header, count=1)


def test_get_parity():
    got = _run(BASELINE["get"]["argv"]).split("\n")
    want = BASELINE["get"]["text"].split("\n")
    assert len(got) == len(want)
    assert _strip_docid(got[0]) == _strip_docid(want[0])
    assert got[1:] == want[1:]
