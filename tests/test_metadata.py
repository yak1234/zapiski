"""Clean paper metadata: label format, title cleaning, family names, resolver order (bib, Crossref,
arXiv, OpenAlex, parsed) with HTTP stubbed, the OpenAlex similarity gate, manual overrides, offline
`zapiski update`, Arabic labels, BM25 over the clean title, and in-place schema upgrade of an old store."""

from __future__ import annotations

import urllib.error
from pathlib import Path

import lancedb
import pyarrow as pa
import pytest

from zapiski import metadata
from zapiski.cli import main as cli_main
from zapiski.config import CollectionConfig, ZapiskiConfig, load_config
from zapiski.filters import SearchFilters
from zapiski.indexer import sync_all
from zapiski.metadata import clean_title, family_name, format_label, resolve, resolve_all
from zapiski.search import search_bm25
from zapiski.store import DOCUMENTS_SCHEMA, META_FIELDS, Store, stable_doc_key

ARXIV_ATOM = """<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <entry>
    <id>http://arxiv.org/abs/2406.12480v1</id>
    <published>2024-06-18T10:00:00Z</published>
    <title>The Power of LLM-Generated Synthetic Data for Stance Detection
      in Online Political Discussions</title>
    <author><name>Stefan Sylvius Wagner</name></author>
    <author><name>Maike Behrendt</name></author>
    <author><name>Marc Ziegele</name></author>
    <author><name>Stefan Harmeling</name></author>
  </entry>
</feed>
"""

ARXIV_EMPTY = """<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom"></feed>
"""


class StubHttp:
    """Answers by URL substring; records every URL asked for. Never touches the network."""

    def __init__(self, routes: dict[str, object] | None = None, *, fail: bool = False) -> None:
        self.routes = routes or {}
        self.fail = fail
        self.calls: list[str] = []

    def _answer(self, url: str):
        self.calls.append(url)
        if self.fail:
            raise urllib.error.URLError("network is unreachable")
        for part, answer in self.routes.items():
            if part in url:
                if isinstance(answer, Exception):
                    raise answer
                return answer
        if "openalex" in url:
            return {"results": []}
        if "arxiv" in url:
            return ARXIV_EMPTY
        raise metadata.NotFound(url)

    def get_json(self, url: str, timeout: float) -> dict:
        assert timeout == 10
        return self._answer(url)

    def get_text(self, url: str, timeout: float) -> str:
        assert timeout == 10
        return self._answer(url)


def _doc(**kw) -> dict:
    base = {
        "doc_key": "lit/x",
        "collection": "lit",
        "rel_path": "x.pdf",
        "source_type": "pdf",
        "title": "x",
        "authors": None,
        "year": None,
        "citekey": None,
        "raw_text": "",
    }
    base.update(kw)
    return base


def _openalex_result(title: str, year: int, authors: list[str], doi: str | None = None) -> dict:
    return {
        "title": title,
        "display_name": title,
        "publication_year": year,
        "doi": f"https://doi.org/{doi}" if doi else None,
        "authorships": [{"author": {"display_name": a}} for a in authors],
        "primary_location": {"source": {"display_name": "Journal of Tests"}},
    }


# ---------------------------------------------------------------------- pure functions


def test_format_label_table():
    assert format_label(["Asseraf"], 2019, "Electric News in Colonial Algeria") == (
        "Asseraf 2019 — Electric News in Colonial Algeria"
    )
    assert format_label(["Rao", "Callison-Burch"], 2026, "Typed Judgments") == "Rao & Callison-Burch 2026 — Typed Judgments"
    assert format_label(["Mets", "Smith", "Jones"], 2024, "Stance at Scale") == "Mets et al. 2024 — Stance at Scale"
    assert format_label(["Abitbol"], None, "Histoire du Maroc") == "Abitbol n.d. — Histoire du Maroc"
    assert format_label([], 2024, "TypedBench: A Benchmark") == "TypedBench: A Benchmark (2024)"
    assert format_label([], None, "TypedBench: A Benchmark") == "TypedBench: A Benchmark"


