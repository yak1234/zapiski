"""Back matter is labelled from loose OCR'd headings and from index-like content; overlapping chunks don't duplicate hits."""

from __future__ import annotations

from pathlib import Path

from zapiski.config import CollectionConfig, ZapiskiConfig
from zapiski.indexer import sync_collection
from zapiski.parser import parse_markdown_text
from zapiski.search import SearchFilters, search_bm25
from zapiski.store import Store

FILLER = [f"Body sentence {i} about the settler press and colonial politics in Algeria." for i in range(600)]
BIB = [
    "* Achour, Christiane.",
    " *Abécédaires en devenir.* ",
    " Alger: Entreprise algérienne de presse, 1985.",
    "* Ageron, Charles-Robert. *Histoire de l'Algérie contemporaine.* Paris: PUF, 1979.",
]
INDEX = [
    " Abbas, Ferhat, 8, 21-22, 105-06, 109, 117-18, 120-21, 128-34, 142, 162, 208, 210-11, 222-23 Abdel-kader, 16, 109, 153",
    " *les Algérianistes,* ",
    " 187-88, 198, 203, 209-10, 212, 222 Algerian Assembly, 28 Algiers, 16, 27, 66, 75, 92, 96, 98, 110, 122, 149-50",
    " Doumergue, Gaston, 19, 96, 98 Dreyfus Affair, 85, 149, 190-91, 204 Duchêne, Ferdinand, 18, 53, 108, 163, 188-89",
]


def _kinds_by_line(doc) -> dict[int, str]:
    out = {}
    for c in doc.chunks:
        for ln in range(c.line_start, c.line_end + 1):
            out[ln] = c.kind
    return out


def _book(heading: str) -> tuple[str, int, int]:
    lines = ["# The Politics of Frenchness", ""] + FILLER + ["", f"# {heading}", ""] + BIB + ["", ""] + INDEX
    bib_line = lines.index(BIB[0]) + 1
    index_line = lines.index(INDEX[0]) + 1
    return "\n".join(lines) + "\n", bib_line, index_line


def test_ocr_garbled_select_bibliography_heading_is_bibliography():
    text, bib_line, _ = _book("SELECT BIBLIOGRAPHY OP SECONDARY SOURCES")
    kinds = _kinds_by_line(parse_markdown_text(text, "gosnell"))
    assert kinds[bib_line] == "bibliography"


def test_unheaded_index_after_bibliography_is_index():
    text, bib_line, index_line = _book("Bibliography")
    kinds = _kinds_by_line(parse_markdown_text(text, "gosnell"))
    assert kinds[bib_line] == "bibliography"
    assert kinds[index_line] == "index"
    assert kinds[index_line + 3] == "index"


def test_body_with_a_few_page_references_late_in_book_stays_body():
    para = "As Ageron notes (pp. 23, 45-46), the settler press, 1930-1954, grew quickly; see also 112."
    lines = ["# Book", ""] + FILLER + ["", "# Conclusion", "", para]
    doc = parse_markdown_text("\n".join(lines) + "\n", "b")
    assert _kinds_by_line(doc)[len(lines)] == "body"


def test_bibliography_word_in_early_chapter_title_is_not_bibliography():
    lines = ["# Book", "", "# A Bibliography of the Colonial Press", "", "Survey prose about Al-Umma."] + FILLER
    doc = parse_markdown_text("\n".join(lines) + "\n", "b")
    assert _kinds_by_line(doc)[5] == "body"


def test_term_in_chunk_overlap_is_returned_once(tmp_path: Path):
    p1 = ("Filler prose about Le Figaro and the metropolitan press. " * 21).strip()
    p2 = "The Zanzibarite pamphlet circulated in Oran in 1936."
    p3 = ("Filler prose about L'Humanité and the communist press. " * 21).strip()
    col = tmp_path / "docs"
    col.mkdir()
    (col / "a.md").write_text(f"# A\n\n{p1}\n\n{p2}\n\n{p3}\n", encoding="utf-8")
    cfg = ZapiskiConfig(
        config_path=tmp_path / "i.yml",
        db_path=tmp_path / "i.sqlite",
        run_dir=tmp_path / "run",
        models_dir=tmp_path / "m",
        collections={"lit": CollectionConfig(name="lit", path=col)},
    )
    store = Store.open(cfg.store_path)
    sync_collection(store, cfg.collections["lit"], quiet=True)
    n_chunks_with_term = sum("Zanzibarite" in t for t in store._column("chunks", "text"))
    assert n_chunks_with_term == 2  # the overlap really duplicates the paragraph

    hits = search_bm25(store, cfg, "Zanzibarite", SearchFilters(), limit=10)
    assert len(hits) == 1
    assert hits[0].rel_path == "a.md" and "Zanzibarite" in hits[0].snippet


def test_numeric_citation_list_late_in_book_stays_body():
    para = " Much work exists for Arabic-English [184, 130, 185, 186, 156, 187] and English-Arabic [188, 189], in particular."
    lines = ["# Book", ""] + FILLER + ["", "# Machine Translation", "", para, "", "More prose follows here."]
    doc = parse_markdown_text("\n".join(lines) + "\n", "b")
    kinds = _kinds_by_line(doc)
    assert kinds[len(lines) - 2] == "body"
    assert kinds[len(lines)] == "body"


def test_number_table_late_in_paper_stays_body():
    table = [
        "<table>",
        "<tr><td>phish</td><td>cheapest constant action: 4,860</td></tr>",
        "<tr><td>Jev</td><td>3,200</td><td>4,820</td><td>−1,620</td><td>[−3,740, +820]</td></tr>",
        "<tr><td>Laya</td><td>49,240</td><td>3,820</td><td>+45,420</td><td>[+37,800, +53,140]</td></tr>",
        "<tr><td>Laya</td><td>85,600</td><td>4,860</td><td>+80,740</td><td>+71,780, +90,000]</td></tr>",
        "</table>",
    ]
    lines = ["# Paper", ""] + FILLER + ["", "# Appendix", ""] + table + ["", "Appendix prose after the table."]
    doc = parse_markdown_text("\n".join(lines) + "\n", "p")
    kinds = _kinds_by_line(doc)
    assert kinds[len(lines) - 3] == "body"
    assert kinds[len(lines)] == "body"
