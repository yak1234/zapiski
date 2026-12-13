"""Parity check against baseline.json recorded from the SQLite qmd. Run with ZAPISKI_PARITY=1."""

from __future__ import annotations

import contextlib
import io
import json
import os
import re
from pathlib import Path

import pytest

from zapiski import cli

pytestmark = pytest.mark.skipif(
    os.environ.get("ZAPISKI_PARITY") != "1", reason="set ZAPISKI_PARITY=1 to compare against the baseline"
)

BASELINE = json.loads(Path(__file__).with_name("baseline.json").read_text(encoding="utf-8"))


def _run(argv: list[str]) -> str:
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        code = cli.main(argv)
    assert code in (0, None), f"zapiski {argv} exited {code}"
    return buf.getvalue()


def test_runs_against_lancedb():
    status = json.loads(_run(["status", "--json"]))
    assert status["store_path"].endswith("zapiski.lancedb"), status["store_path"]
    assert status.get("store_version") is not None


@pytest.mark.parametrize("q", BASELINE["queries"], ids=lambda q: q["name"])
def test_query_parity(q):
    results = json.loads(_run(q["argv"]))
    expected = q["top"]
    assert results, "no results"
    first = (_strip_scheme(results[0]["file"]), results[0]["line"])
    assert first == (_strip_scheme(expected[0]["rel_path"]), expected[0]["line"])
    got = {(_strip_scheme(r["file"]), r["line"]) for r in results[:3]}
    assert got == {(_strip_scheme(t["rel_path"]), t["line"]) for t in expected}
    kind = q["argv"][0]
    assert sorted(results[0].keys()) == BASELINE["shapes"][kind]


def _strip_scheme(value: str) -> str:
    """The baseline was recorded with `qmd://`; Zapiski prints `zapiski://`. Compare without the scheme."""
    return re.sub(r"^(zapiski|qmd)://", "", value)


def _strip_docid(header: str) -> str:
    """Drop the `#xxxxxx` docid token and the URI scheme from the header line (docids change after migration)."""
    header = re.sub(r"\s+#[0-9a-f]+(?=\s|$)", "", header, count=1)
    return re.sub(r"(zapiski|qmd)://", "", header, count=1)


def test_get_parity():
    got = _run(BASELINE["get"]["argv"]).split("\n")
    want = BASELINE["get"]["text"].split("\n")
    assert len(got) == len(want)
    assert _strip_docid(got[0]) == _strip_docid(want[0])
    assert got[1:] == want[1:]
