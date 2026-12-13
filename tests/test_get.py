"""`zapiski get` line-range semantics must match upstream QMD: no hidden line cap."""

from __future__ import annotations

from zapiski.cli import main as cli_main
from zapiski.config import load_config
from zapiski.search import get_document_passage
from zapiski.store import Store


def _body_lines(out: str) -> list[str]:
    return out.split("\n---\n", 1)[1].rstrip("\n").split("\n")


def test_get_from_line_reads_to_end_of_file(cli_env, capsys):
    assert cli_main(["get", "zapiski://lit/long.md:100"]) == 0
    lines = _body_lines(capsys.readouterr().out)
    assert lines[0].startswith("100: ")
    assert lines[-1].startswith("300: ")
    assert len(lines) == 201


def test_get_without_range_returns_whole_document(cli_env, capsys):
    assert cli_main(["get", "zapiski://lit/long.md"]) == 0
    lines = _body_lines(capsys.readouterr().out)
    assert len(lines) == 300


def test_get_from_count_suffix_still_limits(cli_env, capsys):
    assert cli_main(["get", "zapiski://lit/long.md:100:5"]) == 0
    lines = _body_lines(capsys.readouterr().out)
    assert [l.split(":")[0] for l in lines] == ["100", "101", "102", "103", "104"]


# ---------------------------------------------------------------- get_document_passage on the Store

def _passage(target: str, **kw):
    cfg = load_config()
    store = Store.open(cfg.store_path)
    try:
        return get_document_passage(store, cfg, target, **kw)
    finally:
        store.close()


def test_passage_from_line_reads_to_end(cli_env):
    p = _passage("zapiski://lit/long.md:100")
    assert p is not None
    assert (p.line_start, p.line_end, p.total_lines) == (100, 300, 300)
    lines = p.text.split("\n")
    assert len(lines) == 201 and lines[0] == "Line number 100 about the colonial press."
    assert p.file == "zapiski://lit/long.md" and p.title == "Long Document" and p.docid.startswith("#")


def test_passage_count_suffix_range_and_full(cli_env):
    assert _passage("zapiski://lit/long.md:100:5").text.split("\n") == [
        f"Line number {i} about the colonial press." for i in range(100, 105)
    ]
    assert _passage("zapiski://lit/long.md:10-12").text.split("\n")[-1] == "Line number 12 about the colonial press."
    # full=True drops the line count, keeps the start line (as the SQLite version did)
    assert len(_passage("zapiski://lit/long.md:100:5", full=True).text.split("\n")) == 201
    assert _passage("long.md", from_line=299, max_lines=1).text == "Line number 299 about the colonial press."


def test_passage_resolves_docid_path_and_substring_and_respects_collections(cli_env):
    by_path = _passage("short.md")
    assert by_path is not None and "Al-Umma was founded in 1930." in by_path.text
    assert _passage(by_path.docid).file == "zapiski://lit/short.md"
    assert _passage("lit/short.md").file == "zapiski://lit/short.md"
    assert _passage("Long Doc").file == "zapiski://lit/long.md"  # title substring
    assert _passage(by_path.docid, collections=["other"]) is None
    assert _passage("no-such-document") is None
