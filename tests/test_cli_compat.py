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
