"""Incremental content-hashed document sync, BibTeX citekey linking, and batch embedding."""

from __future__ import annotations

import hashlib
import re
import sqlite3
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

import numpy as np

from .config import CollectionConfig, QmdConfig
from .daemon import DaemonError, LlamaDaemonManager
from .db import delete_document
from .parser import (
    BibEntry,
    match_bib_entry,
    parse_bib_file,
    parse_markdown_text,
    parse_pdf_file,
)


@dataclass
class SyncReport:
    collection: str
    scanned: int = 0
    added: int = 0
    updated: int = 0
    unchanged: int = 0
    removed: int = 0
    bib_linked: int = 0
    errors: list[str] = None  # type: ignore[assignment]

    def __post_init__(self) -> None:
        if self.errors is None:
            self.errors = []


def _discover_files(col: CollectionConfig) -> list[tuple[str, Path, str]]:
    """Return sorted list of (rel_path, abs_path, source_type) for a collection.

    Prefers Markdown when both `foo.md` and `foo.pdf` exist, and automatically ingests
    standalone PDFs that do not have a `.md` sibling.
    """
    root = col.path
    if not root.is_dir():
        return []

    ignored_dirs = {".git", ".qmd", ".lit", "node_modules", "__pycache__", ".venv", ".obsidian"}
    md_files: dict[str, Path] = {}
    md_stems: set[str] = set()

    # Match glob pattern (default **/*.md)
    for p in sorted(root.glob(col.pattern)):
        if not p.is_file():
            continue
        rel = p.relative_to(root)
        if any(part in ignored_dirs or part.startswith(".") for part in rel.parts):
            continue
        rel_str = rel.as_posix()
        md_files[rel_str] = p
        md_stems.add(rel.with_suffix("").as_posix().lower())

    out: list[tuple[str, Path, str]] = [(rel, p, "md") for rel, p in md_files.items()]

    if col.include_pdf:
        for p in sorted(root.rglob("*.pdf")):
            if not p.is_file():
                continue
            rel = p.relative_to(root)
            if any(part in ignored_dirs or part.startswith(".") for part in rel.parts):
                continue
            stem_key = rel.with_suffix("").as_posix().lower()
            if stem_key in md_stems:
                continue
            out.append((rel.as_posix(), p, "pdf"))

    out.sort(key=lambda item: item[0])
    return out


