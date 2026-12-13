"""`zapiski migrate`: move a legacy SQLite index (`index-v2.sqlite`) into the LanceDB store.

Nothing is re-parsed, re-chunked or re-embedded: every document, section, chunk and BibTeX entry
is copied as stored, and each chunk's float16 embedding is widened to float32 with its model id.

- The SQLite file is opened read-only (`mode=ro` URI, `PRAGMA query_only`); it is never written
  or checkpointed. If it cannot be opened read-only, the reason is raised. For a database in WAL
  mode, SQLite itself may create the `-shm` / `-wal` sidecar files next to it even on a read-only
  open; the main database file is never written.
- Each document gets its new `doc_key` / `docid` from collection + rel_path; its old content-hash
  docid (`docid_short`) is kept as a doc alias, so `#<old docid>` still resolves.
- A chunk without an embedding, or whose embedding is not 768-dimensional, is migrated with a
  NULL vector and counted in the report (never dropped).
- The store is tagged `rebuild-<UTC time>` before anything is written. A store that already has
  documents is refused unless `force`; with `force`, the collections present in the SQLite file
  are deleted from the store (after the tag) and written again, and the number of store documents
  removed is reported.
- If a write fails, the error names how many documents were fully written and the exact recovery
  command: `zapiski versions --restore <N>` (the store version from before the migration), or
  `zapiski migrate --force` to write everything again.
"""

from __future__ import annotations

import sqlite3
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from . import lexical
from .config import ZapiskiConfig
from .indexer import _rebuild_tag
from .store import EMBED_DIM, META_FIELDS, Store, stable_doc_key

