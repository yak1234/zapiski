"""One LanceDB store for the Zapiski index: tables, writes, reads, filters and store-wide versions.

LanceDB has no joins, so every chunk row carries the document fields that search filters on
(collection, docid, rel_path, abs_path, doc_title, citekey, authors, year).

Versions. LanceDB versions each table separately. A *store version* is one row of the
`store_log` table: it records, after every Store write operation, the version of each data
table at that moment. `version()` is the latest store version, `restore(n)` restores every data
table to the version recorded in store version `n` (and logs the result as a new store
version), and `tag(name)` puts a LanceDB tag with that same name on every data table at its
current version, so `optimize()` never prunes a tagged state.

Writes. Every write operation runs inside `Store.writing()`: an exclusive `fcntl.flock` on
`<store>/.zapiski-write.lock`, held for the whole operation, so two processes never interleave
writes or allocate the same chunk id / store version. Readers take no lock.
"""

from __future__ import annotations

import fcntl
import hashlib
import os
import sys
import threading
import time
from collections import Counter, defaultdict
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path, PurePosixPath
from typing import Any, Iterator, Sequence

import lancedb
import pyarrow as pa

from .filters import SearchFilters
from .query_parser import fold_for_index

EMBED_DIM = 768
RETENTION = timedelta(days=30)
LOCK_FILE = ".zapiski-write.lock"
WAITING_MESSAGE = "waiting for another zapiski write to finish…"

DOCUMENTS_SCHEMA = pa.schema(
    [
        pa.field("doc_key", pa.string(), nullable=False),
        pa.field("docid", pa.string(), nullable=False),
        pa.field("collection", pa.string(), nullable=False),
        pa.field("rel_path", pa.string(), nullable=False),
        pa.field("abs_path", pa.string(), nullable=False),
        pa.field("source_type", pa.string(), nullable=False),
        pa.field("sha256", pa.string(), nullable=False),
        pa.field("mtime_ns", pa.int64(), nullable=False),
        pa.field("size_bytes", pa.int64(), nullable=False),
        pa.field("title", pa.string(), nullable=False),
        pa.field("citekey", pa.string(), nullable=True),
        pa.field("authors", pa.string(), nullable=True),
        pa.field("year", pa.string(), nullable=True),
        pa.field("page_count", pa.int64(), nullable=True),
        pa.field("line_count", pa.int64(), nullable=False),
        pa.field("raw_text", pa.large_string(), nullable=False),
        pa.field("updated_at", pa.float64(), nullable=False),
        # Clean paper metadata (metadata.py). Null until resolved; `label` is the Zotero-style name.
        pa.field("meta_title", pa.string(), nullable=True),
        pa.field("meta_creators", pa.list_(pa.string()), nullable=True),
        pa.field("meta_year", pa.int32(), nullable=True),
        pa.field("meta_container", pa.string(), nullable=True),
        pa.field("meta_doi", pa.string(), nullable=True),
        pa.field("meta_arxiv", pa.string(), nullable=True),
        pa.field("meta_source", pa.string(), nullable=True),
        pa.field("meta_checked_at", pa.float64(), nullable=True),
        pa.field("label", pa.string(), nullable=True),
    ]
)

# Document columns written only by `set_metadata` (and kept across `replace_document`).
META_FIELDS: tuple[str, ...] = (
    "meta_title",
    "meta_creators",
    "meta_year",
    "meta_container",
    "meta_doi",
    "meta_arxiv",
    "meta_source",
    "meta_checked_at",
    "label",
)
META_SOURCES = ("bib", "crossref", "arxiv", "openalex", "parsed", "manual")

SECTIONS_SCHEMA = pa.schema(
    [
        pa.field("doc_key", pa.string(), nullable=False),
        pa.field("section_seq", pa.int64(), nullable=False),
        pa.field("parent_seq", pa.int64(), nullable=True),
        pa.field("level", pa.int64(), nullable=False),
        pa.field("heading", pa.string(), nullable=False),
        pa.field("heading_path", pa.string(), nullable=False),
        pa.field("line_start", pa.int64(), nullable=False),
        pa.field("line_end", pa.int64(), nullable=False),
        pa.field("page_start", pa.int64(), nullable=True),
        pa.field("page_end", pa.int64(), nullable=True),
    ]
)

CHUNKS_SCHEMA = pa.schema(
    [
        pa.field("chunk_id", pa.int64(), nullable=False),
        pa.field("doc_key", pa.string(), nullable=False),
        pa.field("docid", pa.string(), nullable=False),
        pa.field("collection", pa.string(), nullable=False),
        pa.field("rel_path", pa.string(), nullable=False),
        pa.field("abs_path", pa.string(), nullable=False),
        pa.field("doc_title", pa.string(), nullable=False),
        pa.field("citekey", pa.string(), nullable=True),
        pa.field("authors", pa.string(), nullable=True),
        pa.field("year", pa.string(), nullable=True),
        pa.field("seq", pa.int64(), nullable=False),
        pa.field("kind", pa.string(), nullable=False),
        pa.field("title", pa.string(), nullable=False),
        pa.field("heading_path", pa.string(), nullable=False),
        pa.field("text", pa.string(), nullable=False),
        # Search forms of title / heading_path / text (fold_for_index: accents and Arabic marks
        # removed, lowercased), written by replace_document. The word FTS indexes are on these,
        # because LanceDB's ascii_folding does not remove Arabic shadda/harakat.
        pa.field("title_folded", pa.string(), nullable=False),
        pa.field("heading_path_folded", pa.string(), nullable=False),
        pa.field("text_folded", pa.string(), nullable=False),
        pa.field("line_start", pa.int64(), nullable=False),
        pa.field("line_end", pa.int64(), nullable=False),
        pa.field("page_num", pa.int64(), nullable=True),
        pa.field("char_start", pa.int64(), nullable=False),
        pa.field("char_end", pa.int64(), nullable=False),
        pa.field("vector", pa.list_(pa.float32(), EMBED_DIM), nullable=True),
        pa.field("embed_model", pa.string(), nullable=True),
    ]
)