def _sync_bib_entries(con: sqlite3.Connection, col: CollectionConfig) -> list[BibEntry]:
    entries = parse_bib_file(col.bib_path) if col.bib_path else []
    with con:
        con.execute("DELETE FROM bib_entries WHERE collection = ?", (col.name,))
        for e in entries:
            con.execute(
                """
                INSERT INTO bib_entries(collection, citekey, title, authors, year, entry_type)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (col.name, e.citekey, e.title, e.authors, e.year, e.entry_type),
            )
    return entries


def sync_collection(
    con: sqlite3.Connection,
    col: CollectionConfig,
    *,
    force: bool = False,
    quiet: bool = False,
) -> SyncReport:
    """Incrementally sync one collection into the chunk-first SQLite database."""
    report = SyncReport(collection=col.name)
    bib_entries = _sync_bib_entries(con, col)

    discovered = _discover_files(col)
    report.scanned = len(discovered)
    seen_paths: set[str] = set()

    existing_rows = {
        r["rel_path"]: r
        for r in con.execute(
            "SELECT doc_id, rel_path, sha256, mtime_ns, size_bytes, title, authors, year, citekey "
            "FROM documents WHERE collection = ?",
            (col.name,),
        ).fetchall()
    }

    for rel_path, abs_path, source_type in discovered:
        seen_paths.add(rel_path)
        try:
            st = abs_path.stat()
            mtime_ns = st.st_mtime_ns
            size_bytes = st.st_size
            prev = existing_rows.get(rel_path)

            if prev is not None and not force and prev["mtime_ns"] == mtime_ns and prev["size_bytes"] == size_bytes:
                # Re-check bib citekey link even when file itself is unchanged
                matched = match_bib_entry(prev["title"], rel_path, prev["authors"], bib_entries)
                new_ck = matched.citekey if matched else prev["citekey"]
                new_auth = prev["authors"] or (matched.authors if matched else None)
                new_year = prev["year"] or (matched.year if matched else None)
                if new_ck != prev["citekey"] or new_auth != prev["authors"] or new_year != prev["year"]:
                    with con:
                        con.execute(
                            "UPDATE documents SET citekey = ?, authors = ?, year = ? WHERE doc_id = ?",
                            (new_ck, new_auth, new_year, prev["doc_id"]),
                        )
                if new_ck:
                    report.bib_linked += 1
                report.unchanged += 1
                continue

            file_bytes = abs_path.read_bytes()
            sha256 = hashlib.sha256(file_bytes).hexdigest()

            if prev is not None and not force and prev["sha256"] == sha256:
                with con:
                    con.execute(
                        "UPDATE documents SET mtime_ns = ?, size_bytes = ? WHERE doc_id = ?",
                        (mtime_ns, size_bytes, prev["doc_id"]),
                    )
                if prev["citekey"]:
                    report.bib_linked += 1
                report.unchanged += 1
                continue

            if source_type == "pdf":
                parsed = parse_pdf_file(abs_path)
            else:
                raw_text = file_bytes.decode("utf-8", errors="replace")
                parsed = parse_markdown_text(raw_text, fallback_title=abs_path.stem, source_type="md")

            matched = match_bib_entry(parsed.title, rel_path, parsed.authors, bib_entries)
            citekey = parsed.citekey or (matched.citekey if matched else None)
            authors = parsed.authors or (matched.authors if matched and matched.authors else None)
            year = parsed.year or (matched.year if matched and matched.year else None)
            if citekey:
                report.bib_linked += 1

            docid_short = "#" + sha256[:6]
            now = time.time()

            with con:
                # Preserve embeddings for chunks whose text+heading didn't change across an edit
                preserved_embs: dict[str, tuple[str, int, bytes]] = {}
                if prev is not None:
                    old_embs = con.execute(
                        """
                        SELECT c.title, c.heading_path, c.text, e.model_id, e.dim, e.vec
                        FROM chunks c
                        JOIN chunk_embeddings e ON e.chunk_id = c.chunk_id
                        WHERE c.doc_id = ?
                        """,
                        (prev["doc_id"],),
                    ).fetchall()
                    for oe in old_embs:
                        ckey = hashlib.sha256(
                            f"{oe['title']}\0{oe['heading_path']}\0{oe['text']}".encode("utf-8")
                        ).hexdigest()
                        preserved_embs[ckey] = (oe["model_id"], int(oe["dim"]), oe["vec"])
                    delete_document(con, prev["doc_id"])

                cur = con.execute(
                    """
                    INSERT INTO documents(
                        collection, rel_path, abs_path, docid_short, source_type,
                        sha256, mtime_ns, size_bytes, title, citekey, authors, year,
                        page_count, line_count, raw_text, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        col.name,
                        rel_path,
                        str(abs_path),
                        docid_short,
                        parsed.source_type,
                        sha256,
                        mtime_ns,
                        size_bytes,
                        parsed.title,
                        citekey,
                        authors,
                        year,
                        parsed.page_count,
                        parsed.line_count,
                        parsed.raw_text,
                        now,
                    ),
                )
                doc_id = cur.lastrowid
                assert doc_id is not None

                # Insert sections (preserving parent_id links)
                sec_idx_to_db_id: dict[int, int] = {}
                for sec in parsed.sections:
                    parent_db_id = sec_idx_to_db_id.get(sec.parent_idx) if sec.parent_idx is not None else None
                    scur = con.execute(
                        """
                        INSERT INTO sections(
                            doc_id, parent_id, level, heading, heading_path,
                            line_start, line_end, page_start, page_end
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            doc_id,
                            parent_db_id,
                            sec.level,
                            sec.heading,
                            sec.heading_path,
                            sec.line_start,
                            sec.line_end,
                            sec.page_start,
                            sec.page_end,
                        ),
                    )
                    assert scur.lastrowid is not None
                    sec_idx_to_db_id[sec.idx] = scur.lastrowid

                # Insert chunks (triggers automatically populate chunks_fts and chunks_trigram)
                for ch in parsed.chunks:
                    sec_db_id = sec_idx_to_db_id.get(ch.section_idx) if ch.section_idx is not None else None
                    ccur = con.execute(
                        """
                        INSERT INTO chunks(
                            doc_id, section_id, seq, kind, title, heading_path, text,
                            line_start, line_end, page_num, char_start, char_end
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            doc_id,
                            sec_db_id,
                            ch.seq,
                            ch.kind,
                            ch.title,
                            ch.heading_path,
                            ch.text,
                            ch.line_start,
                            ch.line_end,
                            ch.page_num,
                            ch.char_start,
                            ch.char_end,
                        ),
                    )
                    if preserved_embs and ccur.lastrowid is not None:
                        ckey = hashlib.sha256(
                            f"{ch.title}\0{ch.heading_path}\0{ch.text}".encode("utf-8")
                        ).hexdigest()
                        reused = preserved_embs.get(ckey)
                        if reused is not None:
                            con.execute(
                                "INSERT INTO chunk_embeddings(chunk_id, model_id, dim, vec) VALUES (?, ?, ?, ?)",
                                (ccur.lastrowid, reused[0], reused[1], reused[2]),
                            )

            if prev is None:
                report.added += 1
            else:
                report.updated += 1

        except Exception as exc:
            report.errors.append(f"{rel_path}: {exc}")
            if not quiet:
                print(f"[qmd] warning: failed to index {rel_path}: {exc}", file=sys.stderr)

    # Remove deleted files cleanly (cascades chunks, sections, embeddings, FTS)
    for rel_path, prev in existing_rows.items():
        if rel_path not in seen_paths:
            with con:
                delete_document(con, prev["doc_id"])
            report.removed += 1

    return report


