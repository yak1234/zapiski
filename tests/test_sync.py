"""Sync into the LanceDB Store: stable docids, zero orphans, embedding reuse, PDF+MD dedup,
project-local discovery, and CLI/citation-verify compat."""

from __future__ import annotations

import json
from pathlib import Path

import fitz
import numpy as np

from zapiski import lexical
from zapiski.cli import main as cli_main
from zapiski.filters import SearchFilters
from zapiski.config import CollectionConfig, ZapiskiConfig, find_project_zapiski_dir
from zapiski.indexer import sync_all, sync_collection
from zapiski.store import EMBED_DIM, Store, docid_for, stable_doc_key


def _make_cfg(tmp_path: Path, col_dir: Path, bib_path: Path | None = None) -> ZapiskiConfig:
    return ZapiskiConfig(
        config_path=tmp_path / "index.yml",
        db_path=tmp_path / "index.sqlite",
        run_dir=tmp_path / "run",
        models_dir=tmp_path / "models",
        collections={
            "lit": CollectionConfig(
                name="lit",
                path=col_dir,
                pattern="**/*.md",
                include_pdf=True,
                bib_path=bib_path,
                context={"": "Colonial press test corpus"},
            )
        },
    )


def _store(cfg: ZapiskiConfig) -> Store:
    return Store.open(cfg.store_path)


def _fake_vec(value: float) -> list[float]:
    return [value] * EMBED_DIM


def _embed_all(store: Store, model: str, value: float = 1.0) -> list[int]:
    """Give every chunk a fake vector for `model`; returns the chunk ids."""
    cids = sorted(store._column("chunks", "chunk_id"))
    store.set_vectors(cids, [_fake_vec(value)] * len(cids), model)
    return cids


def _chunks(store: Store) -> list[dict]:
    rows = store._rows("chunks", columns=["chunk_id", "doc_key", "docid", "rel_path", "title", "heading_path", "text", "vector", "embed_model"])
    return sorted(rows, key=lambda r: r["chunk_id"])


def test_zero_orphans_on_update_and_delete(tmp_path: Path):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    doc_a = col_dir / "gosnell.md"
    doc_a.write_text(
        "---\ntitle: The Politics of Frenchness\nauthor: Jonathan Gosnell\n---\n\n"
        "# Chapter 1\n\nL'Écho d'Alger was founded in March 1912.\n",
        encoding="utf-8",
    )
    doc_b = col_dir / "temp.md"
    doc_b.write_text("# Temp\n\nTemporary note about Al-Saada.\n", encoding="utf-8")

    cfg = _make_cfg(tmp_path, col_dir)
    store = _store(cfg)

    rep1 = sync_collection(store, cfg.collections["lit"], quiet=True)
    assert rep1.added == 2 and rep1.removed == 0
    _embed_all(store, cfg.embed_model)

    doc_a.write_text(
        "---\ntitle: The Politics of Frenchness\nauthor: Jonathan Gosnell\n---\n\n"
        "# Chapter 1\n\nL'Écho d'Alger shifted conservative under Alain de Sérigny in 1941.\n",
        encoding="utf-8",
    )
    doc_b.unlink()

    rep2 = sync_collection(store, cfg.collections["lit"], quiet=True)
    assert rep2.updated == 1 and rep2.removed == 1

    integ = store.integrity()
    assert integ["ok"] is True
    assert integ["orphan_chunks"] == 0
    assert integ["orphan_sections"] == 0
    assert {r["rel_path"] for r in _chunks(store)} == {"gosnell.md"}