# The legacy (schema version 2) SQLite schema, copied from the deleted db.py. Migration never
# executes it against the source file; it documents what is read and builds test fixtures.
LEGACY_SCHEMA_SQL = """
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

_REQUIRED_TABLES = ("documents", "sections", "chunks", "chunk_embeddings", "bib_entries")

_DOC_COLUMNS = (
    "doc_id", "collection", "rel_path", "abs_path", "docid_short", "source_type", "sha256", "mtime_ns",
    "size_bytes", "title", "citekey", "authors", "year", "page_count", "line_count", "raw_text", "updated_at",
)
_CHUNK_COLUMNS = (
    "seq", "kind", "title", "heading_path", "text", "line_start", "line_end", "page_num", "char_start", "char_end",
)


class MigrationError(RuntimeError):
    """Migration refused or failed; the message says why."""


@dataclass
class MigrateReport:
    documents: int = 0
    chunks: int = 0
    vectors: int = 0
    aliases: int = 0
    removed_documents: int = 0  # store documents deleted by --force before writing
    sections: int = 0
    bib_entries: int = 0
    missing_vectors: int = 0  # chunks with no row in chunk_embeddings
    bad_dim_vectors: int = 0  # embeddings whose dimension is not EMBED_DIM
    missing_vector_chunks: list[str] = field(default_factory=list)
    bad_dim_chunks: list[str] = field(default_factory=list)
    unconfigured_collections: list[str] = field(default_factory=list)
    tag: str = ""


def _open_read_only(path: Path) -> sqlite3.Connection:
    uri = path.resolve().as_uri() + "?mode=ro"
    try:
        con = sqlite3.connect(uri, uri=True)
        con.row_factory = sqlite3.Row
        con.execute("PRAGMA query_only = ON")
        names = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    except sqlite3.Error as exc:
        raise MigrationError(f"cannot open {path} read-only: {type(exc).__name__}: {exc}") from exc
    missing = [t for t in _REQUIRED_TABLES if t not in names]
    if missing:
        con.close()
        raise MigrationError(f"{path} is not a legacy index-v2 SQLite file (missing tables: {', '.join(missing)})")
    return con


def _read_legacy(path: Path) -> tuple[list[dict], dict[int, list[dict]], dict[int, list[dict]], list[dict]]:
    """Documents, sections by doc_id, chunks (with embedding columns) by doc_id, bib entries."""
    con = _open_read_only(path)
    try:
        docs = [dict(r) for r in con.execute(f"SELECT {', '.join(_DOC_COLUMNS)} FROM documents ORDER BY doc_id")]
        sections: dict[int, list[dict]] = defaultdict(list)
        for r in con.execute("SELECT * FROM sections ORDER BY doc_id, section_id"):
            sections[r["doc_id"]].append(dict(r))
        chunks: dict[int, list[dict]] = defaultdict(list)
        cols = ", ".join(f"c.{c}" for c in _CHUNK_COLUMNS)
        for r in con.execute(
            f"SELECT c.doc_id, c.chunk_id, {cols}, e.model_id AS model_id, e.dim AS dim, e.vec AS vec"
            " FROM chunks c LEFT JOIN chunk_embeddings e ON e.chunk_id = c.chunk_id ORDER BY c.doc_id, c.seq"
        ):
            chunks[r["doc_id"]].append(dict(r))
        bib = [
            dict(r)
            for r in con.execute(
                "SELECT collection, citekey, title, authors, year, entry_type FROM bib_entries ORDER BY collection, citekey"
            )
        ]
    except sqlite3.Error as exc:
        raise MigrationError(f"cannot read {path}: {type(exc).__name__}: {exc}") from exc
    finally:
        con.close()
    return docs, sections, chunks, bib


def _section_rows(doc: dict, rows: list[dict]) -> list[dict]:
    seq_of = {r["section_id"]: i for i, r in enumerate(rows)}
    out = []
    for i, r in enumerate(rows):
        parent = r["parent_id"]
        if parent is not None and parent not in seq_of:
            raise MigrationError(
                f"{doc['collection']}/{doc['rel_path']}: section {r['section_id']} has parent {parent} outside the document"
            )
        out.append(
            {
                "section_seq": i,
                "parent_seq": seq_of[parent] if parent is not None else None,
                "level": r["level"],
                "heading": r["heading"],
                "heading_path": r["heading_path"],
                "line_start": r["line_start"],
                "line_end": r["line_end"],
                "page_start": r["page_start"],
                "page_end": r["page_end"],
            }
        )
    return out


def _chunk_rows(doc: dict, rows: list[dict], report: MigrateReport) -> list[dict]:
    out = []
    for r in rows:
        row = {c: r[c] for c in _CHUNK_COLUMNS}
        label = f"{doc['collection']}/{doc['rel_path']} seq {r['seq']}"
        if r["vec"] is None:
            report.missing_vectors += 1
            report.missing_vector_chunks.append(label)
        else:
            vec = np.frombuffer(r["vec"], dtype=np.float16)
            if r["dim"] != EMBED_DIM or vec.shape[0] != EMBED_DIM:
                report.bad_dim_vectors += 1
                report.bad_dim_chunks.append(f"{label} (dim {r['dim']}, {vec.shape[0]} values)")
            else:
                row["vector"] = vec.astype(np.float32).tolist()
                row["embed_model"] = r["model_id"]
                report.vectors += 1
        out.append(row)
    return out


def migrate_sqlite(sqlite_path: Path, store: Store, cfg: ZapiskiConfig, *, force: bool = False) -> MigrateReport:
    """Copy a legacy index-v2 SQLite file into `store` without re-embedding; see the module doc."""
    sqlite_path = Path(sqlite_path).expanduser()
    if not sqlite_path.is_file():
        raise MigrationError(f"{sqlite_path} does not exist")
    docs, sections, chunks, bib = _read_legacy(sqlite_path)

    report = MigrateReport()
    keys: dict[str, str] = {}
    for d in docs:
        key = stable_doc_key(d["collection"], d["rel_path"])
        if key in keys:
            raise MigrationError(
                f"{d['collection']}/{d['rel_path']} and {d['collection']}/{keys[key]} map to the same doc_key {key!r}"
            )
        keys[key] = d["rel_path"]

    # Build every row before writing anything.
    planned = []
    for d in docs:
        doc_row = {c: d[c] for c in _DOC_COLUMNS if c not in ("doc_id", "docid_short")}
        doc_row.update({f: None for f in META_FIELDS})  # clean metadata is resolved later (`zapiski meta`)
        planned.append(
            (doc_row, _section_rows(d, sections.get(d["doc_id"], [])), _chunk_rows(d, chunks.get(d["doc_id"], []), report), d)
        )
    bib_by_col: dict[str, list[dict]] = defaultdict(list)
    for e in bib:
        bib_by_col[e["collection"]].append(e)
    collections = sorted({d["collection"] for d in docs} | set(bib_by_col))
    report.unconfigured_collections = [c for c in collections if c not in cfg.collections]

    with store.writing():
        existing = len(store.documents(columns=["doc_key"]))
        if existing and not force:
            raise MigrationError(
                f"the store at {store.path} already has {existing} document(s); use --force to replace them"
            )
        report.tag = _rebuild_tag(store)
        pre_version = store.version()
        written = 0  # documents whose rows and alias are both in the store
        try:
            if force:
                for col in collections:
                    report.removed_documents += store.delete_collection(col)
            for doc_row, section_rows, chunk_rows, legacy in planned:
                store.replace_document(doc_row, section_rows, chunk_rows)
                report.documents += 1
                report.chunks += len(chunk_rows)
                report.sections += len(section_rows)
                store.add_alias(legacy["docid_short"], stable_doc_key(legacy["collection"], legacy["rel_path"]))
                report.aliases += 1
                written += 1
            for col in sorted(bib_by_col):
                store.replace_bib_entries(col, bib_by_col[col])
                report.bib_entries += len(bib_by_col[col])
            lexical.ensure_indexes(store)
        except Exception as exc:
            partial = report.documents - written  # rows written, alias not
            detail = f" (document {report.documents} has its rows but no alias)" if partial else ""
            raise MigrationError(
                f"migration failed after writing {written} of {len(planned)} documents{detail} "
                f"({type(exc).__name__}: {exc}). Recover with `zapiski versions --restore {pre_version}` "
                f"(the state before migration, tag {report.tag}), or write everything again with "
                "`zapiski migrate --force`."
            ) from exc
    return report
