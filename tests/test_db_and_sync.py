"""Integration tests for atomic DB sync, zero orphans, PDF+MD dedup, project-local discovery, and CLI/citation-verify compat."""

from __future__ import annotations

import json
from pathlib import Path

import fitz
import numpy as np

from qmd_next.cli import main as cli_main
from qmd_next.config import CollectionConfig, QmdConfig, find_project_qmd_dir
from qmd_next.db import check_integrity, connect
from qmd_next.indexer import sync_collection
from qmd_next.search import SearchFilters, get_document_passage, search_bm25


def _make_cfg(tmp_path: Path, col_dir: Path, bib_path: Path | None = None) -> QmdConfig:
    return QmdConfig(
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
    con = connect(cfg.db_path)

    rep1 = sync_collection(con, cfg.collections["lit"], quiet=True)
    assert rep1.added == 2 and rep1.removed == 0

    # Attach fake embeddings to every chunk to verify ON DELETE CASCADE
    cids = [r[0] for r in con.execute("SELECT chunk_id FROM chunks").fetchall()]
    fake_vec = np.ones(16, dtype=np.float16).tobytes()
    with con:
        con.executemany(
            "INSERT INTO chunk_embeddings(chunk_id, model_id, dim, vec) VALUES (?, ?, ?, ?)",
            [(cid, cfg.embed_model, 16, fake_vec) for cid in cids],
        )

    # Modify doc_a and delete doc_b
    doc_a.write_text(
        "---\ntitle: The Politics of Frenchness\nauthor: Jonathan Gosnell\n---\n\n"
        "# Chapter 1\n\nL'Écho d'Alger shifted conservative under Alain de Sérigny in 1941.\n",
        encoding="utf-8",
    )
    doc_b.unlink()

    rep2 = sync_collection(con, cfg.collections["lit"], quiet=True)
    assert rep2.updated == 1 and rep2.removed == 1

    integ = check_integrity(con)
    assert integ["ok"] is True
    assert integ["orphan_chunks"] == 0
    assert integ["orphan_embeddings"] == 0
    assert integ["orphan_sections"] == 0
    assert integ["fts_ok"] is True
    con.close()


def test_embedding_reuse_across_minor_document_edits(tmp_path: Path):
    col_dir = tmp_path / "docs"
    col_dir.mkdir()
    doc = col_dir / "book.md"
    sec1 = "# Chapter 1\n\n" + ("Unchanged body prose about Le Figaro in 1936. " * 25)
    sec2 = "# Chapter 2\n\nOriginal paragraph about Al-Umma in 1933."
    doc.write_text(sec1 + "\n\n" + sec2 + "\n", encoding="utf-8")

    cfg = _make_cfg(tmp_path, col_dir)
    con = connect(cfg.db_path)
    sync_collection(con, cfg.collections["lit"], quiet=True)

    cids = [r[0] for r in con.execute("SELECT chunk_id FROM chunks").fetchall()]
    assert len(cids) >= 2
    fake_vec = np.ones(16, dtype=np.float16).tobytes()
    with con:
        con.executemany(
            "INSERT INTO chunk_embeddings(chunk_id, model_id, dim, vec) VALUES (?, ?, ?, ?)",
            [(cid, cfg.embed_model, 16, fake_vec) for cid in cids],
        )

    # Edit only Chapter 2: Chapter 1's embedding must be preserved, Chapter 2 must need re-embedding
    doc.write_text(sec1 + "\n\n# Chapter 2\n\nUpdated paragraph about Al-Umma in 1934.\n", encoding="utf-8")
    sync_collection(con, cfg.collections["lit"], quiet=True)

    total_chunks = con.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
    embedded_chunks = con.execute("SELECT COUNT(*) FROM chunk_embeddings").fetchone()[0]
    assert embedded_chunks >= 1
    assert embedded_chunks < total_chunks
    assert check_integrity(con)["ok"] is True
    con.close()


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
    con = connect(cfg.db_path)
    rep = sync_collection(con, cfg.collections["lit"], quiet=True)
    assert rep.added == 2

    rows = con.execute("SELECT rel_path, source_type FROM documents ORDER BY rel_path").fetchall()
    assert [(r["rel_path"], r["source_type"]) for r in rows] == [
        ("paired.md", "md"),
        ("standalone.pdf", "pdf"),
    ]
    con.close()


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

    # Configure isolated QMD config & cache dirs via env vars
    monkeypatch.setenv("QMD_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("QMD_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.chdir(tmp_path)

    assert cli_main(["collection", "add", str(col_dir), "--name", "algerian_literature", "--bib", str(bib)]) == 0
    capsys.readouterr()
    assert cli_main(["update"]) == 0
    capsys.readouterr()

    # 1. verify_citations.py contract: `qmd search <title> -c <col> -n 3 --format json`
    rc = cli_main(["search", "The Politics of Frenchness in Colonial Algeria", "-c", "algerian_literature", "-n", "3", "--format", "json"])
    assert rc == 0
    hits = json.loads(capsys.readouterr().out)
    assert len(hits) >= 1
    assert hits[0]["file"] == "qmd://algerian_literature/gosnell.md"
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

    # 4. verify_citations.py contract: `qmd get "#docid:start:count" --no-line-numbers`
    docid = echo_hits[0]["docid"]
    start = max(1, echo_hits[0]["line"] - 2)
    rc = cli_main(["get", f"{docid}:{start}:5", "--no-line-numbers"])
    assert rc == 0
    got = capsys.readouterr().out
    assert "\n---\n" in got
    passage_body = got.split("\n---\n", 1)[1]
    assert "UEcho d'Alger" in passage_body

    # 5. Citekey lookup in `qmd get`
    rc = cli_main(["get", f"gosnell2002:{start}-{start+4}", "--no-line-numbers"])
    assert rc == 0
    assert "UEcho d'Alger" in capsys.readouterr().out

    # 6. Empty JSON search returns exit code 0 and valid `[]` so verify_citations.py never crashes
    rc = cli_main(["search", "zzzzNonexistentTerm999", "--format", "json"])
    assert rc == 0
    assert json.loads(capsys.readouterr().out) == []


def test_project_local_qmd_discovery(tmp_path: Path):
    proj = tmp_path / "my_paper"
    nested = proj / "sections" / "drafts"
    nested.mkdir(parents=True)
    qmd_dir = proj / ".qmd"
    qmd_dir.mkdir()
    (qmd_dir / "config.yml").write_text("collections: {}\n", encoding="utf-8")
    assert find_project_qmd_dir(nested) == qmd_dir.resolve()