def test_clean_title_real_cases():
    assert clean_title("LABEL SUPERVISED LLAMA FINETUNING∗") == "Label Supervised LLaMA Finetuning"
    assert clean_title("Can Decision Models Understand Stance? Evaluating Jev Against") == (
        "Can Decision Models Understand Stance? Evaluating Jev Against"
    )
    arabic = "الصحافة العربية في الجزائر"
    assert clean_title(arabic) == arabic
    assert clean_title("Topic Modeling with BERT*") == "Topic Modeling with BERT"
    assert clean_title("Stance Detection with LLMs arXiv:2406.12480v2") == "Stance Detection with LLMs"
    assert clean_title("Stance Detection with LLMs 2406.12480") == "Stance Detection with LLMs"
    assert clean_title("TF-IDF AND BERT FOR NLP IN THE AGE OF AI") == "TF-IDF and BERT for NLP in the Age of AI"
    assert clean_title("  Burning   the Veil  ") == "Burning the Veil"
    # A title that is only an identifier is kept (nothing else to show).
    assert clean_title("2406.12480") == "2406.12480"
    # Mixed-case titles are not re-cased, even Title-Cased parse artefacts.
    t = "Burning The Veil: The Algerian War And The Emancipation' Of Muslim Women"
    assert clean_title(t) == t


def test_family_name():
    assert family_name("Grootendorst, Maarten") == "Grootendorst"
    assert family_name("Arthur Asseraf") == "Asseraf"
    assert family_name("Nizar Y. Habash") == "Habash"
    assert family_name("Abdellatif El Aidi") == "El Aidi"
    assert family_name("رشيد المعقالي") == "المعقالي"
    assert family_name("Ludwig van der Waals") == "van der Waals"
    assert family_name("Asseraf") == "Asseraf"
    assert family_name("El Aidi") == "El Aidi"
    assert family_name("Al Ghazali") == "Al Ghazali"


def test_split_authors_initials():
    assert metadata.split_authors("Smith, J., Jones, K.") == ["Smith, J.", "Jones, K."]
    assert metadata.creators_from("Smith, J., Jones, K.") == ["Smith", "Jones"]
    assert metadata.split_authors("Grootendorst, Maarten") == ["Grootendorst, Maarten"]
    assert metadata.split_authors("Maciej Janicki, Antti Kanner, Eetu Mäkelä") == ["Maciej Janicki", "Antti Kanner", "Eetu Mäkelä"]


def test_machine_name_author_is_unknown_when_bib_supplies_authors():
    doc = _doc(title="Electric News", authors="AndysiMac", citekey="asseraf2019")
    bib = {"title": "Electric News in Colonial Algeria", "authors": "Asseraf, Arthur", "year": "2019", "entry_type": "book"}
    meta = resolve(doc, bib, StubHttp())
    assert meta.meta_creators == ["Asseraf"]
    assert meta.label == "Asseraf 2019 — Electric News in Colonial Algeria"
    # Also never used as the parsed creator.
    meta2 = resolve(_doc(title="Some Paper Title Here", authors="AndysiMac"), None, StubHttp())
    assert meta2.meta_creators == []


# ---------------------------------------------------------------------- resolver order


def test_resolve_prefers_bib():
    doc = _doc(title="ELECTRIC NEWS", authors="Someone Else", year="2015", citekey="asseraf2019")
    bib = {"title": "Electric {News} in Colonial Algeria", "authors": "Asseraf, Arthur", "year": "2019", "entry_type": "book"}
    http = StubHttp()
    meta = resolve(doc, bib, http)
    assert meta.meta_source == "bib"
    assert meta.meta_title == "Electric News in Colonial Algeria"
    assert meta.meta_creators == ["Asseraf"]
    assert meta.meta_year == 2019
    assert meta.label == "Asseraf 2019 — Electric News in Colonial Algeria"
    assert http.calls == []  # a linked bib entry needs no lookup


