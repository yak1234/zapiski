"""`zapiski migrate`: move a legacy index-v2.sqlite into the LanceDB store without re-embedding."""

from __future__ import annotations

import hashlib
import sqlite3
from pathlib import Path

import numpy as np
import pytest

from zapiski.cli import main as cli_main
from zapiski.config import CollectionConfig, ZapiskiConfig, load_config
from zapiski.migrate import LEGACY_SCHEMA_SQL, MigrationError, migrate_sqlite
from zapiski.search import SearchFilters, search_vector
from zapiski.store import EMBED_DIM, Store, docid_for, stable_doc_key

LONG_TEXT = " ".join(f"Phrase {i} sur la presse coloniale à Alger, الجزائر." for i in range(2500))


def _vec(seed: int, dim: int = EMBED_DIM) -> np.ndarray:
    rng = np.random.default_rng(seed)
    v = rng.standard_normal(dim).astype(np.float32)
    return (v / np.linalg.norm(v)).astype(np.float16)


def _build_legacy(path: Path, model_id: str, *, extra: bool = False) -> dict:
    """A legacy SQLite index: 2 docs, 4 chunks, 4 vectors (dim 768). With `extra`, a third
    document with one chunk lacking an embedding and one with a 384-dim embedding."""
    con = sqlite3.connect(str(path))
    con.executescript(LEGACY_SCHEMA_SQL)
    con.execute("INSERT INTO meta(key, value) VALUES('schema_version', '2')")
    docs = [
        ("lit", "book.md", "#aaa111", "a" * 64, "The Politics of Frenchness", "lewis2017", "Lewis, M.", "2017",
         "# The Politics of Frenchness\n\n## Intro\n\n" + LONG_TEXT + "\n\n# Bibliography\n\n* Ageron 1979."),
        ("lit", "sub/short.md", "#bbb222", "b" * 64, "Short", None, None, None,
         "# Short\n\nAl-Umma was founded in 1930.\nSecond line.\nThird line.\n"),
    ]
    if extra:
        docs.append(("lit", "third.md", "#ccc333", "c" * 64, "Third", None, None, None,
                     "# Third\n\nOne.\n\nTwo.\n"))
    doc_ids = {}
    for col, rel, short, sha, title, ck, au, yr, raw in docs:
        cur = con.execute(
            "INSERT INTO documents(collection, rel_path, abs_path, docid_short, source_type, sha256, mtime_ns,"
            " size_bytes, title, citekey, authors, year, page_count, line_count, raw_text, updated_at)"
            " VALUES (?, ?, ?, ?, 'md', ?, 123, 456, ?, ?, ?, ?, NULL, ?, ?, 1.5)",
            (col, rel, f"/abs/{rel}", short, sha, title, ck, au, yr, len(raw.split("\n")), raw),
        )
        doc_ids[rel] = cur.lastrowid

    def section(doc, parent, level, heading, hp, ls, le):
        return con.execute(
            "INSERT INTO sections(doc_id, parent_id, level, heading, heading_path, line_start, line_end)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (doc_ids[doc], parent, level, heading, hp, ls, le),
        ).lastrowid

    s1 = section("book.md", None, 1, "The Politics of Frenchness", "The Politics of Frenchness", 1, 6)
    s2 = section("book.md", s1, 2, "Intro", "The Politics of Frenchness > Intro", 3, 6)
    s3 = section("book.md", None, 1, "Bibliography", "Bibliography", 7, 9)
    s4 = section("sub/short.md", None, 1, "Short", "Short", 1, 5)

    chunks = [
        ("book.md", s1, 0, "body", "The Politics of Frenchness", "The Politics of Frenchness", "# The Politics of Frenchness", 1, 1, None, 0, 28),
        ("book.md", s2, 1, "body", "Intro", "The Politics of Frenchness > Intro", LONG_TEXT, 3, 5, 2, 30, 30 + len(LONG_TEXT)),
        ("book.md", s3, 2, "bibliography", "Bibliography", "Bibliography", "* Ageron 1979.", 9, 9, 3, 900, 914),
        ("sub/short.md", s4, 0, "body", "Short", "Short", "Al-Umma was founded in 1930.\nSecond line.", 3, 4, None, 9, 50),
    ]
    if extra:
        chunks += [
            ("third.md", None, 0, "body", "Third", "", "One.", 3, 3, None, 8, 12),
            ("third.md", None, 1, "body", "Third", "", "Two.", 5, 5, None, 14, 18),
        ]
    vectors = {}
    for i, (doc, sec, seq, kind, title, hp, text, ls, le, pg, cs, ce) in enumerate(chunks):
        cid = con.execute(
            "INSERT INTO chunks(doc_id, section_id, seq, kind, title, heading_path, text, line_start, line_end,"
            " page_num, char_start, char_end) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (doc_ids[doc], sec, seq, kind, title, hp, text, ls, le, pg, cs, ce),
        ).lastrowid
        if doc == "third.md" and seq == 0:
            continue  # no embedding
        dim = 384 if doc == "third.md" else EMBED_DIM
        v = _vec(i, dim)
        con.execute(
            "INSERT INTO chunk_embeddings(chunk_id, model_id, dim, vec) VALUES (?, ?, ?, ?)",
            (cid, model_id, dim, v.tobytes()),
        )
        vectors[(doc, seq)] = v
    con.execute(
        "INSERT INTO bib_entries(collection, citekey, title, authors, year, entry_type)"
        " VALUES ('lit', 'lewis2017', 'The Politics of Frenchness', 'Lewis, M.', '2017', 'book')"
    )
    con.commit()
    con.close()
    return {"vectors": vectors, "chunks": chunks}


