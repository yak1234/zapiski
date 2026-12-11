"""Normalized, chunk-first SQLite database layer with FTS5 (unicode61 + trigram) and CASCADE embeddings."""

from __future__ import annotations

import sqlite3
from pathlib import Path
from typing import Iterable

SCHEMA_VERSION = "2"

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
    doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
    collection TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    abs_path TEXT NOT NULL,
    docid_short TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'md',
    sha256 TEXT NOT NULL,
    mtime_ns INTEGER NOT NULL,
    size_bytes INTEGER NOT NULL,
    title TEXT NOT NULL,
    citekey TEXT,
    authors TEXT,
    year TEXT,
    page_count INTEGER,
    line_count INTEGER NOT NULL DEFAULT 0,
    raw_text TEXT NOT NULL,
    updated_at REAL NOT NULL,
    UNIQUE(collection, rel_path)
);

CREATE INDEX IF NOT EXISTS idx_documents_collection ON documents(collection);
CREATE INDEX IF NOT EXISTS idx_documents_docid_short ON documents(docid_short);
CREATE INDEX IF NOT EXISTS idx_documents_citekey ON documents(citekey);
CREATE INDEX IF NOT EXISTS idx_documents_sha256 ON documents(sha256);

CREATE TABLE IF NOT EXISTS sections (
    section_id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id INTEGER NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
    parent_id INTEGER REFERENCES sections(section_id) ON DELETE SET NULL,
    level INTEGER NOT NULL,
    heading TEXT NOT NULL,
    heading_path TEXT NOT NULL,
    line_start INTEGER NOT NULL,
    line_end INTEGER NOT NULL,
    page_start INTEGER,
    page_end INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sections_doc_id ON sections(doc_id);

CREATE TABLE IF NOT EXISTS chunks (
    chunk_id INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_id INTEGER NOT NULL REFERENCES documents(doc_id) ON DELETE CASCADE,
    section_id INTEGER REFERENCES sections(section_id) ON DELETE SET NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('body', 'footnote', 'bibliography', 'frontmatter', 'index')),
    title TEXT NOT NULL DEFAULT '',
    heading_path TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL,
    line_start INTEGER NOT NULL,
    line_end INTEGER NOT NULL,
    page_num INTEGER,
    char_start INTEGER NOT NULL DEFAULT 0,
    char_end INTEGER NOT NULL DEFAULT 0,
    UNIQUE(doc_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_chunks_doc_id ON chunks(doc_id);
CREATE INDEX IF NOT EXISTS idx_chunks_kind ON chunks(kind);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    title,
    heading_path,
    text,
    content='chunks',
    content_rowid='chunk_id',
    tokenize='unicode61 remove_diacritics 2'
);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_trigram USING fts5(
    text,
    content='chunks',
    content_rowid='chunk_id',
    tokenize='trigram'
);

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, title, heading_path, text)
    VALUES (new.chunk_id, new.title, new.heading_path, new.text);
    INSERT INTO chunks_trigram(rowid, text)
    VALUES (new.chunk_id, new.text);
END;

CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, title, heading_path, text)
    VALUES ('delete', old.chunk_id, old.title, old.heading_path, old.text);
    INSERT INTO chunks_trigram(chunks_trigram, rowid, text)
    VALUES ('delete', old.chunk_id, old.text);
END;

CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, title, heading_path, text)
    VALUES ('delete', old.chunk_id, old.title, old.heading_path, old.text);
    INSERT INTO chunks_trigram(chunks_trigram, rowid, text)
    VALUES ('delete', old.chunk_id, old.text);
    INSERT INTO chunks_fts(rowid, title, heading_path, text)
    VALUES (new.chunk_id, new.title, new.heading_path, new.text);
    INSERT INTO chunks_trigram(rowid, text)
    VALUES (new.chunk_id, new.text);
END;

CREATE TABLE IF NOT EXISTS chunk_embeddings (
    chunk_id INTEGER PRIMARY KEY REFERENCES chunks(chunk_id) ON DELETE CASCADE,
    model_id TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vec BLOB NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chunk_embeddings_model ON chunk_embeddings(model_id);

CREATE TABLE IF NOT EXISTS bib_entries (
    collection TEXT NOT NULL,
    citekey TEXT NOT NULL,
    title TEXT NOT NULL,
    authors TEXT NOT NULL DEFAULT '',
    year TEXT NOT NULL DEFAULT '',
    entry_type TEXT NOT NULL DEFAULT 'misc',
    PRIMARY KEY (collection, citekey)
);
"""


def connect(db_path: Path) -> sqlite3.Connection:
    """Open the SQLite DB with WAL mode, strict foreign keys, and safe busy timeout."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(db_path), timeout=30.0)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON;")
    con.execute("PRAGMA journal_mode = WAL;")
    con.execute("PRAGMA synchronous = NORMAL;")
    con.execute("PRAGMA busy_timeout = 15000;")
    con.execute("PRAGMA temp_store = MEMORY;")
    init_schema(con)
    return con


def init_schema(con: sqlite3.Connection) -> None:
    """Create tables, FTS5 indexes, and sync triggers if missing."""
    con.executescript(SCHEMA_SQL)
    con.execute(
        "INSERT OR REPLACE INTO meta(key, value) VALUES('schema_version', ?)",
        (SCHEMA_VERSION,),
    )
    con.commit()


