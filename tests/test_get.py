"""`qmd get` line-range semantics must match upstream QMD: no hidden line cap."""

from __future__ import annotations

from qmd_next.cli import main as cli_main


def _body_lines(out: str) -> list[str]:
    return out.split("\n---\n", 1)[1].rstrip("\n").split("\n")


def test_get_from_line_reads_to_end_of_file(cli_env, capsys):
    assert cli_main(["get", "qmd://lit/long.md:100"]) == 0
    lines = _body_lines(capsys.readouterr().out)
    assert lines[0].startswith("100: ")
    assert lines[-1].startswith("300: ")
    assert len(lines) == 201


def test_get_without_range_returns_whole_document(cli_env, capsys):
    assert cli_main(["get", "qmd://lit/long.md"]) == 0
    lines = _body_lines(capsys.readouterr().out)
    assert len(lines) == 300


def test_get_from_count_suffix_still_limits(cli_env, capsys):
    assert cli_main(["get", "qmd://lit/long.md:100:5"]) == 0
    lines = _body_lines(capsys.readouterr().out)
    assert [l.split(":")[0] for l in lines] == ["100", "101", "102", "103", "104"]
