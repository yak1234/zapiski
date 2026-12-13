"""Incremental content-hashed document sync, BibTeX citekey linking, and batch embedding into the
LanceDB Store.

Every write goes through a `Store` method and runs under `store.writing()`. A sync holds the write
lock for the whole run, so two syncs never interleave. After any write the store is maintained once:
the FTS indexes are built if any is missing, otherwise `store.optimize()` runs (compaction, index
update, 30-day version cleanup). A forced sync or embed first tags the store `rebuild-<UTC time>`.
"""

from __future__ import annotations

import hashlib
import re
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from . import lexical, metadata
from .config import CollectionConfig, ZapiskiConfig
from .daemon import DaemonError, LlamaDaemonManager
from .parser import (
    BibEntry,
    match_bib_entry,
    parse_bib_file,
    parse_markdown_text,
    parse_pdf_file,
)
from .store import EMBED_DIM, Store, docid_for, stable_doc_key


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
    changed: list[str] = field(default_factory=list)  # doc_keys added or re-indexed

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

    ignored_dirs = {".git", ".zapiski", ".lit", "node_modules", "__pycache__", ".venv", ".obsidian"}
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


def _rebuild_tag(store: Store) -> str:
    """Tag the store's current state `rebuild-<UTC time>` before a forced rebuild."""
    name = "rebuild-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    store.tag(name)
    return name


def _maintain(store: Store) -> None:
    """After writes: build the FTS indexes if any is missing, else compact and clean up."""
    if set(lexical.INDEX_NAMES) - set(store.index_names()):
        lexical.ensure_indexes(store)
    else:
        store.optimize()


def _chunk_key(title: str, heading_path: str, text: str) -> str:
    return hashlib.sha256(f"{title}\0{heading_path}\0{text}".encode("utf-8")).hexdigest()


def _sync_bib_entries(store: Store, col: CollectionConfig) -> list[BibEntry]:
    entries = parse_bib_file(col.bib_path) if col.bib_path else []
    store.replace_bib_entries(
        col.name,
        [
            {
                "collection": col.name,
                "citekey": e.citekey,
                "title": e.title,
                "authors": e.authors,
                "year": e.year,
                "entry_type": e.entry_type,
            }
            for e in entries
        ],
    )
    return entries


_PREV_COLUMNS = ("doc_key", "rel_path", "sha256", "mtime_ns", "size_bytes", "title", "authors", "year", "citekey")