def test_embedding_reuse_across_minor_document_edits(tmp_path: Path):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    doc = col_dir / "book.md"
    sec1 = "# Chapter 1\n\n" + ("Unchanged body prose about Le Figaro in 1936. " * 25)
    sec2 = "# Chapter 2\n\nOriginal paragraph about Al-Umma in 1933."
    doc.write_text(sec1 + "\n\n" + sec2 + "\n", encoding="utf-8")

    cfg = _make_cfg(tmp_path, col_dir)
    store = _store(cfg)
    sync_collection(store, cfg.collections["lit"], quiet=True)

    before = _chunks(store)
    assert len(before) >= 2
    # A distinct vector per chunk, so a reused vector can be traced to its chunk.
    cids = [r["chunk_id"] for r in before]
    store.set_vectors(cids, [_fake_vec(0.001 * (i + 1)) for i in range(len(cids))], cfg.embed_model)
    old_vec = {
        (r["title"], r["heading_path"], r["text"]): _fake_vec(0.001 * (i + 1)) for i, r in enumerate(before)
    }

    # Edit only Chapter 2: the other chunks keep their vectors, only the edited chunk needs one.
    doc.write_text(sec1 + "\n\n# Chapter 2\n\nUpdated paragraph about Al-Umma in 1934.\n", encoding="utf-8")
    rep = sync_collection(store, cfg.collections["lit"], quiet=True)
    assert rep.updated == 1

    after = _chunks(store)
    missing = [r for r in after if r["vector"] is None]
    kept = [r for r in after if r["vector"] is not None]
    assert len(missing) == 1
    assert "Updated paragraph" in missing[0]["text"] and missing[0]["embed_model"] is None
    assert len(kept) == len(after) - 1
    for r in kept:
        key = (r["title"], r["heading_path"], r["text"])
        assert key in old_vec
        assert r["embed_model"] == cfg.embed_model
        assert r["vector"] == [float(f) for f in np.float32(old_vec[key])]
    assert store.integrity()["ok"] is True


def test_content_edit_keeps_docid(cli_env, tmp_path: Path):
    from zapiski.config import load_config

    cfg = load_config()
    assert cfg.store_path.name == "zapiski.lancedb" and cfg.store_path.exists()
    store = _store(cfg)
    before = store.document_by_key(stable_doc_key("lit", "short.md"))
    assert before is not None
    assert before["docid"] == docid_for("lit", "short.md")

    (cli_env / "short.md").write_text("# Short\n\nAl-Umma was refounded in 1931.\n", encoding="utf-8")
    rep = sync_all(store, cfg, quiet=True)
    assert rep[0].updated == 1 and rep[0].errors == []

    after = store.document_by_key(stable_doc_key("lit", "short.md"))
    assert after["docid"] == before["docid"]
    assert after["sha256"] != before["sha256"]
    texts = [r["text"] for r in _chunks(store) if r["rel_path"] == "short.md"]
    assert any("refounded in 1931" in t for t in texts)
    assert not any("founded in 1930" in t for t in texts)
    assert all(r["docid"] == before["docid"] for r in _chunks(store) if r["rel_path"] == "short.md")


def test_reconverted_pdf_to_md_keeps_docid(tmp_path: Path):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    pdf = fitz.open()
    pdf.new_page().insert_text((72, 72), "Scanned book about Al-Umma.")
    pdf.save(str(col_dir / "book.pdf"))
    pdf.close()
    cfg = _make_cfg(tmp_path, col_dir)
    store = _store(cfg)
    sync_collection(store, cfg.collections["lit"], quiet=True)
    docid = store.documents("lit")[0]["docid"]

    # A Markdown conversion of the same book appears next to the PDF: the .md wins, same docid.
    (col_dir / "book.md").write_text("# Book\n\nConverted text about Al-Umma.\n", encoding="utf-8")
    rep = sync_collection(store, cfg.collections["lit"], quiet=True)
    assert rep.added == 1 and rep.removed == 1 and rep.errors == []
    docs = store.documents("lit")
    assert [(d["rel_path"], d["source_type"], d["docid"]) for d in docs] == [("book.md", "md", docid)]
    assert {r["rel_path"] for r in _chunks(store)} == {"book.md"}
    assert store.integrity()["ok"] is True


