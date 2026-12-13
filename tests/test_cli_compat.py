"""Flags the qmd skill documents and upstream QMD 2.8.3 supports: multi-get formats, --full-path, --explain."""

from __future__ import annotations

import json

from zapiski.cli import main as cli_main

BOTH = "zapiski://lit/short.md,zapiski://lit/long.md"


def test_multi_get_default_is_line_numbered_with_docid_header(cli_env, capsys):
    assert cli_main(["multi-get", BOTH]) == 0
    out = capsys.readouterr().out
    assert "File: zapiski://lit/short.md  #" in out
    assert "\n1: # Short\n" in out
    assert "\n300: Line number 300" in out  # whole document by default, no byte or line cap


def test_multi_get_no_line_numbers(cli_env, capsys):
    assert cli_main(["multi-get", "zapiski://lit/short.md", "--no-line-numbers"]) == 0
    out = capsys.readouterr().out
    assert "\n# Short\n" in out
    assert "1: # Short" not in out


def test_multi_get_line_limit_says_what_was_left_out(cli_env, capsys):
    assert cli_main(["multi-get", "zapiski://lit/long.md", "-l", "5"]) == 0
    out = capsys.readouterr().out
    assert "5: Line number 5" in out
    assert "6: Line number 6" not in out
    assert "[... truncated 295 more lines]" in out


def test_multi_get_max_bytes_skips_with_notice_only_when_asked(cli_env, capsys):
    assert cli_main(["multi-get", BOTH, "--max-bytes", "200"]) == 0
    out = capsys.readouterr().out
    assert "[SKIPPED: zapiski://lit/long.md" in out
    assert "1: # Short" in out


def test_multi_get_format_md(cli_env, capsys):
    assert cli_main(["multi-get", "zapiski://lit/short.md", "--format", "md"]) == 0
    out = capsys.readouterr().out
    assert out.startswith("## zapiski://lit/short.md")
    assert "**docid:** `#" in out


def test_multi_get_format_json_and_xml(cli_env, capsys):
    assert cli_main(["multi-get", BOTH, "--format", "json"]) == 0
    items = json.loads(capsys.readouterr().out)
    assert [i["file"] for i in items] == ["zapiski://lit/short.md", "zapiski://lit/long.md"]
    assert items[0]["text"].startswith("1: # Short")

    assert cli_main(["multi-get", "zapiski://lit/short.md", "--format", "xml"]) == 0
    out = capsys.readouterr().out
    assert out.startswith('<?xml version="1.0" encoding="UTF-8"?>\n<documents>')
    assert "<file>zapiski://lit/short.md</file>" in out


def test_search_full_path_replaces_uri_and_docid(cli_env, capsys):
    assert cli_main(["search", "Al-Umma", "--full-path", "--format", "files"]) == 0
    out = capsys.readouterr().out
    assert "./docs/short.md" in out
    assert "#" not in out.split("\t")[0]
    assert "zapiski://" not in out


def test_search_format_cli_alias_and_xml(cli_env, capsys):
    assert cli_main(["search", "Al-Umma", "--format", "cli"]) == 0
    assert "zapiski://lit/short.md" in capsys.readouterr().out
    assert cli_main(["search", "Al-Umma", "--format", "xml"]) == 0
    out = capsys.readouterr().out
    assert out.startswith('<file docid="#')
    assert 'name="zapiski://lit/short.md"' in out


def test_query_explain_prints_score_breakdown(cli_env, capsys):
    assert cli_main(["query", "Al-Umma", "--no-rerank", "--explain"]) == 0
    out = capsys.readouterr().out
    assert "scores:" in out
    assert "bm25=" in out


def _label_short(cli_env):
    from zapiski.config import load_config
    from zapiski.store import Store, stable_doc_key

    store = Store.open(load_config().store_path)
    try:
        store.set_metadata(
            stable_doc_key("lit", "short.md"), {"meta_source": "manual", "label": "Beta 1999 — Short", "meta_year": 1999}
        )
    finally:
        store.close()


def test_search_json_keys_do_not_change_but_human_output_shows_label(cli_env, capsys):
    _label_short(cli_env)
    assert cli_main(["search", "Al-Umma", "--json"]) == 0
    items = json.loads(capsys.readouterr().out)
    assert set(items[0]) == {
        "docid", "score", "file", "line", "line_start", "line_end", "page", "title", "citekey", "authors",
        "year", "section", "kind", "chunk_id", "context", "snippet", "scores",
    }
    assert cli_main(["search", "Al-Umma"]) == 0
    assert "Beta 1999 — Short" in capsys.readouterr().out


def test_get_and_ls_show_label_but_get_json_keys_are_unchanged(cli_env, capsys):
    _label_short(cli_env)
    assert cli_main(["get", "lit/short.md", "--json"]) == 0
    assert set(json.loads(capsys.readouterr().out)) == {
        "docid", "file", "title", "citekey", "context", "line_start", "line_end", "total_lines", "text",
    }
    assert cli_main(["ls", "lit"]) == 0
    assert "Beta 1999 — Short" in capsys.readouterr().out
    assert cli_main(["ls", "lit", "--json"]) == 0
    assert "label" not in json.loads(capsys.readouterr().out)[0]


def test_get_text_header_is_unchanged_and_has_no_label_line(cli_env, capsys):
    _label_short(cli_env)
    assert cli_main(["search", "Al-Umma", "--json"]) == 0
    docid = json.loads(capsys.readouterr().out)[0]["docid"]
    assert cli_main(["get", f"{docid}:3:1", "--no-line-numbers"]) == 0
    lines = capsys.readouterr().out.rstrip("\n").split("\n")
    assert lines == [f"zapiski://lit/short.md  {docid}", "---", "Al-Umma was founded in 1930."]
    assert not any(l.startswith("Label:") for l in lines)


def test_display_label_never_empty():
    from zapiski.metadata import display_label

    assert display_label({"rel_path": "sub/my-paper.md", "title": "", "authors": None, "year": None}) == "my-paper"