def _sync_collection(store: Store, col: CollectionConfig, *, force: bool, quiet: bool) -> SyncReport:
    """Sync one collection (caller holds `store.writing()` and runs maintenance)."""
    report = SyncReport(collection=col.name)
    bib_entries = _sync_bib_entries(store, col)

    discovered = _discover_files(col)
    report.scanned = len(discovered)
    seen_paths: set[str] = set()

    # Files that map to one stable doc key (x.md and x.txt under a custom pattern) would overwrite
    # each other. None of them is written; an existing row for the key is left as it is.
    by_key: dict[str, list[str]] = {}
    for rel_path, _abs, _src in discovered:
        by_key.setdefault(stable_doc_key(col.name, rel_path), []).append(rel_path)
    collided: set[str] = set()
    collided_keys: set[str] = set()
    for key, paths in by_key.items():
        if len(paths) > 1:
            msg = (
                f"{', '.join(paths)}: these files share the document key {key!r}; none of them was "
                "indexed. Rename one, or narrow the collection pattern."
            )
            report.errors.append(msg)
            if not quiet:
                print(f"[zapiski] error: {msg}", file=sys.stderr)
            collided.update(paths)
            collided_keys.add(key)
            seen_paths.update(paths)

    existing_rows = {r["rel_path"]: r for r in store.documents(col.name, columns=_PREV_COLUMNS)}

    for rel_path, abs_path, source_type in discovered:
        if rel_path in collided:
            continue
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
                    store.update_document_fields(
                        prev["doc_key"], {"citekey": new_ck, "authors": new_auth, "year": new_year}
                    )
                    report.changed.append(prev["doc_key"])  # newly linked: resolve its metadata again
                if new_ck:
                    report.bib_linked += 1
                report.unchanged += 1
                continue

            file_bytes = abs_path.read_bytes()
            sha256 = hashlib.sha256(file_bytes).hexdigest()

            if prev is not None and not force and prev["sha256"] == sha256:
                store.update_document_fields(prev["doc_key"], {"mtime_ns": mtime_ns, "size_bytes": size_bytes})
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

            doc_key = stable_doc_key(col.name, rel_path)

            # Preserve embeddings for chunks whose title+heading+text didn't change across an edit.
            # Looked up by the new doc_key: also covers a document whose old row has another
            # rel_path with the same key (x.pdf replaced by x.md).
            preserved: dict[str, tuple[list[float], str]] = {}
            for oc in store.document_chunks(doc_key):
                if oc["vector"] is not None and oc["embed_model"] is not None:
                    preserved[_chunk_key(oc["title"], oc["heading_path"], oc["text"])] = (
                        oc["vector"],
                        oc["embed_model"],
                    )

            doc = {
                "doc_key": doc_key,
                "docid": docid_for(col.name, rel_path),
                "collection": col.name,
                "rel_path": rel_path,
                "abs_path": str(abs_path),
                "source_type": parsed.source_type,
                "sha256": sha256,
                "mtime_ns": mtime_ns,
                "size_bytes": size_bytes,
                "title": parsed.title,
                "citekey": citekey,
                "authors": authors,
                "year": year,
                "page_count": parsed.page_count,
                "line_count": parsed.line_count,
                "raw_text": parsed.raw_text,
                "updated_at": time.time(),
            }
            sections = [
                {
                    "section_seq": sec.idx,
                    "parent_seq": sec.parent_idx,
                    "level": sec.level,
                    "heading": sec.heading,
                    "heading_path": sec.heading_path,
                    "line_start": sec.line_start,
                    "line_end": sec.line_end,
                    "page_start": sec.page_start,
                    "page_end": sec.page_end,
                }
                for sec in parsed.sections
            ]
            chunks = []
            for ch in parsed.chunks:
                row = {
                    "seq": ch.seq,
                    "kind": ch.kind,
                    "title": ch.title,
                    "heading_path": ch.heading_path,
                    "text": ch.text,
                    "line_start": ch.line_start,
                    "line_end": ch.line_end,
                    "page_num": ch.page_num,
                    "char_start": ch.char_start,
                    "char_end": ch.char_end,
                }
                reused = preserved.get(_chunk_key(ch.title, ch.heading_path, ch.text))
                if reused is not None:
                    row["vector"], row["embed_model"] = reused
                chunks.append(row)

            store.replace_document(doc, sections, chunks)
            report.changed.append(doc_key)

            if prev is None:
                report.added += 1
            else:
                report.updated += 1

        except Exception as exc:
            report.errors.append(f"{rel_path}: {exc}")
            if not quiet:
                print(f"[zapiski] warning: failed to index {rel_path}: {exc}", file=sys.stderr)

    # Remove deleted files cleanly (documents, sections, chunks and their vectors). A row whose
    # doc_key was just rewritten under another rel_path (x.pdf -> x.md) is already gone.
    for rel_path, prev in existing_rows.items():
        if rel_path not in seen_paths and prev["doc_key"] not in collided_keys:
            current = store.document_by_key(prev["doc_key"])
            if current is not None and current["rel_path"] == rel_path:
                store.delete_document(prev["doc_key"])
            report.removed += 1

    return report


def _resolve_changed(store: Store, cfg: ZapiskiConfig | None, reports: list[SyncReport], http) -> None:
    """Clean metadata for the documents this sync added or re-indexed. Runs after the sync's write
    lock is released (lookups can take seconds each) and never fails the sync: lookup failures are
    reported by `resolve_all`; any other error is printed here."""
    keys = [k for r in reports for k in r.changed]
    if not keys:
        return
    try:
        metadata.resolve_all(store, cfg, keys=keys, http=http, quiet=True)
    except Exception as exc:
        print(
            f"[zapiski] warning: resolving paper metadata failed ({type(exc).__name__}: {exc}); "
            f"{len(keys)} new/changed document(s) keep their previous names. Run `zapiski meta` to retry.",
            file=sys.stderr,
        )


def _wrote(store: Store, before: int) -> bool:
    return store.version() != before