def _sqlite_chunk_rows(path: Path) -> list[tuple]:
    con = sqlite3.connect(str(path))
    rows = con.execute(
        "SELECT d.collection, d.rel_path, c.seq, c.kind, c.title, c.heading_path, c.text, c.line_start,"
        " c.line_end, c.page_num, c.char_start, c.char_end FROM chunks c JOIN documents d ON c.doc_id = d.doc_id"
        " ORDER BY d.collection, d.rel_path, c.seq"
    ).fetchall()
    con.close()
    return rows


def _file_digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


@pytest.fixture
def env(tmp_path: Path):
    cfg = ZapiskiConfig(
        config_path=tmp_path / "i.yml",
        db_path=tmp_path / "index-v2.sqlite",
        run_dir=tmp_path / "run",
        models_dir=tmp_path / "m",
        collections={"lit": CollectionConfig(name="lit", path=tmp_path / "docs")},
    )
    store = Store.open(cfg.store_path)
    yield cfg, store
    store.close()


class _NoDocEmbedDaemon:
    def __init__(self, q):
        self.q = q

    def embed_query(self, q):
        return np.asarray(self.q, dtype=np.float32)

    def embed_texts(self, *a, **k):  # pragma: no cover - must never be called
        raise AssertionError("migration must not embed documents")


def test_migrate_copies_everything_without_reembedding(env):
    cfg, store = env
    fx = _build_legacy(cfg.db_path, cfg.embed_model)
    digest = _file_digest(cfg.db_path)

    report = migrate_sqlite(cfg.db_path, store, cfg)

    assert (report.documents, report.chunks, report.vectors, report.aliases) == (2, 4, 4, 2)
    assert report.missing_vectors == 0 and report.bad_dim_vectors == 0
    assert report.sections == 4 and report.bib_entries == 1
    assert report.tag.startswith("rebuild-")
    assert _file_digest(cfg.db_path) == digest  # the SQLite file is never written

    # Old content-hash docids resolve via doc_aliases; new docids come from collection + rel_path.
    book = store.find_document("#aaa111")
    assert book["doc_key"] == stable_doc_key("lit", "book.md")
    assert book["docid"] == docid_for("lit", "book.md")
    assert book["sha256"] == "a" * 64
    assert book["citekey"] == "lewis2017"
    assert store.find_document("#bbb222")["rel_path"] == "sub/short.md"

    # Chunks are byte-identical to the SQLite rows (text never shortened).
    migrated = []
    for d in store.documents():
        for c in store.document_chunks(d["doc_key"]):
            migrated.append(
                (c["collection"], c["rel_path"], c["seq"], c["kind"], c["title"], c["heading_path"], c["text"],
                 c["line_start"], c["line_end"], c["page_num"], c["char_start"], c["char_end"])
            )
    assert migrated == _sqlite_chunk_rows(cfg.db_path)
    assert any(len(row[6]) == len(LONG_TEXT) for row in migrated)

    # Vectors equal the originals within float16 precision, with their model id.
    for d in store.documents():
        for c in store.document_chunks(d["doc_key"]):
            orig = fx["vectors"][(d["rel_path"], c["seq"])]
            assert c["embed_model"] == cfg.embed_model
            np.testing.assert_allclose(np.asarray(c["vector"], dtype=np.float32), orig.astype(np.float32), rtol=0, atol=1e-7)

    # Sections keep their order and parent links.
    secs = sorted(store._rows("sections", f"doc_key = 'lit/book'"), key=lambda r: r["section_seq"])
    assert [(s["section_seq"], s["parent_seq"], s["heading"]) for s in secs] == [
        (0, None, "The Politics of Frenchness"),
        (1, 0, "Intro"),
        (2, None, "Bibliography"),
    ]
    assert store._rows("bib_entries")[0]["citekey"] == "lewis2017"

    # FTS indexes exist, and vector search works with only a query embedding.
    assert set(store.index_names()) >= {"text_idx", "title_idx", "heading_path_idx", "text_ng_idx"}
    q = fx["vectors"][("sub/short.md", 0)].astype(np.float32)
    hits = search_vector(store, cfg, "anything", SearchFilters(), limit=3, daemon=_NoDocEmbedDaemon(q))
    assert hits[0].rel_path == "sub/short.md"
    assert hits[0].chunk_text == "Al-Umma was founded in 1930.\nSecond line."