def test_resolve_arxiv_id_from_title():
    http = StubHttp({"export.arxiv.org/api/query?id_list=2406.12480": ARXIV_ATOM})
    meta = resolve(_doc(title="2406.12480", authors="AndysiMac", year="2024"), None, http)
    assert meta.meta_source == "arxiv"
    assert meta.meta_arxiv == "2406.12480"
    assert meta.meta_title == (
        "The Power of LLM-Generated Synthetic Data for Stance Detection in Online Political Discussions"
    )
    assert meta.meta_creators == ["Wagner", "Behrendt", "Ziegele", "Harmeling"]
    assert meta.meta_year == 2024
    assert meta.label.startswith("Wagner et al. 2024 — The Power of LLM-Generated")
    assert http.calls == ["https://export.arxiv.org/api/query?id_list=2406.12480"]


def test_resolve_doi_from_text_via_crossref():
    text = "---\ntitle: x\n---\nA Study of Colonial Telegraphy\nDOI: 10.1017/S0020743819000123.\n"
    crossref = {
        "message": {
            "title": ["A Study of Colonial Telegraphy"],
            "author": [{"family": "Asseraf", "given": "Arthur"}],
            "issued": {"date-parts": [[2019, 5]]},
            "container-title": ["International Journal of Middle East Studies"],
        }
    }
    http = StubHttp({"api.crossref.org/works/10.1017/S0020743819000123": crossref})
    meta = resolve(_doc(title="A STUDY OF COLONIAL TELEGRAPHY", raw_text=text), None, http)
    assert meta.meta_source == "crossref"
    assert meta.meta_doi == "10.1017/S0020743819000123"
    assert meta.label == "Asseraf 2019 — A Study of Colonial Telegraphy"
    assert meta.meta_container == "International Journal of Middle East Studies"


def test_crossref_container_and_creator_names_are_unescaped():
    text = "---\ntitle: x\n---\nModern France\nDOI: 10.1000/modern.france.1\n"
    crossref = {
        "message": {
            "title": ["Modern France"],
            "author": [{"family": "D&#039;Amico", "given": "Ana"}],
            "issued": {"date-parts": [[2020]]},
            "container-title": ["Modern &amp; Contemporary France"],
        }
    }
    http = StubHttp({"api.crossref.org/works/10.1000/modern.france.1": crossref})
    meta = resolve(_doc(title="Modern France", raw_text=text), None, http)
    assert meta.meta_source == "crossref"
    assert meta.meta_container == "Modern & Contemporary France"
    assert meta.meta_creators == ["D'Amico"]


def test_doi_in_markdown_link_is_read_cleanly():
    text = "Networking for Independence\nDOI: [10.1080/13629387.2012.680281](https://www.tandfonline.com/doi/10.1080/13629387.2012.680281)\n"
    ids = metadata.find_identifiers(_doc(title="Networking for Independence", raw_text=text))
    assert ids == [("doi", "10.1080/13629387.2012.680281", False)]


def test_doi_in_body_text_for_another_paper_is_not_applied():
    # A DOI that appears in the first lines but belongs to a cited paper: its title is not in the text.
    text = "On Stance Detection\nJane Roe\nAs shown before (doi:10.1000/other.1), stance is hard.\n"
    crossref = {"message": {"title": ["A Completely Different Paper"], "author": [{"family": "Doe"}], "issued": {"date-parts": [[2001]]}}}
    meta = resolve(_doc(title="On Stance Detection", authors="Jane Roe", raw_text=text), None, StubHttp({"crossref": crossref}))
    assert meta.meta_source == "parsed"
    assert meta.label == "Roe n.d. — On Stance Detection"


