"""Chunks must respect MAX_CHUNK_CHARS even when a source line is longer, without losing any text."""

from __future__ import annotations

import re

from qmd_next.parser import MAX_CHUNK_CHARS, parse_markdown_text


def _words(text: str) -> list[str]:
    return re.findall(r"\S+", text)


def test_single_long_bibliography_line_is_split_without_loss():
    refs = " ".join(
        f"Author{i}, A., Coauthor{i}, B., 2026. Title number {i} about decision models. URL: https://example.org/{i}."
        for i in range(80)
    )
    assert len(refs) > 3 * MAX_CHUNK_CHARS
    doc = parse_markdown_text("# References\n\n" + refs + "\n", fallback_title="paper")

    ref_chunks = [c for c in doc.chunks if c.line_start == 3]
    assert len(ref_chunks) >= 3
    assert all(len(c.text) <= MAX_CHUNK_CHARS for c in ref_chunks)
    assert all(c.line_end == 3 for c in ref_chunks)

    # Every word of the line appears, in order, across the chunks (overlap allowed)
    covered = set()
    for c in ref_chunks:
        covered.update(_words(c.text))
    assert set(_words(refs)) <= covered
    # Char offsets point at the real slice of the source text
    raw = doc.raw_text
    for c in ref_chunks:
        assert raw[c.char_start : c.char_end].strip() == c.text


def test_unbroken_token_longer_than_limit_is_hard_split():
    blob = "x" * (MAX_CHUNK_CHARS * 2 + 50)
    doc = parse_markdown_text("# T\n\n" + blob + "\n", fallback_title="t")
    pieces = [c for c in doc.chunks if c.line_start == 3]
    assert all(len(c.text) <= MAX_CHUNK_CHARS for c in pieces)
    assert sum(len(c.text) for c in pieces) >= len(blob)


def test_no_chunk_in_any_document_exceeds_limit():
    paras = "\n\n".join(("Sentence about Al-Umma. " * 200).strip() for _ in range(3))
    doc = parse_markdown_text("# Body\n\n" + paras + "\n", fallback_title="b")
    assert max(len(c.text) for c in doc.chunks) <= MAX_CHUNK_CHARS


def test_paragraph_overlap_never_pushes_chunk_over_limit():
    short = "Short paragraph on Le Figaro. " * 10  # ~300 chars, eligible as overlap
    long = "Long paragraph on L'Echo d'Alger. " * 62  # ~2100 chars, under the limit alone
    body = "\n\n".join([short, long] * 6)
    doc = parse_markdown_text("# Body\n\n" + body + "\n", fallback_title="b")
    assert max(len(c.text) for c in doc.chunks) <= MAX_CHUNK_CHARS


def test_multiline_window_overlap_never_pushes_chunk_over_limit():
    # One paragraph (no blank lines) made of 1,900-char lines: the line-window path with overlap
    lines = [("Ligne longue sur la presse coloniale. " * 50)[:1900] for _ in range(6)]
    doc = parse_markdown_text("# Body\n\n" + "\n".join(lines) + "\n", fallback_title="b")
    assert max(len(c.text) for c in doc.chunks) <= MAX_CHUNK_CHARS