def sync_all(
    con: sqlite3.Connection,
    cfg: QmdConfig,
    *,
    collections: list[str] | None = None,
    force: bool = False,
    quiet: bool = False,
) -> list[SyncReport]:
    targets = collections or list(cfg.collections.keys())
    reports: list[SyncReport] = []
    for name in targets:
        col = cfg.collections.get(name)
        if col is None:
            continue
        reports.append(sync_collection(con, col, force=force, quiet=quiet))
    return reports


@dataclass
class EmbedReport:
    embedded: int
    skipped: int
    model: str
    elapsed_sec: float


def embed_missing(
    con: sqlite3.Connection,
    cfg: QmdConfig,
    *,
    collections: list[str] | None = None,
    force: bool = False,
    quiet: bool = False,
    batch_size: int = 48,
    progress: Callable[[int, int], None] | None = None,
) -> EmbedReport:
    """Embed all chunks missing vectors for the active embedding model via warm Metal daemon."""
    t0 = time.time()
    model_id = cfg.embed_model

    where_parts = []
    params: list[object] = []
    if collections:
        placeholders = ",".join("?" for _ in collections)
        where_parts.append(f"d.collection IN ({placeholders})")
        params.extend(collections)

    if not force:
        where_parts.append("(e.chunk_id IS NULL OR e.model_id != ?)")
        params.append(model_id)

    where_sql = ("WHERE " + " AND ".join(where_parts)) if where_parts else ""
    rows = con.execute(
        f"""
        SELECT c.chunk_id, c.title, c.heading_path, c.text
        FROM chunks c
        JOIN documents d ON d.doc_id = c.doc_id
        LEFT JOIN chunk_embeddings e ON e.chunk_id = c.chunk_id
        {where_sql}
        ORDER BY c.chunk_id
        """,
        params,
    ).fetchall()

    total_chunks = con.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
    if not rows:
        return EmbedReport(embedded=0, skipped=total_chunks, model=model_id, elapsed_sec=time.time() - t0)

    daemon = LlamaDaemonManager(cfg)
    total = len(rows)
    embedded = 0
    show_progress = (not quiet) and sys.stderr.isatty()

    for start in range(0, total, batch_size):
        batch = rows[start : start + batch_size]
        formatted = []
        for r in batch:
            hdr = r["title"]
            if r["heading_path"]:
                hdr = f"{hdr} — {r['heading_path']}"
            formatted.append(daemon.format_document(r["text"], hdr))

        try:
            vecs = daemon.embed_texts(formatted, batch_size=24)
        except DaemonError as exc:
            m = re.search(r"input (\d+)", str(exc))
            if m and int(m.group(1)) < len(batch):
                cid = int(batch[int(m.group(1))]["chunk_id"])
                raise DaemonError(f"chunk {cid}: {exc}. Nothing was shortened; this chunk is not embedded.") from exc
            raise
        dim = int(vecs.shape[1])
        vecs_f16 = vecs.astype(np.float16)

        with con:
            con.executemany(
                """
                INSERT OR REPLACE INTO chunk_embeddings(chunk_id, model_id, dim, vec)
                VALUES (?, ?, ?, ?)
                """,
                [
                    (int(batch[i]["chunk_id"]), model_id, dim, vecs_f16[i].tobytes())
                    for i in range(len(batch))
                ],
            )
        embedded += len(batch)
        if progress is not None:
            progress(embedded, total)
        if show_progress:
            pct = 100.0 * embedded / total
            print(f"\r[qmd] embedding {embedded}/{total} chunks ({pct:.1f}%)...", end="", file=sys.stderr, flush=True)

    if show_progress:
        print(f"\r[qmd] embedded {embedded}/{total} chunks in {time.time() - t0:.1f}s.          ", file=sys.stderr)

    return EmbedReport(
        embedded=embedded,
        skipped=max(0, total_chunks - embedded),
        model=model_id,
        elapsed_sec=time.time() - t0,
    )