def test_cited_doi_in_references_is_not_applied():
    raw = (
        "# Reading notes on telegraphy\n\nSome notes.\n\n## References\n\nAsseraf, A. (2019). Electric News in "
        "Colonial Algeria. Oxford UP. https://doi.org/10.1093/oso/9780198834724.001.0001\n"
    )
    doc = _doc(title="Reading notes on telegraphy", rel_path="notes/telegraph.md", source_type="md", raw_text=raw)
    assert metadata.find_identifiers(doc) == []  # ids after a References heading are ignored
    crossref = {"message": {"title": ["Electric News in Colonial Algeria"], "author": [{"family": "Asseraf"}], "issued": {"date-parts": [[2019]]}}}
    meta = resolve(doc, None, StubHttp({"crossref": crossref}))
    assert meta.meta_source == "parsed" and meta.label == "Reading notes on telegraphy"
    # The same DOI in the body (before any References heading) is still not the document's own:
    # its title does not match the parsed title.
    body = "# Reading notes on telegraphy\n\nSee https://doi.org/10.1093/oso/9780198834724.001.0001 and the book.\n"
    meta = resolve(_doc(title="Reading notes on telegraphy", source_type="md", raw_text=body), None, StubHttp({"crossref": crossref}))
    assert meta.meta_source == "parsed"


@pytest.mark.parametrize(
    "doc_title, result_title",
    [
        ("Attention Is All You Need", "Attention Is Not All You Need"),
        ("Large Language Models for Stance Detection", "Large Language Models for Stance Detection: A Survey"),
    ],
)
def test_openalex_without_author_rejects_near_title(doc_title, result_title):
    assert metadata.title_similarity(doc_title, result_title) >= 0.9  # the similarity gate alone would pass
    raw = f"# {doc_title}\n\nAbstract. We study things.\n"
    doc = _doc(title=doc_title, year="2024", raw_text=raw)
    meta = resolve(doc, None, StubHttp({"openalex": {"results": [_openalex_result(result_title, 2024, ["Ann Other"])]}}))
    assert meta.meta_source == "parsed"


def test_openalex_without_author_accepts_title_on_first_page():
    raw = "<!-- page 1 -->\nAttention Is All You\nNeed\nAshish Vaswani Noam Shazeer\nAbstract\n"
    doc = _doc(title="Attention is all you need", year="2023", raw_text=raw)
    right = _openalex_result("Attention Is All You Need", 2017, ["Ashish Vaswani", "Noam Shazeer", "Niki Parmar"])
    meta = resolve(doc, None, StubHttp({"openalex": {"results": [right]}}))
    assert meta.meta_source == "openalex"
    assert meta.label == "Vaswani et al. 2017 — Attention Is All You Need"


def test_openalex_gate_rejects_wrong_match():
    doc = _doc(title="Stance Detection in Colonial Newspapers", authors="Jane Roe", year="2021")
    wrong = _openalex_result("Stance Detection in Social Media Posts", 2021, ["Jane Roe"])
    assert metadata.title_similarity(doc["title"], wrong["title"]) < 0.9
    meta = resolve(doc, None, StubHttp({"api.openalex.org/works?search=": {"results": [wrong]}}))
    assert meta.meta_source == "parsed"
    assert meta.meta_title == "Stance Detection in Colonial Newspapers"
    assert meta.label == "Roe 2021 — Stance Detection in Colonial Newspapers"


def test_openalex_gate_rejects_same_title_different_author():
    doc = _doc(title="Stance Detection in Colonial Newspapers", authors="Jane Roe", year="2021")
    other = _openalex_result("Stance detection in colonial newspapers", 2021, ["Max Mustermann"])
    meta = resolve(doc, None, StubHttp({"openalex": {"results": [other]}}))
    assert meta.meta_source == "parsed"