def test_doc_key_collision_is_an_error_and_writes_nothing(tmp_path: Path, capsys):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    (col_dir / "x.md").write_text("# X md\n\nmarkdown body alpha\n", encoding="utf-8")
    col = CollectionConfig(name="lit", path=col_dir, pattern="**/*", include_pdf=False)
    store = Store.open(tmp_path / "zapiski.lancedb")
    sync_collection(store, col, quiet=True)
    stored = store.document_by_key(stable_doc_key("lit", "x.md"))
    chunks_before = _chunks(store)

    # x.txt maps to the same key lit/x: neither file is written, the stored row stays.
    (col_dir / "x.txt").write_text("# X txt\n\ntext body beta\n", encoding="utf-8")
    for run in range(2):
        v = store.version()
        rep = sync_collection(store, col, quiet=False)
        assert len(rep.errors) == 1
        assert "x.md" in rep.errors[0] and "x.txt" in rep.errors[0]
        assert "x.md" in capsys.readouterr().err
        assert rep.added == 0 and rep.updated == 0 and rep.removed == 0
        assert store.document_by_key(stable_doc_key("lit", "x.md")) == stored
        assert _chunks(store) == chunks_before
        if run == 1:
            assert store.version() == v

    rep = sync_collection(store, col, quiet=True)
    assert capsys.readouterr().err == ""


def test_doc_key_collision_keeps_stored_row_of_another_rel_path(tmp_path: Path):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    old = col_dir / "x.markdown"
    old.write_text("# X\n\nold body\n", encoding="utf-8")
    col = CollectionConfig(name="lit", path=col_dir, pattern="**/*", include_pdf=False)
    store = Store.open(tmp_path / "zapiski.lancedb")
    sync_collection(store, col, quiet=True)
    stored = store.document_by_key(stable_doc_key("lit", "x.md"))
    assert stored["rel_path"] == "x.markdown"

    # The stored file goes away while two new files claim its key: the stored row is left alone.
    old.unlink()
    (col_dir / "x.md").write_text("# X md\n\nalpha\n", encoding="utf-8")
    (col_dir / "x.txt").write_text("# X txt\n\nbeta\n", encoding="utf-8")
    v = store.version()
    rep = sync_collection(store, col, quiet=True)
    assert len(rep.errors) == 1 and rep.removed == 0
    assert store.document_by_key(stable_doc_key("lit", "x.md")) == stored
    assert store.version() == v


def test_removed_file_removed_from_store(tmp_path: Path):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    (col_dir / "keep.md").write_text("# Keep\n\nKept note.\n", encoding="utf-8")
    gone = col_dir / "gone.md"
    gone.write_text("# Gone\n\nSoon removed note about Al-Basair.\n", encoding="utf-8")

    cfg = _make_cfg(tmp_path, col_dir)
    store = _store(cfg)
    sync_collection(store, cfg.collections["lit"], quiet=True)
    assert store.document_by_key(stable_doc_key("lit", "gone.md")) is not None

    gone.unlink()
    rep = sync_collection(store, cfg.collections["lit"], quiet=True)
    assert rep.removed == 1 and rep.unchanged == 1

    assert store.document_by_key(stable_doc_key("lit", "gone.md")) is None
    assert not [r for r in _chunks(store) if r["rel_path"] == "gone.md"]
    assert not store._rows("sections", f"doc_key = '{stable_doc_key('lit', 'gone.md')}'")
    assert lexical.bm25_candidates(store, "Basair", SearchFilters())[0] == []