def sync_collection(
    store: Store,
    col: CollectionConfig,
    *,
    force: bool = False,
    quiet: bool = False,
    resolve_meta: bool = True,
    http: metadata.Http | None = None,
) -> SyncReport:
    """Incrementally sync one collection into the LanceDB store, then resolve clean metadata for
    new/changed documents (`resolve_meta`)."""
    with store.writing():
        if force:
            _rebuild_tag(store)
        before = store.version()
        report = _sync_collection(store, col, force=force, quiet=quiet)
        if _wrote(store, before):
            _maintain(store)
    if resolve_meta:
        _resolve_changed(store, None, [report], http)
    return report


def sync_all(
    store: Store,
    cfg: ZapiskiConfig,
    *,
    collections: list[str] | None = None,
    force: bool = False,
    quiet: bool = False,
    resolve_meta: bool = True,
    http: metadata.Http | None = None,
) -> list[SyncReport]:
    targets = collections or list(cfg.collections.keys())
    reports: list[SyncReport] = []
    with store.writing():
        if force:
            _rebuild_tag(store)
        before = store.version()
        for name in targets:
            col = cfg.collections.get(name)
            if col is None:
                continue
            reports.append(_sync_collection(store, col, force=force, quiet=quiet))
        if _wrote(store, before):
            _maintain(store)
    if resolve_meta:
        _resolve_changed(store, cfg, reports, http)
    return reports


@dataclass
class EmbedReport:
    embedded: int
    skipped: int
    model: str
    elapsed_sec: float


def embed_missing(
    store: Store,
    cfg: ZapiskiConfig,
    *,
    collections: list[str] | None = None,
    force: bool = False,
    quiet: bool = False,
    batch_size: int = 48,
    progress: Callable[[int, int], None] | None = None,
) -> EmbedReport:
    """Embed all chunks missing vectors for the active embedding model via warm Metal daemon.

    Vectors are written batch by batch (each under the store write lock). A chunk whose content
    changed while its batch was being embedded is not written and is left for the next run.
    """
    t0 = time.time()
    model_id = cfg.embed_model

    if force:
        _rebuild_tag(store)
    rows = store.chunks_to_embed(model_id, collections, force=force)

    total_chunks = store.chunk_count()
    if not rows:
        return EmbedReport(embedded=0, skipped=total_chunks, model=model_id, elapsed_sec=time.time() - t0)

    daemon = LlamaDaemonManager(cfg)
    total = len(rows)
    embedded = 0
    stale = 0
    show_progress = (not quiet) and sys.stderr.isatty()

    try:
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
            if dim != EMBED_DIM:
                raise ValueError(
                    f"embedding model {model_id} returned {dim}-dimension vectors; the store holds "
                    f"{EMBED_DIM}-dimension vectors. Nothing was written."
                )

            written = store.set_vectors(
                [int(r["chunk_id"]) for r in batch],
                vecs.astype("float32").tolist(),
                model_id,
                expected=[(r["title"], r["heading_path"], r["text"]) for r in batch],
            )
            stale += len(batch) - written
            embedded += written
            done = start + len(batch)
            if progress is not None:
                progress(done, total)
            if show_progress:
                pct = 100.0 * done / total
                print(f"\r[zapiski] embedding {done}/{total} chunks ({pct:.1f}%)...", end="", file=sys.stderr, flush=True)
    except BaseException:
        # The original error (e.g. the DaemonError naming the chunk) is what the caller sees; a
        # maintenance failure while it propagates is printed, not raised in its place.
        if embedded:
            try:
                with store.writing():
                    _maintain(store)
            except Exception as maint_exc:
                print(f"[zapiski] error: store maintenance after a failed embed also failed: {maint_exc}", file=sys.stderr)
        raise
    if embedded:
        with store.writing():
            _maintain(store)

    if show_progress:
        print(f"\r[zapiski] embedded {embedded}/{total} chunks in {time.time() - t0:.1f}s.          ", file=sys.stderr)
    if stale and not quiet:
        print(
            f"[zapiski] warning: {stale} chunk(s) changed or were removed while being embedded; "
            "not written. Run `zapiski embed` again to embed their new text.",
            file=sys.stderr,
        )

    return EmbedReport(
        embedded=embedded,
        skipped=max(0, total_chunks - embedded),
        model=model_id,
        elapsed_sec=time.time() - t0,
    )