def test_openalex_accepts_close_match():
    doc = _doc(title="STANCE DETECTION IN COLONIAL NEWSPAPERS∗", authors="Jane Roe", year="2021", source_type="md")
    right = _openalex_result("Stance Detection in Colonial Newspapers", 2021, ["Jane Roe", "John Doe"], doi="10.1/abc")
    http = StubHttp({"api.openalex.org/works?search=": {"results": [right]}})
    meta = resolve(doc, None, http)
    assert meta.meta_source == "openalex"
    assert meta.meta_doi == "10.1/abc"
    assert meta.label == "Roe & Doe 2021 — Stance Detection in Colonial Newspapers"
    assert http.calls[0].startswith("https://api.openalex.org/works?search=")
    assert "per-page=5" in http.calls[0]


def test_arabic_label():
    title = "الصحافة العربية في الجزائر"
    doc = _doc(title=title, authors="رشيد المعقالي", year="2020", source_type="md")
    meta = resolve(doc, None, StubHttp())
    assert meta.meta_source == "parsed"
    assert meta.meta_creators == ["المعقالي"]
    assert meta.label == "المعقالي 2020 — " + title
    # Logical order kept: creator first, then year, then the title, no reversal or mangling.
    assert meta.label.index("المعقالي") < meta.label.index("2020") < meta.label.index(title)


# ---------------------------------------------------------------------- store + CLI


def _cfg(tmp_path: Path, col_dir: Path, bib: Path | None = None) -> ZapiskiConfig:
    return ZapiskiConfig(
        config_path=tmp_path / "index.yml",
        db_path=tmp_path / "index.sqlite",
        run_dir=tmp_path / "run",
        models_dir=tmp_path / "models",
        collections={"lit": CollectionConfig(name="lit", path=col_dir, pattern="**/*.md", include_pdf=False, bib_path=bib)},
    )


def test_meta_title_searchable(tmp_path: Path):
    col = tmp_path / "docs"
    col.mkdir()
    (col / "wagner.md").write_text("---\ntitle: '2406.12480'\n---\n# Intro\n\nWe generate data.\n", encoding="utf-8")
    (col / "other.md").write_text("# Another Paper\n\nUnrelated words here.\n", encoding="utf-8")
    cfg = _cfg(tmp_path, col)
    store = Store.open(cfg.store_path)
    http = StubHttp({"id_list=2406.12480": ARXIV_ATOM})
    try:
        sync_all(store, cfg, quiet=True, http=http)
        row = store.document_by_key("lit/wagner")
        assert row["title"] == "2406.12480"  # the parsed title stays as parsed
        assert row["meta_source"] == "arxiv"
        hits = search_bm25(store, cfg, "synthetic data stance detection political discussions", SearchFilters(), limit=5)
        assert hits and hits[0].doc_id == "lit/wagner"
        # The parsed title still finds it too.
        hits = search_bm25(store, cfg, "2406.12480", SearchFilters(), limit=5)
        assert hits and hits[0].doc_id == "lit/wagner"
        # Chunk rows keep their display title.
        assert {c["doc_title"] for c in store.document_chunks("lit/wagner")} == {"2406.12480"}
    finally:
        store.close()


def test_update_resolves_only_new_or_changed(tmp_path: Path):
    col = tmp_path / "docs"
    col.mkdir()
    (col / "a.md").write_text("# Paper A Title Words\n\nText.\n", encoding="utf-8")
    cfg = _cfg(tmp_path, col)
    store = Store.open(cfg.store_path)
    try:
        http = StubHttp()
        sync_all(store, cfg, quiet=True, http=http)
        assert len(http.calls) == 1  # OpenAlex title search for the new document
        http2 = StubHttp()
        sync_all(store, cfg, quiet=True, http=http2)
        assert http2.calls == []  # unchanged: no lookup
        (col / "a.md").write_text("# Paper A Title Words\n\nText, edited.\n", encoding="utf-8")
        http3 = StubHttp()
        sync_all(store, cfg, quiet=True, http=http3)
        assert len(http3.calls) == 1
    finally:
        store.close()