def test_sync_builds_indexes_then_optimizes_and_force_tags(tmp_path: Path):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    (col_dir / "a.md").write_text("# A\n\nAl-Umma was founded in 1930.\n", encoding="utf-8")
    cfg = _make_cfg(tmp_path, col_dir)
    store = _store(cfg)

    sync_collection(store, cfg.collections["lit"], quiet=True)
    assert set(store.index_names()) == {"text_idx", "title_idx", "heading_path_idx", "text_ng_idx"}
    ops = [v["op"] for v in store.list_versions()]
    assert ops.count("ensure_indexes") == 1

    # Unchanged collection: no writes, so no maintenance and no new store version.
    v = store.version()
    rep = sync_collection(store, cfg.collections["lit"], quiet=True)
    assert rep.unchanged == 1 and store.version() == v

    (col_dir / "b.md").write_text("# B\n\nAl-Basair.\n", encoding="utf-8")
    sync_collection(store, cfg.collections["lit"], quiet=True)
    ops = [v["op"] for v in store.list_versions()]
    assert ops.count("ensure_indexes") == 1 and ops[-1] == "optimize"

    sync_all(store, cfg, force=True, quiet=True)
    tags = [t for v in store.list_versions() for t in v["tags"]]
    assert len(tags) == 1 and tags[0].startswith("rebuild-")


def test_pdf_md_dedup_and_standalone_pdf_ingestion(tmp_path: Path):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    # Pair with same stem: should index only the .md
    (col_dir / "paired.md").write_text("# Paired\n\nMarkdown version of paired paper.\n", encoding="utf-8")
    pdf1 = fitz.open()
    pdf1.new_page().insert_text((72, 72), "PDF duplicate should be skipped.")
    pdf1.save(str(col_dir / "paired.pdf"))
    pdf1.close()

    # Standalone PDF: should be ingested automatically!
    pdf2 = fitz.open()
    pdf2.new_page().insert_text((72, 72), "Standalone PDF about stance detection in PLOS ONE.")
    pdf2.save(str(col_dir / "standalone.pdf"))
    pdf2.close()

    cfg = _make_cfg(tmp_path, col_dir)
    store = _store(cfg)
    rep = sync_collection(store, cfg.collections["lit"], quiet=True)
    assert rep.added == 2

    rows = store.documents("lit")
    assert [(r["rel_path"], r["source_type"]) for r in rows] == [
        ("paired.md", "md"),
        ("standalone.pdf", "pdf"),
    ]


def test_bib_citekey_linked_and_relinked_when_bib_changes(tmp_path: Path):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    (col_dir / "gosnell.md").write_text(
        "---\ntitle: The Politics of Frenchness in Colonial Algeria\n---\n\n# Ch\n\nText.\n",
        encoding="utf-8",
    )
    bib = tmp_path / "refs.bib"
    bib.write_text("@book{other2000,\n  author = {X, Y},\n  title = {Unrelated},\n  year = {2000}\n}\n", encoding="utf-8")
    cfg = _make_cfg(tmp_path, col_dir, bib_path=bib)
    store = _store(cfg)
    rep = sync_collection(store, cfg.collections["lit"], quiet=True)
    assert rep.bib_linked == 0
    assert [r["citekey"] for r in store._rows("bib_entries")] == ["other2000"]

    bib.write_text(
        "@book{gosnell2002,\n  author = {Gosnell, Jonathan K.},\n"
        "  title = {The Politics of Frenchness in Colonial Algeria},\n  year = {2002}\n}\n",
        encoding="utf-8",
    )
    rep = sync_collection(store, cfg.collections["lit"], quiet=True)
    assert rep.unchanged == 1 and rep.bib_linked == 1
    assert [r["citekey"] for r in store._rows("bib_entries")] == ["gosnell2002"]
    doc = store.document_by_key(stable_doc_key("lit", "gosnell.md"))
    assert doc["citekey"] == "gosnell2002" and doc["year"] == "2002"
    assert {r["citekey"] for r in store._rows("chunks", columns=["citekey"])} == {"gosnell2002"}