def delete_document(con: sqlite3.Connection, doc_id: int) -> None:
    """Delete a document and cleanly remove all child chunks, embeddings, sections, and FTS entries.

    Deleting chunks explicitly before documents guarantees FTS5 AFTER DELETE triggers always fire,
    and ON DELETE CASCADE ensures embeddings and sections are atomically removed as well.
    """
    con.execute("DELETE FROM chunks WHERE doc_id = ?", (doc_id,))
    con.execute("DELETE FROM sections WHERE doc_id = ?", (doc_id,))
    con.execute("DELETE FROM documents WHERE doc_id = ?", (doc_id,))


def check_integrity(con: sqlite3.Connection) -> dict[str, object]:
    """Run SQLite foreign-key check, orphan checks, and FTS5 integrity checks."""
    fk_errors = [dict(r) for r in con.execute("PRAGMA foreign_key_check;").fetchall()]
    orphan_chunks = con.execute(
        "SELECT COUNT(*) FROM chunks c LEFT JOIN documents d ON c.doc_id = d.doc_id WHERE d.doc_id IS NULL"
    ).fetchone()[0]
    orphan_embeddings = con.execute(
        "SELECT COUNT(*) FROM chunk_embeddings e LEFT JOIN chunks c ON e.chunk_id = c.chunk_id WHERE c.chunk_id IS NULL"
    ).fetchone()[0]
    orphan_sections = con.execute(
        "SELECT COUNT(*) FROM sections s LEFT JOIN documents d ON s.doc_id = d.doc_id WHERE d.doc_id IS NULL"
    ).fetchone()[0]

    fts_ok = True
    fts_error = None
    try:
        con.execute("INSERT INTO chunks_fts(chunks_fts) VALUES('integrity-check')")
        con.execute("INSERT INTO chunks_trigram(chunks_trigram) VALUES('integrity-check')")
    except sqlite3.DatabaseError as exc:
        fts_ok = False
        fts_error = str(exc)

    return {
        "ok": (not fk_errors and orphan_chunks == 0 and orphan_embeddings == 0 and orphan_sections == 0 and fts_ok),
        "fk_errors": fk_errors,
        "orphan_chunks": orphan_chunks,
        "orphan_embeddings": orphan_embeddings,
        "orphan_sections": orphan_sections,
        "fts_ok": fts_ok,
        "fts_error": fts_error,
    }


def rebuild_fts(con: sqlite3.Connection) -> None:
    """Rebuild both FTS5 indexes from the authoritative chunks table."""
    con.execute("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')")
    con.execute("INSERT INTO chunks_trigram(chunks_trigram) VALUES('rebuild')")
    con.commit()


def stats(con: sqlite3.Connection, collections: Iterable[str] | None = None) -> dict[str, object]:
    """Return high-level counts per collection and chunk kind."""
    where = ""
    params: list[object] = []
    if collections:
        cols = list(collections)
        placeholders = ",".join("?" for _ in cols)
        where = f" WHERE d.collection IN ({placeholders})"
        params.extend(cols)

    doc_count = con.execute(f"SELECT COUNT(*) FROM documents d{where}", params).fetchone()[0]
    chunk_count = con.execute(
        f"SELECT COUNT(*) FROM chunks c JOIN documents d ON c.doc_id = d.doc_id{where}", params
    ).fetchone()[0]
    emb_count = con.execute(
        f"SELECT COUNT(*) FROM chunk_embeddings e JOIN chunks c ON e.chunk_id = c.chunk_id "
        f"JOIN documents d ON c.doc_id = d.doc_id{where}",
        params,
    ).fetchone()[0]
    linked_bib = con.execute(
        f"SELECT COUNT(*) FROM documents d{where}" + (" AND" if where else " WHERE") + " d.citekey IS NOT NULL",
        params,
    ).fetchone()[0]

    kind_rows = con.execute(
        f"SELECT c.kind, COUNT(*) as n FROM chunks c JOIN documents d ON c.doc_id = d.doc_id{where} GROUP BY c.kind",
        params,
    ).fetchall()
    by_kind = {r["kind"]: r["n"] for r in kind_rows}

    col_rows = con.execute(
        """
        SELECT d.collection,
               COUNT(DISTINCT d.doc_id) AS docs,
               COUNT(c.chunk_id) AS chunks,
               COUNT(e.chunk_id) AS embedded,
               SUM(CASE WHEN d.citekey IS NOT NULL THEN 1 ELSE 0 END) AS docs_with_citekey_chunks
        FROM documents d
        LEFT JOIN chunks c ON c.doc_id = d.doc_id
        LEFT JOIN chunk_embeddings e ON e.chunk_id = c.chunk_id
        GROUP BY d.collection
        ORDER BY d.collection
        """
    ).fetchall()

    return {
        "documents": doc_count,
        "chunks": chunk_count,
        "embedded_chunks": emb_count,
        "unembedded_chunks": chunk_count - emb_count,
        "linked_citekeys": linked_bib,
        "by_kind": by_kind,
        "collections": [dict(r) for r in col_rows],
    }