@pytest.fixture
def meta_env(tmp_path: Path, monkeypatch, capsys):
    col = tmp_path / "docs"
    col.mkdir()
    (col / "label.md").write_text("---\ntitle: LABEL SUPERVISED LLAMA FINETUNING∗\nauthor: AndysiMac\n---\n\nBody.\n", encoding="utf-8")
    (col / "veil.md").write_text("---\ntitle: Burning the Veil\nauthor: Neil MacMaster\nyear: 2009\n---\n\nBody.\n", encoding="utf-8")
    monkeypatch.setenv("ZAPISKI_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("ZAPISKI_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("ZAPISKI_DB_PATH", str(tmp_path / "cache" / "index-v2.sqlite"))
    monkeypatch.chdir(tmp_path)
    assert cli_main(["collection", "add", str(col), "--name", "lit", "--no-pdf"]) == 0
    capsys.readouterr()
    return col


def test_offline_update_reports_unresolved(meta_env, monkeypatch, capsys):
    monkeypatch.setattr(metadata, "default_http", lambda: StubHttp(fail=True))
    assert cli_main(["update"]) == 0
    err = capsys.readouterr().err
    assert "metadata lookup failed" in err
    assert "zapiski://lit/label.md" in err and "zapiski://lit/veil.md" in err
    store = Store.open(load_config().store_path)
    try:
        row = store.document_by_key("lit/label")
        assert row["meta_source"] == "parsed"
        assert row["meta_checked_at"] is None  # left for `zapiski meta` to retry
        assert row["label"] == "Label Supervised LLaMA Finetuning"
        assert store.document_by_key("lit/veil")["label"] == "MacMaster 2009 — Burning the Veil"
    finally:
        store.close()

    # `zapiski meta` later, online, resolves what was missing.
    right = _openalex_result("Burning the Veil", 2009, ["Neil MacMaster"], doi="10.7765/9781847792952")
    monkeypatch.setattr(metadata, "default_http", lambda: StubHttp({"Burning": {"results": [right]}}))
    assert cli_main(["meta"]) == 0
    out = capsys.readouterr().out
    assert "MacMaster 2009 — Burning the Veil" in out and "openalex" in out
    store = Store.open(load_config().store_path)
    try:
        row = store.document_by_key("lit/veil")
        assert row["meta_source"] == "openalex" and row["meta_doi"] == "10.7765/9781847792952"
        assert row["meta_checked_at"] is not None
    finally:
        store.close()


def test_manual_override_wins(meta_env, monkeypatch, capsys):
    monkeypatch.setattr(metadata, "default_http", lambda: StubHttp())
    assert cli_main(["update"]) == 0
    assert cli_main(["meta", "--set", "lit/label.md", "title=Label Supervised LLaMA Finetuning",
                     "creators=Li; Zhang; Wang", "year=2023"]) == 0
    capsys.readouterr()
    hit = _openalex_result("Label Supervised LLaMA Finetuning", 2023, ["Someone Else"])
    http = StubHttp({"openalex": {"results": [hit]}})
    monkeypatch.setattr(metadata, "default_http", lambda: http)
    assert cli_main(["meta", "--refresh"]) == 0
    store = Store.open(load_config().store_path)
    try:
        row = store.document_by_key("lit/label")
        assert row["meta_source"] == "manual"
        assert row["meta_creators"] == ["Li", "Zhang", "Wang"]
        assert row["label"] == "Li et al. 2023 — Label Supervised LLaMA Finetuning"
    finally:
        store.close()
    assert not any("LABEL" in c or "Label" in c for c in http.calls)  # manual docs are not looked up


class HangingHttp:
    def __init__(self) -> None:
        self.calls = 0

    def get_json(self, url: str, timeout: float) -> dict:
        self.calls += 1
        raise TimeoutError("timed out")

    get_text = get_json


def test_circuit_breaker_stops_after_first_network_failure(tmp_path: Path, capsys):
    col = tmp_path / "docs"
    col.mkdir()
    for name in ("a", "b", "c"):
        (col / f"{name}.md").write_text(f"# Paper {name.upper()} Title Words\n\nText.\n", encoding="utf-8")
    cfg = _cfg(tmp_path, col)
    store = Store.open(cfg.store_path)
    try:
        hanging = HangingHttp()
        sync_all(store, cfg, quiet=True, http=hanging)
        assert hanging.calls == 1
        err = capsys.readouterr().err
        for name in ("a", "b", "c"):
            assert f"zapiski://lit/{name}.md" in err
            row = store.document_by_key(f"lit/{name}")
            assert row["meta_source"] == "parsed" and row["meta_checked_at"] is None
        hanging = HangingHttp()
        rep = resolve_all(store, cfg, http=hanging, quiet=True)
        assert hanging.calls == 1 and len(rep.unresolved) == 3
    finally:
        store.close()


def test_newly_linked_bib_entry_is_resolved(tmp_path: Path):
    col = tmp_path / "docs"
    col.mkdir()
    (col / "asseraf.md").write_text("# Electric News in Colonial Algeria\n\nText.\n", encoding="utf-8")
    bib = tmp_path / "refs.bib"
    cfg = _cfg(tmp_path, col, bib)
    store = Store.open(cfg.store_path)
    try:
        sync_all(store, cfg, quiet=True, http=StubHttp())
        assert store.document_by_key("lit/asseraf")["meta_source"] == "parsed"
        bib.write_text(
            "@book{asseraf2019,\n  title = {Electric News in Colonial Algeria},\n  author = {Asseraf, Arthur},\n  year = {2019}\n}\n",
            encoding="utf-8",
        )
        sync_all(store, cfg, quiet=True, http=StubHttp())  # the file itself is unchanged
        row = store.document_by_key("lit/asseraf")
        assert row["citekey"] == "asseraf2019"
        assert row["meta_source"] == "bib"
        assert row["label"] == "Asseraf 2019 — Electric News in Colonial Algeria"
    finally:
        store.close()


def test_resolve_all_report(tmp_path: Path):
    col = tmp_path / "docs"
    col.mkdir()
    (col / "a.md").write_text("# Paper A Title Words\n\nText.\n", encoding="utf-8")
    cfg = _cfg(tmp_path, col)
    store = Store.open(cfg.store_path)
    try:
        sync_all(store, cfg, quiet=True, http=StubHttp())
        rep = resolve_all(store, cfg, refresh=True, http=StubHttp(fail=True), quiet=True)
        assert rep.resolved == 0 and rep.unresolved == ["zapiski://lit/a.md"]
        rep = resolve_all(store, cfg, doc="lit/a.md", http=StubHttp(), quiet=True)
        assert rep.resolved == 1 and rep.unresolved == [] and rep.by_source == {"parsed": 1}
    finally:
        store.close()


def test_old_schema_store_gains_meta_columns(tmp_path: Path):
    col = tmp_path / "docs"
    col.mkdir()
    (col / "a.md").write_text("# Paper A\n\nText.\n", encoding="utf-8")
    cfg = _cfg(tmp_path, col)
    store = Store.open(cfg.store_path)
    try:
        sync_all(store, cfg, quiet=True, http=StubHttp())
    finally:
        store.close()
    # Turn the store into an old one: a documents table without the metadata columns.
    db = lancedb.connect(str(cfg.store_path))
    tbl = db.open_table("documents")
    rows = tbl.to_arrow()
    old = rows.select([n for n in rows.column_names if n not in META_FIELDS])
    db.drop_table("documents")
    old_schema = pa.schema([f for f in DOCUMENTS_SCHEMA if f.name not in META_FIELDS])
    db.create_table("documents", old.cast(old_schema))
    assert set(META_FIELDS).isdisjoint(db.open_table("documents").schema.names)

    store = Store.open(cfg.store_path)
    try:
        assert store._table("documents").schema == DOCUMENTS_SCHEMA
        row = store.document_by_key("lit/a")
        assert row["title"] == "Paper A" and row["raw_text"].startswith("# Paper A")
        assert all(row[f] is None for f in META_FIELDS)
        assert store.list_versions()[-1]["op"] == "upgrade_schema"
        store.set_metadata(stable_doc_key("lit", "a.md"), {"meta_title": "Paper A", "meta_source": "parsed", "label": "Paper A"})
        assert store.document_by_key("lit/a")["label"] == "Paper A"
    finally:
        store.close()


def test_looked_up_titles_lose_html_markup():
    crossref = {"message": {"title": ["Reporting on 1962: the Evolution of<i>pied-noir</i>Identity &amp; Memory"], "author": [{"family": "Smith"}], "issued": {"date-parts": [[2022]]}}}
    got = metadata._lookup_crossref("10.1/x", StubHttp({"crossref": crossref}))
    assert got.meta_title == "Reporting on 1962: the Evolution of pied-noir Identity & Memory"
    oa = metadata._from_openalex({"display_name": "On <b>bold</b> titles"})
    assert oa.meta_title == "On bold titles"
    assert metadata.strip_markup("A<sub>2</sub>B") == "A 2 B"


def test_bibtex_tex_quotes_and_caps_family_names():
    assert metadata.tex_quotes("``Nous Voulons'' and `Emancipation'") == "“Nous Voulons” and ‘Emancipation’"
    assert metadata.tex_quotes("Emancipation''") == "Emancipation”"
    assert metadata.tex_quotes("Don't") == "Don't"
    assert metadata.family_name("Abdellatif EL AIDI") == "El Aidi"
    assert metadata.family_name("EL AIDI, Abdellatif") == "El Aidi"
    assert metadata.family_name("McDougall, James") == "McDougall"
    assert metadata.family_name("السيد") == "السيد"


def _http_error(code: int, retry_after: str | None = None) -> urllib.error.HTTPError:
    import email.message

    hdrs = email.message.Message()
    if retry_after is not None:
        hdrs["Retry-After"] = retry_after
    return urllib.error.HTTPError("https://api.openalex.org/works", code, "x", hdrs, None)


def test_urllib_http_retries_once_on_429_honouring_retry_after(monkeypatch):
    import io

    assert metadata.UrllibHttp.MIN_INTERVAL["api.openalex.org"] == 1.0
    sleeps: list[float] = []
    monkeypatch.setattr(metadata.time, "sleep", sleeps.append)

    class Resp(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    outcomes = [_http_error(429, "100"), Resp(b'{"ok": 1}')]

    def fake_open(req, timeout):
        o = outcomes.pop(0)
        if isinstance(o, Exception):
            raise o
        return o

    monkeypatch.setattr(metadata.urllib.request, "urlopen", fake_open)
    http = metadata.UrllibHttp()
    assert http.get_json("https://api.openalex.org/works?x=1", 10) == {"ok": 1}
    assert sleeps == [30.0]  # capped

    outcomes[:] = [_http_error(429, "1"), _http_error(429, "1")]
    with pytest.raises(urllib.error.HTTPError):
        http.get_json("https://api.openalex.org/works?x=1", 10)


def test_429_does_not_trip_circuit_breaker():
    class Limited:
        def get_json(self, url, timeout):
            raise _http_error(429)

        get_text = get_json

    cb = metadata.CircuitBreakerHttp(Limited())
    for _ in range(2):
        with pytest.raises(urllib.error.HTTPError):
            cb.get_json("https://api.openalex.org/works", 10)
    assert cb.tripped is None