def test_chunk_snippets_ocr_fallback_footnote_filter_and_citation_verify_contract(tmp_path: Path, monkeypatch, capsys):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    bib = tmp_path / "refs.bib"
    bib.write_text(
        "@book{gosnell2002,\n  author = {Gosnell, Jonathan K.},\n"
        "  title = {The Politics of Frenchness in Colonial Algeria},\n  year = {2002}\n}\n",
        encoding="utf-8",
    )

    body_lines = [
        "---",
        'title: "The Politics of Frenchness in Colonial Algeria"',
        'author: "Jonathan K. Gosnell"',
        "---",
        "",
        "# Chapter 3: The Press",
        "",
    ]
    body_lines += [f"Background filler sentence number {i} on colonial society." for i in range(40)]
    body_lines += [
        "",
        "After 1945, former subscribers began buying *UEcho d'Alger* edited by Alain de Sérigny.",
        "",
        "Al-Saada was published in Morocco as a pro-protectorate Arabic newspaper.",
        "",
        "## Notes",
        "",
        "1. Emmanuelle Saada discusses citizenship in French colonies.",
    ]
    (col_dir / "gosnell.md").write_text("\n".join(body_lines), encoding="utf-8")

    # Configure isolated Zapiski config & cache dirs via env vars
    monkeypatch.setenv("ZAPISKI_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("ZAPISKI_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.chdir(tmp_path)

    assert cli_main(["collection", "add", str(col_dir), "--name", "algerian_literature", "--bib", str(bib)]) == 0
    capsys.readouterr()
    assert cli_main(["update"]) == 0
    capsys.readouterr()

    # 1. verify_citations.py contract: `zapiski search <title> -c <col> -n 3 --format json`
    rc = cli_main(["search", "The Politics of Frenchness in Colonial Algeria", "-c", "algerian_literature", "-n", "3", "--format", "json"])
    assert rc == 0
    hits = json.loads(capsys.readouterr().out)
    assert len(hits) >= 1
    assert hits[0]["file"] == "zapiski://algerian_literature/gosnell.md"
    assert hits[0]["citekey"] == "gosnell2002"
    assert hits[0]["docid"].startswith("#")

    # 2. OCR typo recall: `L'Echo d'Alger` finds `*UEcho d'Alger*` and lands on exact body line (NOT line 1-3!)
    rc = cli_main(["search", "L'Echo d'Alger", "--fuzzy", "--json"])
    assert rc == 0
    echo_hits = json.loads(capsys.readouterr().out)
    assert len(echo_hits) >= 1
    assert echo_hits[0]["line"] > 40
    assert "UEcho" in echo_hits[0]["snippet"]

    # 3. Footnote filter excludes Emmanuelle Saada note while keeping body Al-Saada
    rc = cli_main(["search", "Saada", "--no-footnotes", "--json"])
    assert rc == 0
    saada_hits = json.loads(capsys.readouterr().out)
    assert all(h["kind"] != "footnote" for h in saada_hits)
    assert any("Al-Saada" in h["snippet"] for h in saada_hits)

    # 4. verify_citations.py contract: `zapiski get "#docid:start:count" --no-line-numbers`
    docid = echo_hits[0]["docid"]
    start = max(1, echo_hits[0]["line"] - 2)
    rc = cli_main(["get", f"{docid}:{start}:5", "--no-line-numbers"])
    assert rc == 0
    got = capsys.readouterr().out
    assert "\n---\n" in got
    passage_body = got.split("\n---\n", 1)[1]
    assert "UEcho d'Alger" in passage_body

    # 5. Citekey lookup in `zapiski get`
    rc = cli_main(["get", f"gosnell2002:{start}-{start+4}", "--no-line-numbers"])
    assert rc == 0
    assert "UEcho d'Alger" in capsys.readouterr().out

    # 6. Empty JSON search returns exit code 0 and valid `[]` so verify_citations.py never crashes
    rc = cli_main(["search", "zzzzNonexistentTerm999", "--format", "json"])
    assert rc == 0
    assert json.loads(capsys.readouterr().out) == []


def test_project_local_zapiski_discovery(tmp_path: Path):
    proj = tmp_path / "my_paper"
    nested = proj / "sections" / "drafts"
    nested.mkdir(parents=True)
    zapiski_dir = proj / ".zapiski"
    zapiski_dir.mkdir()
    (zapiski_dir / "config.yml").write_text("collections: {}\n", encoding="utf-8")
    assert find_project_zapiski_dir(nested) == zapiski_dir.resolve()