def test_migrate_reports_missing_and_wrong_dim_vectors(env):
    cfg, store = env
    _build_legacy(cfg.db_path, cfg.embed_model, extra=True)
    report = migrate_sqlite(cfg.db_path, store, cfg)
    assert (report.documents, report.chunks, report.vectors, report.aliases) == (3, 6, 4, 3)
    assert report.missing_vectors == 1
    assert report.bad_dim_vectors == 1
    third = store.document_chunks(stable_doc_key("lit", "third.md"))
    assert len(third) == 2  # kept, never dropped
    assert [c["vector"] for c in third] == [None, None]
    assert [c["embed_model"] for c in third] == [None, None]


def test_migrate_refuses_non_empty_store_unless_forced(env):
    cfg, store = env
    _build_legacy(cfg.db_path, cfg.embed_model)
    migrate_sqlite(cfg.db_path, store, cfg)
    with pytest.raises(MigrationError, match="already has"):
        migrate_sqlite(cfg.db_path, store, cfg)

    tags_before = {v["version"]: v["tags"] for v in store.list_versions()}
    report = migrate_sqlite(cfg.db_path, store, cfg, force=True)
    assert (report.documents, report.chunks, report.vectors, report.aliases) == (2, 4, 4, 2)
    assert report.removed_documents == 2
    # The forced run tagged the previous (migrated) state before replacing it.
    tagged = [v for v in store.list_versions() if report.tag in v["tags"]]
    assert tagged and tagged[0]["version"] in tags_before
    assert store.chunk_count() == 4
    assert len(store._rows("doc_aliases")) == 2
    assert len(store._rows("bib_entries")) == 1


def test_migrate_failure_names_written_count_and_recovery_command(env, monkeypatch):
    cfg, store = env
    _build_legacy(cfg.db_path, cfg.embed_model)
    real = store.replace_document
    calls = {"n": 0}

    def fail_second(*a, **k):
        calls["n"] += 1
        if calls["n"] == 2:
            raise OSError("disk full")
        return real(*a, **k)

    monkeypatch.setattr(store, "replace_document", fail_second)
    with pytest.raises(MigrationError) as info:
        migrate_sqlite(cfg.db_path, store, cfg)
    msg = str(info.value)
    pre = [v for v in store.list_versions() if any(t.startswith("rebuild-") for t in v["tags"])]
    assert len(pre) == 1
    assert "after writing 1 of 2 documents (OSError: disk full)" in msg
    assert f"`zapiski versions --restore {pre[0]['version']}`" in msg
    assert "`zapiski migrate --force`" in msg


def test_migrate_failure_on_alias_counts_document_without_alias(env, monkeypatch):
    cfg, store = env
    _build_legacy(cfg.db_path, cfg.embed_model)

    def fail_alias(*a, **k):
        raise OSError("alias write failed")

    monkeypatch.setattr(store, "add_alias", fail_alias)
    with pytest.raises(MigrationError) as info:
        migrate_sqlite(cfg.db_path, store, cfg)
    assert "after writing 0 of 2 documents (document 1 has its rows but no alias)" in str(info.value)


def test_migrate_missing_file_is_an_error(env):
    cfg, store = env
    with pytest.raises(MigrationError, match="does not exist"):
        migrate_sqlite(cfg.db_path, store, cfg)


def test_cli_migrate_and_get_by_old_docid(tmp_path: Path, monkeypatch, capsys):
    monkeypatch.setenv("ZAPISKI_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("ZAPISKI_CACHE_DIR", str(tmp_path / "cache"))
    monkeypatch.setenv("ZAPISKI_DB_PATH", str(tmp_path / "cache" / "index-v2.sqlite"))
    monkeypatch.chdir(tmp_path)
    cfg = load_config()
    src = tmp_path / "legacy" / "index-v2.sqlite"
    src.parent.mkdir()
    _build_legacy(src, cfg.embed_model)

    assert cli_main(["migrate", "--from", str(src)]) == 0
    out = capsys.readouterr().out
    assert "2 documents" in out and "4 chunks" in out and "4 vectors" in out and "2 aliases" in out

    assert cli_main(["get", "#bbb222:3:2", "--no-line-numbers"]) == 0
    got = capsys.readouterr().out
    assert "Al-Umma was founded in 1930.\nSecond line." in got
    assert "Third line." not in got

    assert cli_main(["migrate", "--from", str(src)]) == 2
    assert "already has" in capsys.readouterr().err
    assert cli_main(["migrate", "--from", str(src), "--force"]) == 0
    assert "--force: removed 2 document(s) from the store" in capsys.readouterr().out

    assert cli_main(["migrate", "--from", str(tmp_path / "nope.sqlite")]) == 2
    assert "does not exist" in capsys.readouterr().err