BIB_ENTRIES_SCHEMA = pa.schema(
    [
        pa.field("collection", pa.string(), nullable=False),
        pa.field("citekey", pa.string(), nullable=False),
        pa.field("title", pa.string(), nullable=False),
        pa.field("authors", pa.string(), nullable=False),
        pa.field("year", pa.string(), nullable=False),
        pa.field("entry_type", pa.string(), nullable=False),
    ]
)

DOC_ALIASES_SCHEMA = pa.schema(
    [
        pa.field("old_docid", pa.string(), nullable=False),
        pa.field("doc_key", pa.string(), nullable=False),
    ]
)

# Agent chats of the editor window. Not a corpus table: it is outside DATA_TABLES, so versions, tags,
# restore and the store log leave it alone. `messages_json` holds the whole message list as JSON text.
EDITOR_CHATS_TABLE = "editor_chats"
EDITOR_CHATS_SCHEMA = pa.schema(
    [
        pa.field("chat_id", pa.string(), nullable=False),
        pa.field("folder", pa.string(), nullable=False),
        pa.field("title", pa.string(), nullable=False),
        pa.field("messages_json", pa.large_string(), nullable=False),
        pa.field("updated", pa.float64(), nullable=False),
    ]
)

TABLE_SCHEMAS: dict[str, pa.Schema] = {
    "documents": DOCUMENTS_SCHEMA,
    "sections": SECTIONS_SCHEMA,
    "chunks": CHUNKS_SCHEMA,
    "bib_entries": BIB_ENTRIES_SCHEMA,
    "doc_aliases": DOC_ALIASES_SCHEMA,
}
DATA_TABLES: tuple[str, ...] = tuple(TABLE_SCHEMAS)

LOG_TABLE = "store_log"
LOG_SCHEMA = pa.schema(
    [
        pa.field("store_version", pa.int64(), nullable=False),
        pa.field("created_at", pa.float64(), nullable=False),
        pa.field("op", pa.string(), nullable=False),
        *[pa.field(f"{name}_version", pa.int64(), nullable=False) for name in DATA_TABLES],
    ]
)

# Chunk columns whose folded search copy (`<name>_folded`) the Store computes.
FOLDED_CHUNK_FIELDS = ("title", "heading_path", "text")

# Chunk fields copied from the parent document row (LanceDB has no joins).
_DOC_FIELDS_ON_CHUNK = ("doc_key", "docid", "collection", "rel_path", "abs_path", "citekey", "authors", "year")


def title_search_text(title: str, meta_title: str | None) -> str:
    """The text the chunk `title_folded` search field is built from: the parsed title plus the
    clean metadata title when there is one, so either finds the paper."""
    if meta_title and fold_for_index(meta_title) != fold_for_index(title):
        return f"{title} {meta_title}"
    return title


def stable_doc_key(collection: str, rel_path: str) -> str:
    """`collection/rel_path` without the file extension: same key for `x.md` and `x.pdf`."""
    stem = str(PurePosixPath(rel_path).with_suffix(""))
    return f"{collection}/{stem}"


SCHEME = "zapiski://"
LEGACY_SCHEME = "qmd://"  # accepted on input only; never written


def strip_scheme(ref: str) -> str | None:
    """The part after `zapiski://` (or the legacy `qmd://`), or None when `ref` has neither scheme."""
    for scheme in (SCHEME, LEGACY_SCHEME):
        if ref.startswith(scheme):
            return ref[len(scheme) :]
    return None


def parse_uri(ref: str) -> tuple[str, str] | None:
    """`zapiski://col/rel/path` (or legacy `qmd://col/rel/path`) -> (collection, rel_path); None otherwise."""
    rest = strip_scheme(ref.strip())
    if rest is None or "/" not in rest:
        return None
    col, rel = rest.split("/", 1)
    return col, rel


def uri_for(collection: str, rel_path: str) -> str:
    """The URI Zapiski prints for a document."""
    return f"{SCHEME}{collection}/{rel_path}"


def docid_for(collection: str, rel_path: str) -> str:
    """Short docid `#xxxxxx` from the stable doc key (not the content hash)."""
    return "#" + hashlib.sha256(stable_doc_key(collection, rel_path).encode("utf-8")).hexdigest()[:6]


def sql_str(value: str) -> str:
    """Quote a value as a SQL string literal for a LanceDB `where` clause."""
    return "'" + str(value).replace("'", "''") + "'"


def _sql_in(values: Sequence[str]) -> str:
    return "(" + ", ".join(sql_str(v) for v in values) + ")"


def _arrow_rows(name: str, rows: list[dict]) -> pa.Table:
    """Build and validate a table's rows (types and non-null columns) before anything is written."""
    schema = EDITOR_CHATS_SCHEMA if name == EDITOR_CHATS_TABLE else TABLE_SCHEMAS[name]
    tbl = pa.Table.from_pylist(rows, schema=schema)
    for field in schema:
        if not field.nullable and tbl.column(field.name).null_count:
            raise ValueError(f"{name}: column {field.name!r} is required but missing or null in {tbl.column(field.name).null_count} row(s)")
    return tbl


def _check_meta(values: dict) -> None:
    """Value checks the schema cannot express: `meta_source` is one of META_SOURCES."""
    src = values.get("meta_source")
    if src is not None and src not in META_SOURCES:
        raise ValueError(f"meta_source {src!r} is not one of {list(META_SOURCES)}")


class RollbackError(RuntimeError):
    """A failed write could not be fully undone; the message names the tables left changed."""


