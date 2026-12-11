"""Unit tests for Markdown, Readwise headings, PDF, footnote/bib classification, and BibTeX linking."""

from __future__ import annotations

from pathlib import Path

import fitz

from qmd_next.parser import (
    clean_latex_str,
    match_bib_entry,
    parse_bib_file,
    parse_markdown_text,
    parse_pdf_file,
)


def test_readwise_empty_headings_and_toc_guard():
    # Build a synthetic Readwise book with TOC near top, real chapter, chapter Notes, and end Bibliography
    lines = [
        "---",
        'title: "The Politics of Frenchness in Colonial Algeria, 1930-1954"',
        'author: "Jonathan K. Gosnell"',
        "---",
        "",
        "Contents",
        "Chapter 1",
        "Notes",
        "Bibliography",
        "Index",
        "",
    ]
    # Pad body so TOC is clearly in the first 12%
    lines += [f"Introductory paragraph {i} discussing colonial politics in Algeria." for i in range(450)]
    lines += [
        "",
        "### ",
        "A History of the French Press in Colonial Algeria",
        "",
        "L'Écho d'Alger was founded in March 1912 by Jacques Duroux.",
        "After the war, readers bought *UEcho d'Alger* edited by Alain de Sérigny.",
        "",
        "### ",
        "Notes",
        "",
        "1. See Emmanuelle Saada, Empire's Children (2012), p. 44.",
        "",
        "### ",
        "An Overview of the Indigenous Press",
        "",
        "Al-Umma was founded by Ibrahim Abu al-Yaqdhan in 1933.",
        "",
        "**Bibliography**",
        "",
        "Saada, Emmanuelle. Les enfants de la colonie. Paris: La Découverte, 2007.",
        "",
        "Index",
        "",
        "Alger, 12, 44, 89",
    ]
    doc = parse_markdown_text("\n".join(lines), fallback_title="fallback")

    assert doc.title == "The Politics of Frenchness in Colonial Algeria, 1930-1954"
    assert doc.authors == "Jonathan K. Gosnell"

    kinds_by_text = {}
    for ch in doc.chunks:
        for needle in ("March 1912", "Emmanuelle Saada, Empire", "Abu al-Yaqdhan", "Les enfants de la colonie", "Alger, 12"):
            if needle in ch.text:
                kinds_by_text[needle] = (ch.kind, ch.heading_path)

    assert kinds_by_text["March 1912"][0] == "body"
    assert "A History of the French Press in Colonial Algeria" in kinds_by_text["March 1912"][1]
    assert kinds_by_text["Emmanuelle Saada, Empire"][0] == "footnote"
    # Back to body after Notes ends with a new chapter heading!
    assert kinds_by_text["Abu al-Yaqdhan"][0] == "body"
    assert kinds_by_text["Les enfants de la colonie"][0] == "bibliography"
    assert kinds_by_text["Alger, 12"][0] == "index"


def test_markdown_footnote_definitions():
    md = (
        "# Sample Paper\n\n"
        "Al-Saada was published in Rabat under the French protectorate.[^1]\n\n"
        "[^1]: Emmanuelle Saada is a different scholar entirely.\n"
    )
    doc = parse_markdown_text(md, fallback_title="sample")
    body_chunks = [c for c in doc.chunks if c.kind == "body"]
    fn_chunks = [c for c in doc.chunks if c.kind == "footnote"]
    assert any("Al-Saada was published" in c.text for c in body_chunks)
    assert any("different scholar" in c.text for c in fn_chunks)


def test_setext_headings_notes_bibliography_and_index():
    lines = [
        "Introduction",
        "============",
        "",
    ]
    lines += [f"Body sentence {i} about the Moroccan press in 1946." for i in range(60)]
    lines += [
        "",
        "**Notes**",
        "----------",
        "",
        "1. Endnote discussing archival box 42.",
        "",
        "**Bibliographie**",
        "==================",
        "",
        "Rivet, Daniel. Histoire du Maroc. Fayard, 2012.",
        "",
        " Index",
        "=======",
        "",
        "Rabat, 14, 28, 102",
    ]
    doc = parse_markdown_text("\n".join(lines), fallback_title="setext_test")
    kinds = {c.kind for c in doc.chunks}
    assert {"body", "footnote", "bibliography", "index"}.issubset(kinds)


def test_pdf_ingestion_preserves_page_numbers(tmp_path: Path):
    pdf_path = tmp_path / "sample_paper.pdf"
    pdf = fitz.open()
    p1 = pdf.new_page()
    p1.insert_text((72, 72), "Page one discusses Le Figaro in 1936.")
    p2 = pdf.new_page()
    p2.insert_text((72, 72), "Page two discusses Al-Alam in Rabat in 1946.")
    pdf.set_metadata({"title": "Press Studies in North Africa", "author": "Jane Doe"})
    pdf.save(str(pdf_path))
    pdf.close()

    parsed = parse_pdf_file(pdf_path)
    assert parsed.source_type == "pdf"
    assert parsed.page_count == 2
    assert parsed.title == "Press Studies in North Africa"
    pages = {c.page_num for c in parsed.chunks if c.kind == "body"}
    assert 1 in pages and 2 in pages


def test_bibtex_parsing_and_matching(tmp_path: Path):
    bib = tmp_path / "refs.bib"
    bib.write_text(
        r"""
@book{gosnell2002,
  author = {Gosnell, Jonathan K.},
  title = {The Politics of Frenchness in Colonial Algeria, 1930--1954},
  publisher = {University of Rochester Press},
  year = {2002},
}

@article{asseraf2019,
  author = {Asseraf, Arthur},
  title = {{Electric News in Colonial Algeria}},
  journal = {Oxford University Press},
  year = {2019},
}
""",
        encoding="utf-8",
    )
    entries = parse_bib_file(bib)
    assert len(entries) == 2
    assert clean_latex_str(r"L'{\'E}cho d'Alger et Fran\c{c}ais") == "L'Écho d'Alger et Français"

    m1 = match_bib_entry(
        "The Politics of Frenchness in Colonial Algeria, 1930-1954",
        "the-politics-of-frenchness-in-colonial-algeria-1930-1954.md",
        "Jonathan K. Gosnell",
        entries,
    )
    assert m1 is not None and m1.citekey == "gosnell2002"

    m2 = match_bib_entry("Electric News in Colonial Algeria", "electric-news.md", None, entries)
    assert m2 is not None and m2.citekey == "asseraf2019"