class Store:
    """The Zapiski LanceDB database. Open with `Store.open(path)`."""

    def __init__(self, path: Path, db: Any) -> None:
        self.path = path
        self.db = db
        self._tables: dict[str, Any] = {}
        self._lock_path = path / LOCK_FILE
        self._lock_mutex = threading.RLock()
        self._lock_depth = 0
        self._lock_fd: int | None = None

    # ------------------------------------------------------------------ lifecycle

    @classmethod
    def open(cls, path: Path) -> Store:
        path = Path(path).expanduser()
        path.mkdir(parents=True, exist_ok=True)
        db = lancedb.connect(str(path), read_consistency_interval=timedelta(0))
        store = cls(path, db)
        wanted = {**TABLE_SCHEMAS, LOG_TABLE: LOG_SCHEMA}
        # Also repair a store whose tables exist but whose store_log is empty (a crash between
        # creating the tables and writing the first log row): version() needs at least one row.
        if set(wanted) - set(db.list_tables()) or store._log_table().count_rows() == 0:
            with store.writing():
                existing = set(db.list_tables())
                for name, schema in wanted.items():
                    if name not in existing:
                        db.create_table(name, schema=schema)
                if store._log_table().count_rows() == 0:
                    store._log("create")
        if EDITOR_CHATS_TABLE not in set(db.list_tables()):
            with store.writing():
                if EDITOR_CHATS_TABLE not in set(db.list_tables()):
                    db.create_table(EDITOR_CHATS_TABLE, schema=EDITOR_CHATS_SCHEMA)
        if store._missing_document_columns():
            with store.writing():
                if store._add_missing_document_columns():
                    store._log("upgrade_schema")
        return store

    def _missing_document_columns(self) -> list[pa.Field]:
        have = set(self._table("documents").schema.names)
        return [f for f in DOCUMENTS_SCHEMA if f.name not in have]

    def _add_missing_document_columns(self) -> bool:
        """Add the nullable documents columns an older store lacks (existing rows get nulls).
        Caller holds `writing()`. Returns whether any column was added."""
        missing = self._missing_document_columns()
        if not missing:
            return False
        bad = [f.name for f in missing if not f.nullable]
        if bad:
            raise RuntimeError(f"documents table lacks required columns {bad}; it cannot be upgraded in place")
        self._table("documents").add_columns(missing)
        return True

    @contextmanager
    def writing(self) -> Iterator[Store]:
        """Hold the store's exclusive inter-process write lock (re-entrant within this Store)."""
        with self._lock_mutex:
            if self._lock_depth == 0:
                fd = os.open(self._lock_path, os.O_RDWR | os.O_CREAT, 0o644)
                try:
                    try:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        # Another process holds the lock (e.g. a long `zapiski update`); say so once
                        # instead of hanging silently, then wait for it.
                        print(WAITING_MESSAGE, file=sys.stderr, flush=True)
                        fcntl.flock(fd, fcntl.LOCK_EX)
                except BaseException:
                    os.close(fd)
                    raise
                self._lock_fd = fd
            self._lock_depth += 1
            try:
                yield self
            finally:
                self._lock_depth -= 1
                if self._lock_depth == 0 and self._lock_fd is not None:
                    fcntl.flock(self._lock_fd, fcntl.LOCK_UN)
                    os.close(self._lock_fd)
                    self._lock_fd = None

    def close(self) -> None:
        if self._lock_depth:
            raise RuntimeError("Store.close() called while a write is in progress")
        self._tables.clear()
        self.db = None

    def _table(self, name: str) -> Any:
        if self.db is None:
            raise RuntimeError("Store is closed")
        tbl = self._tables.get(name)
        if tbl is None:
            tbl = self.db.open_table(name)
            self._tables[name] = tbl
        return tbl

    def _log_table(self) -> Any:
        return self._table(LOG_TABLE)

    # ------------------------------------------------------------------ helpers

    def _rows(self, name: str, where: str | None = None, columns: Sequence[str] | None = None) -> list[dict]:
        q = self._table(name).search().limit(None)
        if where:
            q = q.where(where)
        if columns is not None:
            q = q.select(list(columns))
        return q.to_arrow().to_pylist()

    def _column(self, name: str, column: str, where: str | None = None) -> list[Any]:
        q = self._table(name).search().limit(None).select([column])
        if where:
            q = q.where(where)
        return q.to_arrow().column(column).to_pylist()

    def _add(self, name: str, rows: list[dict]) -> None:
        if rows:
            self._table(name).add(_arrow_rows(name, rows))

    def _chunks_for(self, doc_key: str) -> list[dict]:
        rows = self._rows("chunks", f"doc_key = {sql_str(doc_key)}")
        return sorted(rows, key=lambda r: r["seq"])

    # ------------------------------------------------------------------ writes

    def next_chunk_ids(self, n: int) -> list[int]:
        """Next `n` chunk ids (max+1...). Only unique while the caller holds `writing()`."""
        ids = self._column("chunks", "chunk_id")
        start = (max(ids) + 1) if ids else 1
        return list(range(start, start + n))

    def replace_document(self, doc: dict, sections: list[dict], chunks: list[dict]) -> None:
        """Delete the document's rows in documents/sections/chunks, then add the new ones."""
        doc = dict(doc)
        key = stable_doc_key(doc["collection"], doc["rel_path"])
        did = docid_for(doc["collection"], doc["rel_path"])
        if doc.setdefault("doc_key", key) != key:
            raise ValueError(f"doc_key {doc['doc_key']!r} does not match {key!r}")
        if doc.setdefault("docid", did) != did:
            raise ValueError(f"docid {doc['docid']!r} does not match {did!r}")
        missing = [f for f in DOCUMENTS_SCHEMA.names if f not in doc and f not in META_FIELDS]
        if missing:
            raise ValueError(f"document row is missing fields: {missing}")

        if any("chunk_id" in c for c in chunks):
            raise ValueError("chunk_id is allocated by the Store; do not pass it in chunk rows")
        if any(f"{f}_folded" in c for c in chunks for f in FOLDED_CHUNK_FIELDS):
            raise ValueError("*_folded columns are computed by the Store; do not pass them in chunk rows")
        _check_meta(doc)
        _arrow_rows("documents", [{f: doc.get(f) for f in DOCUMENTS_SCHEMA.names}])  # validate early
        section_tbl = _arrow_rows("sections", [{**s, "doc_key": key} for s in sections])

        with self.writing():
            # Metadata columns not given are kept from the current row (a manual override or a
            # resolved name survives a re-index); the indexer re-resolves changed documents.
            if any(f not in doc for f in META_FIELDS):
                prev = self._rows("documents", f"doc_key = {sql_str(key)}", META_FIELDS)
                for f in META_FIELDS:
                    doc.setdefault(f, prev[0][f] if prev else None)
            doc_tbl = _arrow_rows("documents", [{f: doc[f] for f in DOCUMENTS_SCHEMA.names}])
            ids = self.next_chunk_ids(len(chunks))
            chunk_rows: list[dict] = []
            for new_id, c in zip(ids, chunks):
                row = {"vector": None, "embed_model": None, **c, "chunk_id": new_id}
                for f in _DOC_FIELDS_ON_CHUNK:
                    row[f] = doc[f]
                row["doc_title"] = doc["title"]
                for f in FOLDED_CHUNK_FIELDS:
                    value = row.get(f)
                    if f == "title" and isinstance(value, str):
                        value = title_search_text(value, doc["meta_title"])
                    row[f"{f}_folded"] = fold_for_index(value) if isinstance(value, str) else None
                chunk_rows.append(row)
            chunk_tbl = _arrow_rows("chunks", chunk_rows)

            # Every row is built and validated above; nothing has changed yet. The documents row
            # is deleted first and written last, so an interrupted replace leaves no document row
            # (the next update re-indexes it) instead of a new sha256 without chunks.
            where = f"doc_key = {sql_str(key)}"
            self._table("documents").delete(where)
            self._table("chunks").delete(where)
            self._table("sections").delete(where)
            if section_tbl.num_rows:
                self._table("sections").add(section_tbl)
            if chunk_tbl.num_rows:
                self._table("chunks").add(chunk_tbl)
            self._table("documents").add(doc_tbl)
            self._log("replace_document")

    def delete_document(self, doc_key: str) -> None:
        where = f"doc_key = {sql_str(doc_key)}"
        with self.writing():
            self._table("documents").delete(where)
            self._table("chunks").delete(where)
            self._table("sections").delete(where)
            self._log("delete_document")

    def delete_collection(self, collection: str) -> int:
        """Delete every row of a collection in all tables; returns the number of documents removed."""
        col = f"collection = {sql_str(collection)}"
        with self.writing():
            keys = self._column("documents", "doc_key", col)
            self._table("documents").delete(col)
            self._table("chunks").delete(col)
            if keys:
                key_in = f"doc_key IN {_sql_in(keys)}"
                self._table("sections").delete(key_in)
                self._table("doc_aliases").delete(key_in)
            self._table("bib_entries").delete(col)
            self._log("delete_collection")
        return len(keys)

    def rename_collection(self, old: str, new: str) -> int:
        """Move every row of collection `old` to `new`; returns the number of documents moved.

        `doc_key` and `docid` derive from (collection, rel_path), so each document gets its new
        key and docid; its chunk rows keep their chunk ids and vectors, and its old docid is kept
        as an alias, so `#<old docid>` still resolves.

        One write per table (a merge_insert that adds the re-keyed rows and deletes the old ones
        in the same commit) and one store_log row. If any write fails, every table already written
        is restored to its version from before the rename and the error is raised.
        """
        if old == new:
            raise ValueError("the new collection name is the same as the old one")
        old_sql, new_sql = sql_str(old), sql_str(new)
        with self.writing():
            for t in ("documents", "chunks", "bib_entries"):
                if self._table(t).count_rows(f"collection = {new_sql}"):
                    raise ValueError(f"the store already holds rows of collection {new!r}")
            docs = self._rows("documents", f"collection = {old_sql}")
            if not docs and not self._table("bib_entries").count_rows(f"collection = {old_sql}"):
                return 0
            rekey = {d["doc_key"]: (stable_doc_key(new, d["rel_path"]), docid_for(new, d["rel_path"])) for d in docs}
            old_keys = list(rekey)
            key_in = f"doc_key IN {_sql_in(old_keys)}" if old_keys else "false"

            new_docs = [{**d, "collection": new, "doc_key": rekey[d["doc_key"]][0], "docid": rekey[d["doc_key"]][1]} for d in docs]
            new_sections = [{**r, "doc_key": rekey[r["doc_key"]][0]} for r in self._rows("sections", key_in)] if old_keys else []
            aliases = [{**r, "doc_key": rekey[r["doc_key"]][0]} for r in self._rows("doc_aliases", key_in)] if old_keys else []
            aliases += [{"old_docid": d["docid"], "doc_key": k} for d in docs for k, did in [rekey[d["doc_key"]]] if d["docid"] != did]
            chunk_rows = self._rows("chunks", f"collection = {old_sql}", ["chunk_id", "doc_key"])
            chunk_src = pa.table(
                {
                    "chunk_id": pa.array([r["chunk_id"] for r in chunk_rows], pa.int64()),
                    "doc_key": pa.array([rekey[r["doc_key"]][0] for r in chunk_rows], pa.string()),
                    "docid": pa.array([rekey[r["doc_key"]][1] for r in chunk_rows], pa.string()),
                    "collection": pa.array([new] * len(chunk_rows), pa.string()),
                }
            )
            before = self._table_versions()
            try:
                if docs:
                    (
                        self._table("documents").merge_insert("doc_key").when_not_matched_insert_all()
                        .when_not_matched_by_source_delete(f"collection = {old_sql}")
                        .execute(_arrow_rows("documents", new_docs))
                    )
                if chunk_src.num_rows:
                    self._table("chunks").merge_insert("chunk_id").when_matched_update_all().execute(chunk_src)
                if new_sections:
                    (
                        self._table("sections").merge_insert(["doc_key", "section_seq"]).when_not_matched_insert_all()
                        .when_not_matched_by_source_delete(key_in)
                        .execute(_arrow_rows("sections", new_sections))
                    )
                if aliases:
                    (
                        self._table("doc_aliases").merge_insert(["old_docid", "doc_key"]).when_not_matched_insert_all()
                        .when_not_matched_by_source_delete(key_in)
                        .execute(_arrow_rows("doc_aliases", aliases))
                    )
                if self._table("bib_entries").count_rows(f"collection = {old_sql}"):
                    self._table("bib_entries").update(where=f"collection = {old_sql}", values={"collection": new})
            except BaseException as exc:
                failed: list[str] = []
                for t, v in before.items():
                    try:
                        if int(self._table(t).version) != v:
                            self._table(t).restore(v)
                    except Exception as restore_exc:
                        failed.append(f"{t} (to version {v}: {type(restore_exc).__name__}: {restore_exc})")
                if failed:
                    raise RollbackError(
                        f"rename of collection {old!r} failed ({type(exc).__name__}: {exc}) and these tables "
                        f"could not be restored: {'; '.join(failed)}. The other tables were restored."
                    ) from exc
                self._log("rename_collection_rolled_back")
                raise
            self._log("rename_collection")
        return len(docs)

    def add_alias(self, old_docid: str, doc_key: str) -> None:
        with self.writing():
            self._add("doc_aliases", [{"old_docid": old_docid, "doc_key": doc_key}])
            self._log("add_alias")

    def add_bib_entries(self, entries: list[dict]) -> None:
        tbl = _arrow_rows("bib_entries", entries)
        with self.writing():
            if tbl.num_rows:
                self._table("bib_entries").add(tbl)
            self._log("add_bib_entries")

    def replace_bib_entries(self, collection: str, entries: list[dict]) -> None:
        """Replace a collection's BibTeX entries (every entry must belong to `collection`).

        Writes nothing (no new version) when the stored entries are already the same.
        """
        if any(e.get("collection") != collection for e in entries):
            raise ValueError(f"bib entries must all have collection {collection!r}")
        tbl = _arrow_rows("bib_entries", entries)
        with self.writing():
            names = BIB_ENTRIES_SCHEMA.names

            def _key(r: dict) -> tuple:
                return tuple(r[n] for n in names)

            current = sorted(map(_key, self._rows("bib_entries", f"collection = {sql_str(collection)}", names)))
            if current == sorted(map(_key, tbl.to_pylist())):
                return
            self._table("bib_entries").delete(f"collection = {sql_str(collection)}")
            if tbl.num_rows:
                self._table("bib_entries").add(tbl)
            self._log("replace_bib_entries")

    def update_document_fields(self, doc_key: str, values: dict[str, Any]) -> None:
        """Change fields of one document row; the fields chunks carry (abs_path, citekey, authors,
        year, and title as `doc_title`) are also changed on its chunk rows."""
        allowed = set(DOCUMENTS_SCHEMA.names) - {"doc_key", "docid", "collection", "rel_path"} - set(META_FIELDS)
        bad = sorted(set(values) - allowed)
        if bad:
            raise ValueError(f"update_document_fields cannot change {bad} (metadata goes through set_metadata)")
        if not values:
            return
        # Type-check the new values against the schema before writing.
        for name, value in values.items():
            field = DOCUMENTS_SCHEMA.field(name)
            if value is None and not field.nullable:
                raise ValueError(f"documents: column {name!r} is required")
            pa.array([value], type=field.type)
        where = f"doc_key = {sql_str(doc_key)}"
        chunk_values = {k: v for k, v in values.items() if k in _DOC_FIELDS_ON_CHUNK}
        if "title" in values:
            chunk_values["doc_title"] = values["title"]  # chunks carry the document title as doc_title
        with self.writing():
            if self._table("documents").count_rows(where) != 1:
                raise ValueError(f"no document {doc_key!r}")
            if chunk_values:
                self._table("chunks").update(where=where, values=chunk_values)
            self._table("documents").update(where=where, values=values)
            self._log("update_document")

    def set_metadata(self, doc_key: str, meta: dict[str, Any]) -> None:
        """Write a document's clean metadata columns (any of META_FIELDS) and rebuild its chunks'
        `title_folded` from the parsed title plus `meta_title`, so BM25 finds the clean title."""
        meta = dict(meta)
        bad = sorted(set(meta) - set(META_FIELDS))
        if bad:
            raise ValueError(f"set_metadata cannot change {bad}")
        if not meta:
            return
        _check_meta(meta)
        for name, value in meta.items():
            pa.array([value], type=DOCUMENTS_SCHEMA.field(name).type)  # type check before writing
        where = f"doc_key = {sql_str(doc_key)}"
        with self.writing():
            self._add_missing_document_columns()  # a table restored to a pre-metadata version
            rows = self._rows("documents", where, ["meta_title"])
            if len(rows) != 1:
                raise ValueError(f"no document {doc_key!r}")
            meta_title = meta["meta_title"] if "meta_title" in meta else rows[0]["meta_title"]
            for t in sorted(set(self._column("chunks", "title", where))):
                self._table("chunks").update(
                    where=f"{where} AND title = {sql_str(t)}",
                    values={"title_folded": fold_for_index(title_search_text(t, meta_title))},
                )
            src = pa.table(
                {
                    "doc_key": pa.array([doc_key], pa.string()),
                    **{name: pa.array([value], DOCUMENTS_SCHEMA.field(name).type) for name, value in meta.items()},
                }
            )
            self._table("documents").merge_insert("doc_key").when_matched_update_all().execute(src)
            self._log("set_metadata")

    # -- editor chats (table `editor_chats`, outside the corpus tables and the store log)

    def put_chat(self, chat_id: str, folder: str, title: str, messages_json: str, updated: float) -> None:
        """Insert or replace one chat, keyed by chat_id."""
        tbl = _arrow_rows(
            EDITOR_CHATS_TABLE,
            [{"chat_id": chat_id, "folder": folder, "title": title, "messages_json": messages_json, "updated": updated}],
        )
        with self.writing():
            self._table(EDITOR_CHATS_TABLE).merge_insert("chat_id").when_matched_update_all().when_not_matched_insert_all().execute(tbl)

    def get_chat(self, chat_id: str) -> dict | None:
        rows = self._rows(EDITOR_CHATS_TABLE, f"chat_id = {sql_str(chat_id)}")
        return rows[0] if rows else None

    def list_chats(self, folder: str) -> list[dict]:
        """`chat_id`, `title`, `updated` of the chats of one folder, newest first (messages are not read)."""
        rows = self._rows(EDITOR_CHATS_TABLE, f"folder = {sql_str(folder)}", ["chat_id", "title", "updated"])
        return sorted(rows, key=lambda r: r["updated"], reverse=True)

    def delete_chat(self, chat_id: str) -> bool:
        with self.writing():
            if not self._rows(EDITOR_CHATS_TABLE, f"chat_id = {sql_str(chat_id)}", ["chat_id"]):
                return False
            self._table(EDITOR_CHATS_TABLE).delete(f"chat_id = {sql_str(chat_id)}")
            return True

    def bib_entries(self, collection: str | None = None) -> list[dict]:
        where = f"collection = {sql_str(collection)}" if collection is not None else None
        return self._rows("bib_entries", where)

    def set_vectors(
        self,
        chunk_ids: Sequence[int],
        vectors: Sequence[Sequence[float]],
        embed_model: str,
        *,
        expected: Sequence[tuple[str, str, str]] | None = None,
    ) -> int:
        """Write `vector` and `embed_model` on existing chunk rows (merge_insert on chunk_id).

        `expected` gives each chunk's (title, heading_path, text) at the time it was embedded; a
        chunk whose content has changed since (or that no longer exists) is not written. Returns the
        number of chunk rows written.
        """
        ids = [int(i) for i in chunk_ids]
        if len(ids) != len(vectors) or (expected is not None and len(expected) != len(ids)):
            raise ValueError("set_vectors: chunk_ids, vectors and expected must have the same length")
        if len(set(ids)) != len(ids):
            raise ValueError("set_vectors: duplicate chunk ids")
        for cid, vec in zip(ids, vectors):
            if len(vec) != EMBED_DIM:
                raise ValueError(f"chunk {cid}: vector has {len(vec)} dimensions, the store holds {EMBED_DIM}")
        if not ids:
            return 0
        with self.writing():
            current = self.chunks_by_ids(ids)
            keep = []
            for i, cid in enumerate(ids):
                row = current.get(cid)
                if row is None:
                    continue
                if expected is not None and (row["title"], row["heading_path"], row["text"]) != tuple(expected[i]):
                    continue
                keep.append(i)
            if not keep:
                return 0
            src = pa.table(
                {
                    "chunk_id": pa.array([ids[i] for i in keep], pa.int64()),
                    "vector": pa.array([list(vectors[i]) for i in keep], CHUNKS_SCHEMA.field("vector").type),
                    "embed_model": pa.array([embed_model] * len(keep), pa.string()),
                }
            )
            self._table("chunks").merge_insert("chunk_id").when_matched_update_all().execute(src)
            self._log("set_vectors")
        return len(keep)

    # ------------------------------------------------------------------ reads

    def documents(self, collection: str | None = None, columns: Sequence[str] | None = None) -> list[dict]:
        where = f"collection = {sql_str(collection)}" if collection is not None else None
        if columns is not None:
            columns = list(dict.fromkeys([*columns, "collection", "rel_path"]))
        return sorted(self._rows("documents", where, columns), key=lambda r: (r["collection"], r["rel_path"]))

    def document_chunks(self, doc_key: str) -> list[dict]:
        """A document's chunk rows (with vectors), in `seq` order."""
        return self._chunks_for(doc_key)

    def chunk_count(self) -> int:
        return self._table("chunks").count_rows()

    def chunk_counts(self, collection: str | None = None) -> dict[str, int]:
        """Number of chunk rows per `doc_key` (optionally of one collection)."""
        where = f"collection = {sql_str(collection)}" if collection is not None else None
        return dict(Counter(self._column("chunks", "doc_key", where)))

    def vector_dim(self) -> int:
        """Dimension of the `vector` column in the stored `chunks` table."""
        return int(self._table("chunks").schema.field("vector").type.list_size)

    def size_bytes(self) -> int:
        """Total size of the files under the store directory."""
        total = 0
        for p in self.path.rglob("*"):
            try:
                if p.is_file():
                    total += p.stat().st_size
            except FileNotFoundError:  # removed by a concurrent compaction between listing and stat
                continue
        return total

    def chunks_to_embed(self, embed_model: str, collections: list[str] | None = None, force: bool = False) -> list[dict]:
        """`chunk_id, title, heading_path, text` of chunks with no vector for `embed_model`
        (every chunk when `force`), in chunk_id order."""
        clauses = []
        if collections:
            clauses.append(f"collection IN {_sql_in(collections)}")
        if not force:
            m = sql_str(embed_model)
            clauses.append(f"(vector IS NULL OR embed_model IS NULL OR embed_model != {m})")
        where = " AND ".join(clauses) or None
        rows = self._rows("chunks", where, ["chunk_id", "title", "heading_path", "text"])
        return sorted(rows, key=lambda r: r["chunk_id"])

    def index_names(self) -> list[str]:
        """Names of the indexes on the `chunks` table."""
        return sorted(i.name for i in self._table("chunks").list_indices())

    def documents_by_keys(self, doc_keys: Sequence[str], columns: Sequence[str] | None = None) -> dict[str, dict]:
        """Document rows by `doc_key`, in one read."""
        keys = list(dict.fromkeys(doc_keys))
        if not keys:
            return {}
        if columns is not None:
            columns = list(dict.fromkeys([*columns, "doc_key"]))
        rows = self._rows("documents", f"doc_key IN {_sql_in(keys)}", columns)
        return {r["doc_key"]: r for r in rows}

    def document_by_key(self, doc_key: str) -> dict | None:
        rows = self._rows("documents", f"doc_key = {sql_str(doc_key)}")
        return rows[0] if rows else None

    def chunks_by_ids(self, ids: Sequence[int]) -> dict[int, dict]:
        ids = [int(i) for i in ids]
        if not ids:
            return {}
        rows = self._rows("chunks", f"chunk_id IN ({', '.join(str(i) for i in ids)})")
        return {r["chunk_id"]: r for r in rows}

    def _first_doc(self, where: str) -> dict | None:
        rows = self._rows("documents", where)
        if not rows:
            return None
        return min(rows, key=lambda r: (r["collection"], r["rel_path"]))

    def _alias_keys(self, docid: str) -> list[str]:
        return self._column("doc_aliases", "doc_key", f"old_docid = {sql_str(docid)}")

    def find_document(self, ref: str, collections: list[str] | None = None) -> dict | None:
        """Resolve `#docid` (or an alias), `zapiski://col/path` (or legacy `qmd://col/path`), citekey, `col/path`, path, or substring.

        Same precedence as the SQLite `get_document_passage`.
        """
        ref = ref.strip()
        col_sql = f" AND collection IN {_sql_in(collections)}" if collections else ""

        if ref.startswith("#"):
            row = self._first_doc(f"docid = {sql_str(ref)}{col_sql}")
            if row is None:
                keys = self._alias_keys(ref)
                if keys:
                    row = self._first_doc(f"doc_key IN {_sql_in(keys)}{col_sql}")
            return row

        if strip_scheme(ref) is not None:
            parsed = parse_uri(ref)
            if parsed is None:
                return None
            col_name, rel_path = parsed
            return self._first_doc(f"collection = {sql_str(col_name)} AND rel_path = {sql_str(rel_path)}")

        # 1. exact citekey (case-insensitive)
        row = self._first_doc(f"lower(coalesce(citekey, '')) = lower({sql_str(ref)}){col_sql}")
        # 2. collection/rel_path
        if row is None and "/" in ref:
            col_name, rel_path = ref.split("/", 1)
            row = self._first_doc(f"collection = {sql_str(col_name)} AND rel_path = {sql_str(rel_path)}")
        # 3. exact rel_path
        if row is None:
            row = self._first_doc(f"rel_path = {sql_str(ref)}{col_sql}")
        # 4. literal substring of rel_path or title (no LIKE wildcards)
        if row is None:
            needle = ref.lower()
            where = f"collection IN {_sql_in(collections)}" if collections else None
            cands = sorted(
                self._rows("documents", where, ["doc_key", "collection", "rel_path", "title"]),
                key=lambda r: (r["collection"], r["rel_path"]),
            )
            for cand in cands:
                if needle in cand["rel_path"].lower() or needle in cand["title"].lower():
                    row = self.document_by_key(cand["doc_key"])
                    break
        return row

    # ------------------------------------------------------------------ filters

    def filter_sql(self, filters: SearchFilters) -> str:
        """LanceDB `where` string over chunk columns, equivalent to the SQLite `_build_where_clause`."""
        clauses: list[str] = []
        if filters.collections:
            clauses.append(f"collection IN {_sql_in(filters.collections)}")

        if filters.doc_filter:
            df = filters.doc_filter.strip()
            if df.startswith("#"):
                alias_keys = self._alias_keys(df)
                if alias_keys:
                    clauses.append(f"(docid = {sql_str(df)} OR doc_key IN {_sql_in(alias_keys)})")
                else:
                    clauses.append(f"docid = {sql_str(df)}")
            elif strip_scheme(df) is not None:
                rest = strip_scheme(df)
                if "/" in rest:
                    col_part, path_part = rest.split("/", 1)
                    clauses.append(f"(collection = {sql_str(col_part)} AND rel_path = {sql_str(path_part)})")
                else:
                    clauses.append(f"collection = {sql_str(rest)}")
            else:
                like = sql_str(f"%{df}%")
                clauses.append(
                    f"(lower(coalesce(citekey, '')) = lower({sql_str(df)})"
                    f" OR lower(rel_path) LIKE lower({like})"
                    f" OR lower(doc_title) LIKE lower({like}))"
                )

        if filters.include_kinds:
            clauses.append(f"kind IN {_sql_in(sorted(filters.include_kinds))}")
        if filters.exclude_kinds:
            clauses.append(f"kind NOT IN {_sql_in(sorted(filters.exclude_kinds))}")

        return " AND ".join(clauses)

    # ------------------------------------------------------------------ stats / integrity

    def stats(self, collections: list[str] | None = None) -> dict[str, object]:
        """Counts with the same keys and meaning as the SQLite `db.stats`."""
        col_where = f"collection IN {_sql_in(collections)}" if collections else None

        def _and(extra: str) -> str:
            return f"({col_where}) AND {extra}" if col_where else extra

        docs_tbl = self._table("documents")
        chunks_tbl = self._table("chunks")
        doc_count = docs_tbl.count_rows(col_where) if col_where else docs_tbl.count_rows()
        chunk_count = chunks_tbl.count_rows(col_where) if col_where else chunks_tbl.count_rows()
        emb_count = chunks_tbl.count_rows(_and("vector IS NOT NULL"))
        linked = docs_tbl.count_rows(_and("citekey IS NOT NULL"))
        by_kind = dict(Counter(self._column("chunks", "kind", col_where)))

        # Per-collection rows always cover every collection (as in SQLite).
        doc_rows = self._rows("documents", None, ["doc_key", "collection", "citekey"])
        chunk_rows = self._rows("chunks", None, ["doc_key", "collection"])
        chunks_per_doc = Counter(r["doc_key"] for r in chunk_rows)
        per_col: dict[str, dict[str, Any]] = defaultdict(
            lambda: {"docs": 0, "chunks": 0, "embedded": 0, "docs_with_citekey_chunks": 0}
        )
        doc_keys = set()
        for d in doc_rows:
            entry = per_col[d["collection"]]
            entry["docs"] += 1
            doc_keys.add(d["doc_key"])
            if d["citekey"] is not None:
                # SQLite summed one per joined row: one per chunk, or one for a doc without chunks.
                entry["docs_with_citekey_chunks"] += max(1, chunks_per_doc[d["doc_key"]])
        for r in chunk_rows:
            if r["doc_key"] in doc_keys:
                per_col[r["collection"]]["chunks"] += 1
        for name in per_col:
            per_col[name]["embedded"] = chunks_tbl.count_rows(
                f"collection = {sql_str(name)} AND vector IS NOT NULL"
            )

        return {
            "documents": doc_count,
            "chunks": chunk_count,
            "embedded_chunks": emb_count,
            "unembedded_chunks": chunk_count - emb_count,
            "linked_citekeys": linked,
            "by_kind": by_kind,
            "collections": [{"collection": name, **per_col[name]} for name in sorted(per_col)],
        }

    def integrity(self) -> dict[str, object]:
        doc_keys = set(self._column("documents", "doc_key"))
        chunk_keys = self._column("chunks", "doc_key")
        orphan_chunks = sum(1 for k in chunk_keys if k not in doc_keys)
        orphan_sections = sum(1 for k in self._column("sections", "doc_key") if k not in doc_keys)
        empty_docs = sorted(doc_keys - set(chunk_keys))
        return {
            "ok": orphan_chunks == 0 and orphan_sections == 0,
            "orphan_chunks": orphan_chunks,
            "orphan_embeddings": 0,  # vectors live in chunk rows
            "orphan_sections": orphan_sections,
            # Reported, not counted against `ok`: an empty source file legitimately has no chunks.
            "docs_without_chunks": len(empty_docs),
            "docs_without_chunks_keys": empty_docs,
        }

    # ------------------------------------------------------------------ versions

    def _table_versions(self) -> dict[str, int]:
        return {name: int(self._table(name).version) for name in DATA_TABLES}

    def _log(self, op: str) -> int:
        if self._lock_depth == 0:
            raise RuntimeError("store_log writes must run inside Store.writing()")
        log = self._log_table()
        versions = self._column(LOG_TABLE, "store_version")
        store_version = (max(versions) + 1) if versions else 1
        row: dict[str, Any] = {"store_version": store_version, "created_at": time.time(), "op": op}
        for name, v in self._table_versions().items():
            row[f"{name}_version"] = v
        log.add(pa.Table.from_pylist([row], schema=LOG_SCHEMA))
        return store_version

    def _log_rows(self) -> list[dict]:
        return sorted(self._rows(LOG_TABLE), key=lambda r: r["store_version"])

    def version(self) -> int:
        versions = self._column(LOG_TABLE, "store_version")
        if not versions:
            raise RuntimeError("store_log is empty")
        return max(versions)

    def tag(self, name: str) -> None:
        """Tag every data table with `name` at its current version (tagged versions are never pruned)."""
        with self.writing():
            current = self._table_versions()
            logged = self._log_rows()[-1]
            if any(logged[f"{t}_version"] != v for t, v in current.items()):
                # A write outside the Store API; record it so the tag maps to a store version.
                self._log("sync")
            for t, v in current.items():
                self._table(t).tags.create(name, v)

    def _tags_by_table(self) -> dict[str, dict[str, int]]:
        return {t: {n: int(info["version"]) for n, info in self._table(t).tags.list().items()} for t in DATA_TABLES}

    def list_versions(self) -> list[dict]:
        """Store versions, oldest first: `{version, timestamp, op, tags, tables}`."""
        tags = self._tags_by_table()
        all_names = set().union(*(set(v) for v in tags.values()))
        out = []
        for r in self._log_rows():
            tables = {t: r[f"{t}_version"] for t in DATA_TABLES}
            row_tags = sorted(n for n in all_names if all(tags[t].get(n) == tables[t] for t in DATA_TABLES))
            out.append(
                {
                    "version": r["store_version"],
                    "timestamp": r["created_at"],
                    "op": r["op"],
                    "tags": row_tags,
                    "tables": tables,
                }
            )
        return out

    def restore(self, version: int) -> None:
        """Restore every data table to its version recorded at store version `version`."""
        with self.writing():
            rows = [r for r in self._log_rows() if r["store_version"] == version]
            if not rows:
                raise ValueError(f"no store version {version}")
            target = rows[0]
            # Check every table still has its version before restoring any of them.
            for t in DATA_TABLES:
                wanted = int(target[f"{t}_version"])
                kept = {int(v["version"]) for v in self._table(t).list_versions()}
                if wanted not in kept:
                    raise ValueError(
                        f"store version {version} can no longer be restored: table {t!r} version {wanted} "
                        "was removed by cleanup (only tagged versions are kept past 30 days)"
                    )
            for t in DATA_TABLES:
                self._table(t).restore(int(target[f"{t}_version"]))
            self._add_missing_document_columns()  # a version from before the metadata columns
            self._log(f"restore:{version}")

    def optimize(self) -> None:
        """Compact all tables and prune untagged versions older than 30 days."""
        with self.writing():
            for t in (*DATA_TABLES, LOG_TABLE, EDITOR_CHATS_TABLE):
                self._table(t).optimize(cleanup_older_than=RETENTION)
            self._log("optimize")
