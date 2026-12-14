"""Clean, ergonomic, QMD-compatible CLI with strict stdout/stderr separation."""

from __future__ import annotations

import argparse
import csv
import dataclasses
import fnmatch
import io
import json
import re
import shutil
import subprocess
import sys
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator, Sequence

from . import __version__
from .config import (
    CollectionConfig,
    ZapiskiConfig,
    infer_default_collections,
    load_config,
    resolve_gguf_path,
    save_config,
)
from . import lexical, metadata
from .daemon import DaemonError, LlamaDaemonManager, gguf_embedding_length
from .indexer import embed_missing, sync_all
from .query_parser import parse_structured_query
from .metadata import display_label
from .search import (
    SearchFilters,
    SearchHit,
    get_document_passage,
    search_bm25,
    search_hybrid,
    search_vector,
)
from .store import RollbackError, Store, strip_scheme, uri_for


@contextmanager
def _open_store(cfg: ZapiskiConfig) -> Iterator[Store]:
    store = Store.open(cfg.store_path)
    try:
        yield store
    finally:
        store.close()


def _format_anchor(hit: SearchHit) -> str:
    parts: list[str] = []
    if hit.citekey:
        parts.append(hit.citekey)
    parts.append(hit.label or hit.title)
    if hit.page is not None:
        parts.append(f"p. {hit.page}")
    parts.append(f"L{hit.line_start}-{hit.line_end}")
    return " | ".join(parts)


def _disk_path(abs_path: str) -> str:
    """`./rel` when the file is under the current directory, else its absolute realpath."""
    real = Path(abs_path).resolve()
    try:
        return "./" + real.relative_to(Path.cwd().resolve()).as_posix()
    except ValueError:
        return str(real)


def _apply_full_path(hits: list[SearchHit]) -> None:
    """Replace zapiski:// URIs with on-disk paths; the path becomes the identifier, so docids are dropped."""
    for h in hits:
        if h.abs_path:
            h.file = _disk_path(h.abs_path)
            h.docid = ""


def _explain_line(h: SearchHit) -> str:
    return "scores: " + " ".join(f"{k}={v:.3f}" for k, v in h.scores.items())


def _xml_escape(text: str) -> str:
    return (
        text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")
    )


def _render_hits(
    hits: list[SearchHit],
    fmt: str,
    *,
    full_chunk: bool = False,
    full_path: bool = False,
    explain: bool = False,
) -> str:
    if full_path:
        _apply_full_path(hits)
    if fmt == "cli":
        fmt = "compact"

    if fmt in ("json", "jsonl"):
        items = []
        for h in hits:
            d = h.to_json_dict()
            if not h.docid:
                d.pop("docid")
            items.append(d)
        if fmt == "json":
            return json.dumps(items, ensure_ascii=False, indent=2)
        return "\n".join(json.dumps(d, ensure_ascii=False) for d in items)

    if fmt == "files":
        lines = []
        for h in hits:
            fields = [h.docid] if h.docid else []
            fields += [f"{h.score:.3f}", f"{h.file}:{h.line}", f"[{h.kind}]"]
            if h.citekey:
                fields.append(h.citekey)
            if explain:
                fields.append(_explain_line(h))
            lines.append("\t".join(fields))
        return "\n".join(lines)

    if fmt == "xml":
        blocks = []
        for h in hits:
            attrs = f' docid="{_xml_escape(h.docid)}"' if h.docid else ""
            attrs += f' name="{_xml_escape(h.file)}" title="{_xml_escape(h.title)}"'
            if h.context:
                attrs += f' context="{_xml_escape(h.context)}"'
            if explain:
                attrs += f' scores="{_xml_escape(_explain_line(h)[8:])}"'
            body = h.chunk_text if full_chunk else h.snippet
            blocks.append(f"<file{attrs}>\n{_xml_escape(body)}\n</file>")
        return "\n\n".join(blocks)

    if fmt == "csv":
        buf = io.StringIO()
        w = csv.writer(buf)
        w.writerow(["docid", "score", "file", "line", "page", "citekey", "kind", "section", "title"])
        for h in hits:
            w.writerow([h.docid, f"{h.score:.4f}", h.file, h.line, h.page or "", h.citekey or "", h.kind, h.section, h.title])
        return buf.getvalue().rstrip("\n")

    if fmt == "md":
        if not hits:
            return "_No results found._"
        blocks = []
        for idx, h in enumerate(hits, 1):
            sec = f" — § {h.section}" if h.section else ""
            body = h.chunk_text if full_chunk else h.snippet
            ident = f"{h.docid}, " if h.docid else ""
            expl = f"\n{_explain_line(h)}" if explain else ""
            blocks.append(
                f"### {idx}. [{h.score:.2f}] {_format_anchor(h)}\n"
                f"`{h.file}:{h.line}` ({ident}`{h.kind}`){sec}{expl}\n\n"
                f"```text\n{body}\n```"
            )
        return "\n\n".join(blocks)

    # Default: clean, scannable compact human format
    if not hits:
        return "No results found."
    out_blocks: list[str] = []
    for idx, h in enumerate(hits, 1):
        anchor = _format_anchor(h)
        sec_part = f"§ {h.section}  " if h.section else ""
        header = f"{idx}. [{h.score:.2f}] {anchor}"
        ident = f"{h.docid}  " if h.docid else ""
        meta = f"   {sec_part}[{h.kind}]  {ident}{h.file}:{h.line}"
        if explain:
            meta += f"\n   {_explain_line(h)}"
        body_src = h.chunk_text if full_chunk else h.snippet
        indented = "\n".join(f"   │ {ln}" for ln in body_src.splitlines())
        out_blocks.append(f"{header}\n{meta}\n{indented}")
    return "\n\n".join(out_blocks)


def _resolve_format(args: argparse.Namespace) -> str:
    if getattr(args, "json_out", False):
        return "json"
    if getattr(args, "jsonl_out", False):
        return "jsonl"
    if getattr(args, "files_out", False):
        return "files"
    if getattr(args, "md_out", False):
        return "md"
    if getattr(args, "csv_out", False):
        return "csv"
    return getattr(args, "format", None) or "compact"


def _build_filters(cfg: ZapiskiConfig, args: argparse.Namespace) -> SearchFilters:
    cols = infer_default_collections(cfg, getattr(args, "collection", None))
    exclude: set[str] = set()
    include: set[str] | None = None
    if getattr(args, "body_only", False):
        include = {"body"}
    else:
        if getattr(args, "no_footnotes", False):
            exclude.add("footnote")
        if getattr(args, "no_bib", False):
            exclude.update({"bibliography", "index"})
        if getattr(args, "no_frontmatter", False):
            exclude.add("frontmatter")

    return SearchFilters(
        collections=cols,
        doc_filter=getattr(args, "doc", None),
        exclude_kinds=exclude,
        include_kinds=include,
        per_doc=getattr(args, "per_doc", None),
        min_score=float(getattr(args, "min_score", 0.0) or 0.0),
        context_lines=int(getattr(args, "context_lines", 3)),
        fuzzy=bool(getattr(args, "fuzzy", False)),
        rerank=not bool(getattr(args, "no_rerank", False)),
        no_kind_penalty=bool(getattr(args, "all_kinds", False)),
    )


def _add_search_flags(p: argparse.ArgumentParser, *, with_structured: bool = False) -> None:
    p.add_argument("-c", "--collection", action="append", help="Filter to collection (repeatable)")
    p.add_argument("-n", "--limit", type=int, default=10, help="Max results (default: 10)")
    p.add_argument("--doc", help="Filter to a single document by citekey, #docid, or filename substring")
    p.add_argument("--per-doc", type=int, default=None, help="Cap results per document")
    p.add_argument("--min-score", type=float, default=0.0, help="Minimum score threshold")
    p.add_argument("-C", "--context-lines", type=int, default=3, help="Snippet context lines around matched line")
    p.add_argument("--no-footnotes", action="store_true", help="Exclude footnote/endnote chunks")
    p.add_argument("--no-bib", action="store_true", help="Exclude bibliography and index chunks")
    p.add_argument("--no-frontmatter", action="store_true", help="Exclude YAML frontmatter chunks")
    p.add_argument("--body-only", action="store_true", help="Return only body prose chunks")
    p.add_argument("--all-kinds", action="store_true", help="Disable downweighting of footnotes/bibliography")
    p.add_argument("--fuzzy", action="store_true", help="Always include trigram OCR-typo substring matches")
    p.add_argument("--full", action="store_true", help="Print full chunk text instead of centered snippet")
    p.add_argument(
        "--format", choices=["compact", "cli", "json", "jsonl", "files", "md", "csv", "xml"], default=None
    )
    p.add_argument("--full-path", action="store_true", help="Show on-disk paths instead of zapiski:// URIs and docids")
    p.add_argument("--explain", action="store_true", help="Show per-retriever score breakdown for each hit")
    p.add_argument("--json", dest="json_out", action="store_true", help="Output JSON array")
    p.add_argument("--jsonl", dest="jsonl_out", action="store_true", help="Output newline-delimited JSON")
    p.add_argument("--files", dest="files_out", action="store_true", help="Output compact tab-separated file list")
    p.add_argument("--md", dest="md_out", action="store_true", help="Output Markdown blocks")
    p.add_argument("--csv", dest="csv_out", action="store_true", help="Output CSV")
    if with_structured:
        p.add_argument("--intent", help="Domain/task intent for semantic disambiguation and reranking")
        p.add_argument("--lex", action="append", help="Explicit lexical BM25 sub-query (repeatable)")
        p.add_argument("--vec", action="append", help="Explicit semantic vector sub-query (repeatable)")
        p.add_argument("--hyde", action="append", help="Hypothetical passage sub-query for vector search (repeatable)")
        p.add_argument(
            "--mode",
            choices=["hybrid", "bm25", "vec", "fuzzy"],
            default="hybrid",
            help="Retrieval mode (default: hybrid)",
        )
        p.add_argument("--no-rerank", action="store_true", help="Skip Qwen3 cross-encoder reranking")


def _render_output(hits: list[SearchHit], args: argparse.Namespace) -> str:
    return _render_hits(
        hits,
        _resolve_format(args),
        full_chunk=args.full,
        full_path=bool(getattr(args, "full_path", False)),
        explain=bool(getattr(args, "explain", False)),
    )


def _cmd_search(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    query = " ".join(args.query).strip()
    if not query:
        print("Error: search requires a non-empty query.", file=sys.stderr)
        return 2
    store = Store.open(cfg.store_path)
    try:
        filters = _build_filters(cfg, args)
        hits = search_bm25(store, cfg, query, filters, limit=args.limit)
        print(_render_output(hits, args))
        return 0
    finally:
        store.close()


def _cmd_vsearch(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    query = " ".join(args.query).strip()
    if not query:
        print("Error: vsearch requires a non-empty query.", file=sys.stderr)
        return 2
    store = Store.open(cfg.store_path)
    try:
        filters = _build_filters(cfg, args)
        hits = search_vector(store, cfg, query, filters, limit=args.limit)
        print(_render_output(hits, args))
        return 0
    except DaemonError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    finally:
        store.close()


def _cmd_query(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    pos = " ".join(args.query).strip() if args.query else None
    sq = parse_structured_query(
        pos,
        intent=args.intent,
        lex=args.lex,
        vec=args.vec,
        hyde=args.hyde,
    )
    if not sq.raw and not sq.lex_queries and not sq.vec_queries and not sq.hyde_queries:
        print("Error: query requires a query string or at least one of --lex / --vec / --hyde.", file=sys.stderr)
        return 2

    store = Store.open(cfg.store_path)
    try:
        filters = _build_filters(cfg, args)
        mode = args.mode
        if mode == "bm25":
            hits = search_bm25(store, cfg, sq.lex_queries[0] if sq.lex_queries else sq.raw, filters, limit=args.limit)
        elif mode == "fuzzy":
            filters.fuzzy = True
            hits = search_bm25(store, cfg, sq.lex_queries[0] if sq.lex_queries else sq.raw, filters, limit=args.limit)
        elif mode == "vec":
            hits = search_vector(store, cfg, sq.vec_queries[0] if sq.vec_queries else sq.raw, filters, limit=args.limit)
        else:
            hits = search_hybrid(store, cfg, sq, filters, limit=args.limit)
        print(_render_output(hits, args))
        return 0
    except DaemonError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    finally:
        store.close()


def _cmd_get(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    store = Store.open(cfg.store_path)
    try:
        cols = infer_default_collections(cfg, args.collection) if args.collection else None
        res = get_document_passage(
            store,
            cfg,
            args.target,
            from_line=args.from_line,
            max_lines=args.lines,
            full=args.full,
            collections=cols,
        )
        if res is None:
            print(f"Document not found: {args.target}", file=sys.stderr)
            return 1

        if args.json_out:
            print(
                json.dumps(
                    {
                        "docid": res.docid,
                        "file": res.file,
                        "title": res.title,
                        "citekey": res.citekey,
                        "context": res.context,
                        "line_start": res.line_start,
                        "line_end": res.line_end,
                        "total_lines": res.total_lines,
                        "text": res.text,
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
            return 0

        # Preserve upstream QMD header + `---` delimiter (relied on by verify_citations.py!)
        ck_part = f"  [{res.citekey}]" if res.citekey else ""
        if args.full_path and res.abs_path:
            header_lines = [res.abs_path]
        else:
            header_lines = [f"{res.file}  {res.docid}{ck_part}"]
            if res.context:
                header_lines.append(f"Folder Context: {res.context}")
        header_lines.append("---")

        if not args.no_line_numbers:
            body_lines = [f"{res.line_start + i}: {ln}" for i, ln in enumerate(res.text.split("\n"))]
            body = "\n".join(body_lines)
        else:
            body = res.text

        print("\n".join(header_lines) + "\n" + body)
        return 0
    finally:
        store.close()


def _number_lines(text: str, start: int = 1) -> str:
    return "\n".join(f"{start + i}: {ln}" for i, ln in enumerate(text.split("\n")))


def _multi_get_targets(store, pattern: str) -> list[str]:
    pattern = pattern.strip()
    if "," in pattern and not any(ch in pattern for ch in "*?[]"):
        return [t.strip() for t in pattern.split(",") if t.strip()]
    if not any(ch in pattern for ch in "*?[]"):
        return [pattern]
    targets = []
    for r in store.documents(columns=["collection", "rel_path"]):
        full_p = f"{r['collection']}/{r['rel_path']}"
        if fnmatch.fnmatch(r["rel_path"], pattern) or fnmatch.fnmatch(full_p, pattern):
            targets.append(uri_for(r["collection"], r["rel_path"]))
    return targets


def collect_documents(
    store,
    cfg: ZapiskiConfig,
    pattern: str,
    *,
    max_lines: int | None = None,
    max_bytes: int | None = None,
    line_numbers: bool = True,
) -> tuple[list[dict], list[str]]:
    """Resolve a multi-get pattern into document dicts. Anything left out is stated in the output:
    a line limit appends `[... truncated N more lines]`, a byte limit marks the document skipped."""
    docs: list[dict] = []
    errors: list[str] = []
    for tgt in _multi_get_targets(store, pattern):
        res = get_document_passage(store, cfg, tgt, full=True)
        if res is None:
            errors.append(f"Document not found: {tgt}")
            continue
        item = {
            "docid": res.docid,
            "file": res.file,
            "abs_path": res.abs_path,
            "title": res.title,
            "label": res.label,
            "citekey": res.citekey,
            "context": res.context,
            "total_lines": res.total_lines,
            "skipped": False,
        }
        size = len(res.text.encode("utf-8"))
        if max_bytes is not None and size > max_bytes:
            item["skipped"] = True
            item["reason"] = f"File too large ({size // 1024}KB > {max_bytes // 1024}KB)"
            docs.append(item)
            continue
        lines = res.text.split("\n")
        text = "\n".join(lines[:max_lines]) if max_lines is not None else res.text
        if line_numbers:
            text = _number_lines(text)
        if max_lines is not None and len(lines) > max_lines:
            text += f"\n\n[... truncated {len(lines) - max_lines} more lines]"
        item["text"] = text
        docs.append(item)
    return docs, errors


def _cmd_multi_get(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    store = Store.open(cfg.store_path)
    try:
        docs, errors = collect_documents(
            store,
            cfg,
            args.pattern,
            max_lines=args.lines,
            max_bytes=args.max_bytes,
            line_numbers=not args.no_line_numbers,
        )
        if not docs:
            print("\n".join(errors) or "No matching documents.", file=sys.stderr)
            return 1
        for e in errors:
            print(e, file=sys.stderr)

        fmt = "json" if args.json_out else (args.format or "cli")
        if args.full_path:
            for d in docs:
                d["file"] = _disk_path(d["abs_path"])
                d["docid"] = ""

        if fmt == "json":
            out = []
            for d in docs:
                d = {k: v for k, v in d.items() if k not in ("abs_path", "label") and not (k == "docid" and not v)}
                out.append(d)
            print(json.dumps(out, ensure_ascii=False, indent=2))
            return 0

        if fmt == "files":
            for d in docs:
                status = "skipped" if d["skipped"] else f"{d['total_lines']}L"
                print("\t".join(x for x in (d["docid"], d["file"], status) if x))
            return 0

        if fmt == "xml":
            blocks = []
            for d in docs:
                attr = f' docid="{_xml_escape(d["docid"])}"' if d["docid"] else ""
                b = f"  <document{attr}>\n    <file>{_xml_escape(d['file'])}</file>\n"
                b += f"    <title>{_xml_escape(d['title'])}</title>\n"
                if d["context"]:
                    b += f"    <context>{_xml_escape(d['context'])}</context>\n"
                if d["skipped"]:
                    b += f"    <skipped>true</skipped>\n    <reason>{_xml_escape(d['reason'])}</reason>\n"
                else:
                    b += f"    <body>{_xml_escape(d['text'])}</body>\n"
                blocks.append(b + "  </document>")
            print('<?xml version="1.0" encoding="UTF-8"?>\n<documents>\n' + "\n".join(blocks) + "\n</documents>")
            return 0

        if fmt == "md":
            blocks = []
            for d in docs:
                b = f"## {d['file']}\n\n"
                if d["docid"]:
                    b += f"**docid:** `{d['docid']}`\n\n"
                if d["citekey"]:
                    b += f"**citekey:** `{d['citekey']}`\n\n"
                b += f"**Title:** {d['label']}\n\n"
                if d["context"]:
                    b += f"**Context:** {d['context']}\n\n"
                if d["skipped"]:
                    b += f"> {d['reason']}. Use 'zapiski get {d['file']}' to retrieve."
                else:
                    b += f"```\n{d['text']}\n```"
                blocks.append(b)
            print("\n\n".join(blocks))
            return 0

        # cli (default): upstream-style banner per document
        blocks = []
        for d in docs:
            if d["skipped"]:
                blocks.append(f"[SKIPPED: {d['file']} - {d['reason']}. Use 'zapiski get {d['file']}' to retrieve.]")
                continue
            ident = f"  {d['docid']}" if d["docid"] else ""
            ck = f"  [{d['citekey']}]" if d["citekey"] else ""
            head = "=" * 60 + f"\nFile: {d['file']}{ident}{ck}\nLabel: {d['label']}\n" + "=" * 60 + "\n\n"
            if d["context"]:
                head += f"Folder Context: {d['context']}\n"
            blocks.append(head + "---\n\n" + d["text"])
        print("\n\n".join(blocks))
        return 0
    finally:
        store.close()


def _cmd_ls(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    store = Store.open(cfg.store_path)
    try:
        target = (args.path or "").strip()
        if not target:
            st = store.stats()
            if args.json_out:
                print(json.dumps(st["collections"], ensure_ascii=False, indent=2))
                return 0
            for name, col in sorted(cfg.collections.items()):
                row = next((c for c in st["collections"] if c["collection"] == name), None)
                docs = row["docs"] if row else 0
                chunks = row["chunks"] if row else 0
                emb = row["embedded"] if row else 0
                bib = f"  bib={col.bib_path.name}" if col.bib_path else ""
                print(f"{name:<24} {docs:>4} docs  {chunks:>6} chunks  {emb:>6} embedded  {col.path}{bib}")
            return 0

        if strip_scheme(target) is not None:
            target = strip_scheme(target)
        if "/" in target:
            col_name, prefix = target.split("/", 1)
        else:
            col_name, prefix = target, ""

        counts = store.chunk_counts(col_name)
        docs = store.documents(
            col_name, ["doc_key", "docid", "rel_path", "title", "authors", "year", "citekey", "source_type", "line_count", "label"]
        )
        rows = [
            {
                "docid_short": d["docid"],
                "rel_path": d["rel_path"],
                "title": d["title"],
                "citekey": d["citekey"],
                "source_type": d["source_type"],
                "line_count": d["line_count"],
                "chunks": counts.get(d["doc_key"], 0),
                "_label": display_label(d),
            }
            for d in docs
        ]

        filtered = [r for r in rows if not prefix or r["rel_path"].startswith(prefix)]
        if args.json_out:
            print(json.dumps([{k: v for k, v in r.items() if k != "_label"} for r in filtered], ensure_ascii=False, indent=2))
            return 0
        for r in filtered:
            ck = f"[{r['citekey']}]" if r["citekey"] else ""
            print(
                f"{r['docid_short']}  {r['source_type']:<3}  {r['line_count']:>6}L  "
                f"{r['chunks']:>4}ch  {ck:<28}  {uri_for(col_name, r['rel_path'])}\n    {r['_label']}"
            )
        return 0
    finally:
        store.close()


def _cmd_update(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    store = Store.open(cfg.store_path)
    try:
        cols = args.collection or None
        reports = sync_all(store, cfg, collections=cols, force=args.force, quiet=args.quiet)
        payload = [
            {
                "collection": r.collection,
                "scanned": r.scanned,
                "added": r.added,
                "updated": r.updated,
                "unchanged": r.unchanged,
                "removed": r.removed,
                "bib_linked": r.bib_linked,
                "errors": r.errors,
            }
            for r in reports
        ]

        emb_rep = None
        if args.embed:
            emb_rep = embed_missing(store, cfg, collections=cols, force=False, quiet=args.quiet)

        if args.json_out:
            out: dict[str, object] = {"sync": payload}
            if emb_rep is not None:
                out["embed"] = {
                    "embedded": emb_rep.embedded,
                    "skipped": emb_rep.skipped,
                    "model": emb_rep.model,
                    "elapsed_sec": round(emb_rep.elapsed_sec, 2),
                }
            print(json.dumps(out, ensure_ascii=False, indent=2))
        else:
            for r in reports:
                print(
                    f"[{r.collection}] scanned={r.scanned} added={r.added} updated={r.updated} "
                    f"unchanged={r.unchanged} removed={r.removed} bib_linked={r.bib_linked}"
                )
            if emb_rep is not None:
                print(
                    f"[embed] embedded={emb_rep.embedded} skipped={emb_rep.skipped} "
                    f"({emb_rep.elapsed_sec:.1f}s)"
                )
        return 0
    finally:
        store.close()


def _cmd_meta(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    """Resolve clean paper metadata, or record a manual override with `--set REF key=value ...`."""
    store = Store.open(cfg.store_path)
    try:
        if args.set_ref is not None:
            assignments: dict[str, str] = {}
            for item in args.assignments:
                if "=" not in item:
                    print(f"[zapiski] error: expected key=value, got {item!r}", file=sys.stderr)
                    return 2
                key, value = item.split("=", 1)
                assignments[key.strip()] = value
            if not assignments:
                print("[zapiski] error: --set needs at least one key=value (title, creators, year, container, doi, arxiv)", file=sys.stderr)
                return 2
            row = store.find_document(args.set_ref)
            if row is None:
                print(f"[zapiski] error: no document matches {args.set_ref!r}", file=sys.stderr)
                return 1
            try:
                meta = metadata.manual_meta(row, assignments)
            except ValueError as exc:
                print(f"[zapiski] error: {exc}", file=sys.stderr)
                return 2
            store.set_metadata(row["doc_key"], meta.row())
            with store.writing():
                from .indexer import _maintain

                _maintain(store)
            print(f"{meta.label}  [manual]  {uri_for(row['collection'], row['rel_path'])}")
            return 0
        if args.assignments:
            print("[zapiski] error: key=value arguments need --set REF", file=sys.stderr)
            return 2
        try:
            rep = metadata.resolve_all(store, cfg, refresh=args.refresh, doc=args.doc, quiet=args.json_out)
        except ValueError as exc:
            print(f"[zapiski] error: {exc}", file=sys.stderr)
            return 1
        if args.json_out:
            print(json.dumps(dataclasses.asdict(rep), ensure_ascii=False, indent=2))
        else:
            counts = ", ".join(f"{k}={v}" for k, v in sorted(rep.by_source.items())) or "nothing to resolve"
            print(f"[meta] resolved={rep.resolved} unresolved={len(rep.unresolved)} ({counts})", file=sys.stderr)
        return 0
    finally:
        store.close()


def _cmd_embed(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    store = Store.open(cfg.store_path)
    try:
        rep = embed_missing(store, cfg, collections=args.collection or None, force=args.force, quiet=args.quiet)
        if args.json_out:
            print(
                json.dumps(
                    {
                        "embedded": rep.embedded,
                        "skipped": rep.skipped,
                        "model": rep.model,
                        "elapsed_sec": round(rep.elapsed_sec, 2),
                    },
                    ensure_ascii=False,
                    indent=2,
                )
            )
        else:
            print(f"Embedded {rep.embedded} chunks ({rep.skipped} already up to date) in {rep.elapsed_sec:.1f}s.")
        return 0
    except DaemonError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    finally:
        store.close()


def _cmd_collection(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    sub = args.col_action
    if sub == "list":
        for name, col in sorted(cfg.collections.items()):
            bib = f" (bib: {col.bib_path})" if col.bib_path else ""
            print(f"{name}: {col.path}  [{col.pattern}]{bib}")
        return 0

    if sub == "show":
        col = cfg.collections.get(args.name)
        if not col:
            print(f"Collection not found: {args.name}", file=sys.stderr)
            return 1
        print(
            json.dumps(
                {
                    "name": col.name,
                    "path": str(col.path),
                    "pattern": col.pattern,
                    "include_pdf": col.include_pdf,
                    "bib_path": str(col.bib_path) if col.bib_path else None,
                    "context": col.context,
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    if sub == "add":
        p = Path(args.path).expanduser().resolve()
        if not p.is_dir():
            print(f"Directory does not exist: {p}", file=sys.stderr)
            return 2
        name = args.name or p.name
        bib_p = Path(args.bib).expanduser().resolve() if args.bib else None
        cfg.collections[name] = CollectionConfig(
            name=name,
            path=p,
            pattern=args.mask or "**/*.md",
            include_pdf=not args.no_pdf,
            bib_path=bib_p,
        )
        save_config(cfg)
        print(f"Added collection '{name}' -> {p}")
        return 0

    if sub == "remove":
        if args.name not in cfg.collections:
            print(f"Collection not found: {args.name}", file=sys.stderr)
            return 1
        with _open_store(cfg) as store:
            removed = store.delete_collection(args.name)
        del cfg.collections[args.name]
        save_config(cfg)
        print(f"Removed collection '{args.name}' and {removed} indexed documents.")
        return 0

    if sub == "rename":
        if args.old_name not in cfg.collections:
            print(f"Collection not found: {args.old_name}", file=sys.stderr)
            return 1
        if args.new_name in cfg.collections:
            print(f"Collection already exists: {args.new_name}", file=sys.stderr)
            return 1
        with _open_store(cfg) as store, store.writing():
            # Tag, rename, save the config and (on failure) restore under one hold of the write lock,
            # so no other process can write in between and have its writes undone by the restore.
            safe = re.sub(r"[^A-Za-z0-9._-]", "_", args.old_name)
            tag = f"pre-rename-{safe}-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
            store.tag(tag)
            pre_version = store.version()
            recovery = f"Recover with `zapiski versions --restore {pre_version}` (tag {tag})."
            try:
                store.rename_collection(args.old_name, args.new_name)
            except ValueError as exc:
                print(f"Error: {exc}", file=sys.stderr)
                return 1
            except RollbackError as exc:
                print(f"Error: {exc} {recovery}", file=sys.stderr)
                return 1
            old_cols = dict(cfg.collections)
            col = cfg.collections.pop(args.old_name)
            cfg.collections[args.new_name] = dataclasses.replace(col, name=args.new_name)
            try:
                save_config(cfg)
            except Exception as exc:
                cfg.collections = old_cols
                saving = f"could not save the config ({type(exc).__name__}: {exc})"
                try:
                    store.restore(pre_version)
                except Exception as restore_exc:
                    print(
                        f"Error: {saving}, and restoring the store also failed "
                        f"({type(restore_exc).__name__}: {restore_exc}). The store holds collection "
                        f"'{args.new_name}' while the config still names '{args.old_name}'. {recovery}",
                        file=sys.stderr,
                    )
                    return 1
                print(
                    f"Error: {saving}. The store was restored to version {pre_version} (tag {tag}); "
                    f"collection '{args.old_name}' is unchanged.",
                    file=sys.stderr,
                )
                return 1
        print(f"Renamed collection '{args.old_name}' -> '{args.new_name}'.")
        return 0

    return 2


def _cmd_context(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    sub = args.ctx_action
    if sub == "list":
        if cfg.global_context:
            print(f"/  {cfg.global_context}")
        for name, col in sorted(cfg.collections.items()):
            for prefix, text in sorted(col.context.items()):
                uri = uri_for(name, prefix.lstrip("/"))
                print(f"{uri}  {text}")
        return 0

    target = args.target
    if sub == "add":
        if target in ("/", "global"):
            cfg.global_context = args.description
        elif strip_scheme(target) is not None:
            rest = strip_scheme(target)
            col_name, _, prefix = rest.partition("/")
            col = cfg.collections.get(col_name)
            if not col:
                print(f"Collection not found: {col_name}", file=sys.stderr)
                return 1
            col.context[prefix.strip("/")] = args.description
        else:
            print("Target must be `/` or `zapiski://<collection>/[prefix]`.", file=sys.stderr)
            return 2
        save_config(cfg)
        print(f"Saved context for {target}.")
        return 0

    if sub == "rm":
        if target in ("/", "global"):
            cfg.global_context = ""
        elif strip_scheme(target) is not None:
            rest = strip_scheme(target)
            col_name, _, prefix = rest.partition("/")
            col = cfg.collections.get(col_name)
            if col:
                col.context.pop(prefix.strip("/"), None)
        save_config(cfg)
        print(f"Removed context for {target}.")
        return 0

    return 2


def _cmd_init(args: argparse.Namespace) -> int:
    root = Path(args.path or ".").expanduser().resolve()
    zapiski_dir = root / ".zapiski"
    zapiski_dir.mkdir(parents=True, exist_ok=True)
    col_dir = Path(args.dir).expanduser().resolve() if args.dir else root
    col_name = args.name or col_dir.name
    cfg = load_config(cwd=root)
    cfg.config_path = zapiski_dir / "config.yml"
    cfg.db_path = zapiski_dir / "index.sqlite"  # legacy SQLite path; only migration reads it
    cfg.store_path = zapiski_dir / "zapiski.lancedb"
    cfg.collections[col_name] = CollectionConfig(name=col_name, path=col_dir)
    save_config(cfg)
    Store.open(cfg.store_path).close()
    print(f"Initialized project-local Zapiski index at {zapiski_dir} (collection '{col_name}' -> {col_dir}).")
    return 0


def _cmd_status(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    with _open_store(cfg) as store:
        st = store.stats()
        integ = store.integrity()
        store_version = store.version()
        size_mb = round(store.size_bytes() / (1024 * 1024), 2)
    notice = _migrate_notice(cfg, st["documents"])
    dm = LlamaDaemonManager(cfg)
    dstat = [
        {
            "role": s.role,
            "running": s.running,
            "healthy": s.healthy,
            "pid": s.pid,
            "socket": s.socket,
            "model_path": s.model_path,
        }
        for s in dm.status()
    ]
    out = {
        "version": __version__,
        "scope": "project-local" if cfg.is_project_local else "global",
        "config_path": str(cfg.config_path),
        "db_path": str(cfg.store_path),
        "store_path": str(cfg.store_path),
        "store_version": store_version,
        "db_size_mb": size_mb,
        "stats": st,
        "integrity_ok": integ["ok"],
        "orphans": {
            "chunks": integ["orphan_chunks"],
            "embeddings": integ["orphan_embeddings"],
            "sections": integ["orphan_sections"],
        },
        "daemons": dstat,
        "migrate_notice": notice,
    }
    if args.json_out:
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    print(f"zapiski v{__version__} ({out['scope']})")
    print(f"  Config : {cfg.config_path}")
    print(f"  Index  : {cfg.store_path} ({size_mb} MB)")
    print(f"  Version: {store_version} (store version; `zapiski versions` lists them)")
    print(
        f"  Totals : {st['documents']} docs, {st['chunks']} chunks "
        f"({st['embedded_chunks']} embedded, {st['unembedded_chunks']} pending), "
        f"{st['linked_citekeys']} BibTeX-linked"
    )
    print(f"  Kinds  : {st['by_kind']}")
    print(
        f"  Health : {'OK' if integ['ok'] else 'NEEDS REPAIR'} "
        f"(orphans: {integ['orphan_chunks']} chunks / {integ['orphan_sections']} sections)"
    )
    if notice:
        print(f"  Notice : {notice}")
    for d in dstat:
        state = f"warm (pid {d['pid']})" if d["healthy"] else ("starting/unhealthy" if d["running"] else "idle")
        print(f"  Daemon : {d['role']:<7} {state}")
    return 0


def _migrate_notice(cfg: ZapiskiConfig, documents: int | None) -> str | None:
    """One-line hint when the store is empty (or missing: `documents` None) but the legacy SQLite
    index still exists, so its contents have not been moved into LanceDB yet."""
    if (documents is None or documents == 0) and cfg.db_path.is_file():
        return (
            f"the store holds no documents but the legacy SQLite index {cfg.db_path} exists; "
            "run `zapiski migrate` to move it into LanceDB"
        )
    return None


def _store_check(cfg: ZapiskiConfig, fix: bool) -> dict[str, object]:
    """Doctor checks on the store: it exists and opens, the FTS indexes exist, the vector dim
    matches the embedding model. Never creates a store."""
    check: dict[str, object] = {
        "opens": False,
        "error": None,
        "fts_expected": list(lexical.INDEX_NAMES),
        "fts_missing": list(lexical.INDEX_NAMES),
        "fts_rebuilt": False,
        "vector_dim": None,
        "model_dim": None,
        "model_dim_error": None,
        "dim_ok": False,
        "integrity": None,
        "documents": None,
    }
    if not cfg.store_path.is_dir():
        check["error"] = f"store {cfg.store_path} does not exist (run `zapiski update` to create it)"
        return check
    try:
        store = Store.open(cfg.store_path)
    except Exception as exc:  # reported, not swallowed: doctor prints it and exits non-zero
        check["error"] = f"{type(exc).__name__}: {exc}"
        return check
    check["opens"] = True
    try:
        missing = sorted(set(lexical.INDEX_NAMES) - set(store.index_names()))
        if missing and fix:
            lexical.ensure_indexes(store)
            check["fts_rebuilt"] = True
            missing = sorted(set(lexical.INDEX_NAMES) - set(store.index_names()))
        check["fts_missing"] = missing
        check["vector_dim"] = store.vector_dim()
        check["integrity"] = store.integrity()
        check["documents"] = len(store.documents(columns=["doc_key"]))
    except Exception as exc:  # reported, not swallowed: doctor prints it and exits non-zero
        check["error"] = f"store opened but a check failed: {type(exc).__name__}: {exc}"
        return check
    finally:
        store.close()
    emb_gguf = resolve_gguf_path(cfg.embed_model, cfg.models_dir)
    if emb_gguf is None:
        check["model_dim_error"] = f"embedding model GGUF not found ({cfg.embed_model})"
    else:
        try:
            check["model_dim"] = gguf_embedding_length(emb_gguf)
        except (OSError, ValueError) as exc:
            check["model_dim_error"] = str(exc)
    check["dim_ok"] = check["model_dim"] is not None and check["model_dim"] == check["vector_dim"]
    return check


def _cmd_doctor(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    sc = _store_check(cfg, args.fix)
    integ = dict(sc["integrity"] or {})
    if integ:
        # The SQLite report's keys, with their LanceDB meanings: rows whose parent document is
        # missing (there are no foreign keys), and whether every full-text index exists.
        integ["fk_errors"] = [
            {"table": t, "orphans": integ[f"orphan_{t}"]} for t in ("chunks", "sections") if integ[f"orphan_{t}"]
        ]
        integ["fts_ok"] = not sc["fts_missing"]
        integ["fts_error"] = f"missing full-text indexes: {', '.join(sc['fts_missing'])}" if sc["fts_missing"] else None
    store_ok = bool(sc["opens"] and sc["error"] is None and not sc["fts_missing"] and sc["dim_ok"] and integ.get("ok"))
    llama_bin = shutil.which("llama-server")
    emb_gguf = resolve_gguf_path(cfg.embed_model, cfg.models_dir)
    rer_gguf = resolve_gguf_path(cfg.rerank_model, cfg.models_dir)
    dm = LlamaDaemonManager(cfg)
    dstat = [
        {"role": s.role, "running": s.running, "healthy": s.healthy, "pid": s.pid}
        for s in dm.status()
    ]
    report = {
        "ok": bool(store_ok and llama_bin and emb_gguf and rer_gguf),
        "db_path": str(cfg.store_path),
        "store_path": str(cfg.store_path),
        "store": sc,
        "integrity": integ,
        "llama_server": llama_bin,
        "embed_model_gguf": str(emb_gguf) if emb_gguf else None,
        "rerank_model_gguf": str(rer_gguf) if rer_gguf else None,
        "daemons": dstat,
        # No notice when the store opened but its checks failed before counting documents.
        "migrate_notice": None if sc["opens"] and sc["documents"] is None else _migrate_notice(cfg, sc["documents"]),
    }
    if args.json_out:
        print(json.dumps(report, ensure_ascii=False, indent=2))
        return 0 if report["ok"] else 1

    if sc["error"] is not None:
        print(f"Store              : FAILED ({sc['error']})")
    else:
        print(f"Store              : OK ({cfg.store_path})")
        missing = sc["fts_missing"]
        fts = "OK" if not missing else f"MISSING {', '.join(missing)} (run `zapiski doctor --fix`)"
        if sc["fts_rebuilt"]:
            fts += " (rebuilt)"
        print(f"  FTS indexes      : {fts}")
        if sc["dim_ok"]:
            print(f"  Vector dim       : OK ({sc['vector_dim']})")
        elif sc["model_dim"] is None:
            print(f"  Vector dim       : UNKNOWN (store {sc['vector_dim']}; {sc['model_dim_error']})")
        else:
            print(
                f"  Vector dim       : MISMATCH (store holds {sc['vector_dim']}, "
                f"embedding model {cfg.embed_model} gives {sc['model_dim']})"
            )
        print(
            f"  Integrity        : {'OK' if integ.get('ok') else 'FAILED'} "
            f"(orphans: chunks={integ.get('orphan_chunks')} sections={integ.get('orphan_sections')})"
        )
    if report["migrate_notice"]:
        print(f"Notice             : {report['migrate_notice']}")
    print(f"llama-server       : {llama_bin or 'MISSING'}")
    print(f"Embed GGUF         : {emb_gguf or 'MISSING'}")
    print(f"Rerank GGUF        : {rer_gguf or 'MISSING'}")
    for d in dstat:
        print(f"Daemon ({d['role']})   : {'healthy' if d['healthy'] else ('running' if d['running'] else 'stopped')}")
    return 0 if report["ok"] else 1


def _cmd_cleanup(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    with _open_store(cfg) as store:
        before = store.size_bytes()
        store.optimize()
        after = store.size_bytes()
        integ = store.integrity()
    print(
        f"Optimized {cfg.store_path} ({before / 2**20:.2f} MB -> {after / 2**20:.2f} MB; "
        f"untagged versions older than 30 days pruned). "
        f"Orphans: {integ['orphan_chunks']} chunks, {integ['orphan_sections']} sections."
    )
    return 0


def _cmd_versions(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    with _open_store(cfg) as store:
        if args.restore is not None:
            with store.writing():
                try:
                    store.restore(args.restore)
                except ValueError as exc:
                    print(f"Error: {exc}", file=sys.stderr)
                    return 1
                # A version from before the FTS indexes existed brings back a `chunks` table
                # without them; rebuild them so search, doctor and `zapiski update` keep working.
                if set(lexical.INDEX_NAMES) - set(store.index_names()):
                    lexical.ensure_indexes(store)
            st = store.stats()
            print(
                f"Restored the store to version {args.restore}; recorded as new version {store.version()} "
                f"({st['documents']} docs, {st['chunks']} chunks, {st['embedded_chunks']} embedded)."
            )
            return 0
        rows = store.list_versions()
    if args.json_out:
        print(json.dumps(rows, ensure_ascii=False, indent=2))
        return 0
    print(f"{'version':>7}  {'timestamp':<19}  {'operation':<20}  tags")
    for r in rows:
        ts = datetime.fromtimestamp(r["timestamp"]).strftime("%Y-%m-%d %H:%M:%S")
        print(f"{r['version']:>7}  {ts:<19}  {r['op']:<20}  {', '.join(r['tags'])}")
    return 0


def _cmd_daemon(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    dm = LlamaDaemonManager(cfg)
    action = args.daemon_action
    roles = ("embed", "rerank") if not args.role else (args.role,)

    if action == "status":
        st = dm.status()
        if args.json_out:
            print(json.dumps([s.__dict__ for s in st], ensure_ascii=False, indent=2))
        else:
            for s in st:
                state = f"healthy (pid={s.pid})" if s.healthy else ("running" if s.running else "stopped")
                print(f"{s.role:<8} {state:<22} {s.socket}")
        return 0

    if action == "start":
        for r in roles:
            t0 = time.time()
            sock = dm.ensure_running(r)
            print(f"Started {r} daemon on {sock} ({time.time() - t0:.2f}s)")
        return 0

    if action == "stop":
        res = dm.stop(roles)
        for r, was_running in res.items():
            print(f"Stopped {r} daemon." if was_running else f"{r} daemon was not running.")
        return 0

    return 2


def _cmd_migrate(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    from .migrate import MigrationError, migrate_sqlite

    src = Path(args.from_path).expanduser() if args.from_path else cfg.db_path
    try:
        with _open_store(cfg) as store:
            rep = migrate_sqlite(src, store, cfg, force=args.force)
    except MigrationError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    if args.force:
        print(f"--force: removed {rep.removed_documents} document(s) from the store before writing.")
    print(
        f"Migrated {src} -> {cfg.store_path}: {rep.documents} documents, {rep.chunks} chunks, "
        f"{rep.vectors} vectors, {rep.aliases} aliases, {rep.sections} sections, {rep.bib_entries} bib entries "
        f"(previous state tagged {rep.tag})."
    )
    if rep.missing_vectors:
        print(f"{rep.missing_vectors} chunk(s) had no embedding and have no vector (run `zapiski embed`):", file=sys.stderr)
        for label in rep.missing_vector_chunks:
            print(f"  {label}", file=sys.stderr)
    if rep.bad_dim_vectors:
        print(f"{rep.bad_dim_vectors} embedding(s) were not 768-dimensional and were not copied (run `zapiski embed`):", file=sys.stderr)
        for label in rep.bad_dim_chunks:
            print(f"  {label}", file=sys.stderr)
    if rep.unconfigured_collections:
        print(
            "Warning: these migrated collections are not in the config: " + ", ".join(rep.unconfigured_collections),
            file=sys.stderr,
        )
    return 0


def _cmd_mcp(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    if args.http:
        print("Error: zapiski serves MCP over stdio only (`zapiski mcp`).", file=sys.stderr)
        return 2
    from .mcp_server import build_server

    build_server(cfg).run("stdio")
    return 0


def _zapiski_app_candidates() -> list[Path]:
    """Where the Zapiski desktop app is looked for, in order."""
    return [Path.home() / "Applications" / "Zapiski.app", Path("/Applications/Zapiski.app")]


def _cmd_edit(args: argparse.Namespace) -> int:
    """Open a folder in the desktop app's editor: `open -n -a Zapiski --args --edit <abs folder>`.

    `-n` starts a new app process even when Zapiski is running; that process hands the folder to the running app
    (Electron single-instance lock, `second-instance` event) and quits. Without `-n`, macOS only activates the
    running app and the folder is never delivered.
    """
    folder = Path(args.folder).expanduser().resolve()
    if not folder.is_dir():
        print(f"Error: not a folder: {folder}", file=sys.stderr)
        return 1
    if sys.platform != "darwin":
        print("Error: zapiski edit opens the macOS Zapiski app and only works on macOS.", file=sys.stderr)
        return 1
    candidates = _zapiski_app_candidates()
    if not any(c.is_dir() for c in candidates):
        looked = "\n  ".join(str(c) for c in candidates)
        print(f"Error: the Zapiski app is not installed. Looked for:\n  {looked}", file=sys.stderr)
        return 1
    cmd = ["open", "-n", "-a", "Zapiski", "--args", "--edit", str(folder)]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        print(f"Error: {' '.join(cmd)} failed (exit {res.returncode}):\n{res.stdout}{res.stderr}", file=sys.stderr)
        return 1
    return 0


def _cmd_serve(cfg: ZapiskiConfig, args: argparse.Namespace) -> int:
    from .server import serve

    serve(host="127.0.0.1", port=args.port)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="zapiski",
        description="Chunk-first, BibTeX-aware local literature & markdown hybrid search CLI.",
    )
    parser.add_argument("--version", action="version", version=f"zapiski {__version__}")
    parser.add_argument("--global", dest="force_global", action="store_true", help="Ignore project-local .zapiski/ and use global index")
    parser.add_argument("--index", dest="index_name", default=None, help="Named global index (default: index)")
    parser.add_argument("-q", "--quiet", action="store_true", help="Suppress progress/warnings on stderr")

    sub = parser.add_subparsers(dest="command")

    # search
    p_search = sub.add_parser("search", help="Fast chunk-level BM25 search with OCR trigram fallback")
    p_search.add_argument("query", nargs="+", help="Search query")
    _add_search_flags(p_search, with_structured=False)

    # vsearch
    p_vsearch = sub.add_parser("vsearch", help="Semantic vector search via warm Metal embedder")
    p_vsearch.add_argument("query", nargs="+", help="Semantic query")
    _add_search_flags(p_vsearch, with_structured=False)

    # query
    p_query = sub.add_parser("query", help="Hybrid BM25 + trigram + vector + Qwen3 rerank search")
    p_query.add_argument("query", nargs="*", help="Query string (or legacy multi-line intent:/lex:/vec: DSL)")
    _add_search_flags(p_query, with_structured=True)

    # get
    p_get = sub.add_parser("get", help="Retrieve a passage by #docid, citekey, zapiski:// (or legacy qmd://) URI, or path")
    p_get.add_argument("target", help="Target (#docid:start:count, citekey:start-end, zapiski://col/path, etc.)")
    p_get.add_argument("-c", "--collection", action="append", help="Restrict lookup to collection")
    p_get.add_argument("--from", dest="from_line", type=int, default=None, help="Start line (1-based)")
    p_get.add_argument("-l", "--lines", type=int, default=None, help="Max lines to return")
    p_get.add_argument("--full", action="store_true", help="Return entire document")
    p_get.add_argument("--full-path", action="store_true", help="Print on-disk filesystem path in header")
    p_get.add_argument("--line-numbers", action="store_true", default=True, help="Prefix output lines with line numbers (default)")
    p_get.add_argument("--no-line-numbers", action="store_true", default=False, help="Omit line numbers")
    p_get.add_argument("--json", dest="json_out", action="store_true", help="Output JSON")

    # multi-get
    p_mget = sub.add_parser("multi-get", help="Retrieve multiple documents by glob or comma-separated list")
    p_mget.add_argument("pattern", help="Glob pattern or comma-separated targets")
    p_mget.add_argument("-l", "--lines", type=int, default=None, help="Max lines per document (notes what was left out)")
    p_mget.add_argument(
        "--max-bytes", type=int, default=None, help="Skip documents larger than this, with a notice (default: no limit)"
    )
    p_mget.add_argument("--format", choices=["cli", "json", "md", "xml", "files"], default=None)
    p_mget.add_argument("--no-line-numbers", action="store_true", help="Omit line numbers")
    p_mget.add_argument("--full-path", action="store_true", help="Show on-disk paths instead of zapiski:// URIs")
    p_mget.add_argument("--json", dest="json_out", action="store_true", help="Output JSON")

    # ls
    p_ls = sub.add_parser("ls", help="List collections or indexed documents")
    p_ls.add_argument("path", nargs="?", help="Optional collection or collection/prefix")
    p_ls.add_argument("--json", dest="json_out", action="store_true", help="Output JSON")

    # init
    p_init = sub.add_parser("init", help="Initialize a project-local .zapiski/ index in the current directory")
    p_init.add_argument("path", nargs="?", default=".", help="Project root (default: .)")
    p_init.add_argument("--dir", help="Collection directory to index (default: project root)")
    p_init.add_argument("--name", help="Collection name")

    # update / sync
    for cmd_name in ("update", "sync"):
        p_upd = sub.add_parser(cmd_name, help="Incrementally scan files (.md + standalone .pdf) and link refs.bib")
        p_upd.add_argument("-c", "--collection", action="append", help="Only sync specified collection(s)")
        p_upd.add_argument("-f", "--force", action="store_true", help="Re-parse all files even if unchanged")
        p_upd.add_argument("--embed", action="store_true", help="Also embed any new/updated chunks after sync")
        p_upd.add_argument("--pull", action="store_true", help="(Accepted for compatibility)")
        p_upd.add_argument("--json", dest="json_out", action="store_true", help="Output JSON")

    # meta
    p_meta = sub.add_parser("meta", help="Resolve clean paper names (bib, Crossref, arXiv, OpenAlex) or set one by hand")
    p_meta.add_argument("--refresh", action="store_true", help="Resolve every document again (manual overrides are kept)")
    p_meta.add_argument("--doc", default=None, metavar="REF", help="Only this document (#docid, citekey, zapiski:// URI or path)")
    p_meta.add_argument("--set", dest="set_ref", default=None, metavar="REF", help="Record a manual override for REF (kept by --refresh and update; `migrate --force` rebuilds the store and drops it)")
    p_meta.add_argument("assignments", nargs="*", metavar="key=value", help='With --set: title=… creators="A; B" year=… container=… doi=… arxiv=…')
    p_meta.add_argument("--json", dest="json_out", action="store_true", help="Output JSON")

    # embed
    p_emb = sub.add_parser("embed", help="Embed missing chunks using warm Metal llama-server")
    p_emb.add_argument("-c", "--collection", action="append", help="Only embed specified collection(s)")
    p_emb.add_argument("-f", "--force", action="store_true", help="Re-embed all chunks")
    p_emb.add_argument("--json", dest="json_out", action="store_true", help="Output JSON")

    # collection
    p_col = sub.add_parser("collection", help="Manage indexed collections")
    col_sub = p_col.add_subparsers(dest="col_action", required=True)
    col_sub.add_parser("list", help="List configured collections")
    p_cshow = col_sub.add_parser("show", help="Show collection details")
    p_cshow.add_argument("name")
    p_cadd = col_sub.add_parser("add", help="Add a directory as a collection")
    p_cadd.add_argument("path")
    p_cadd.add_argument("--name")
    p_cadd.add_argument("--mask", default="**/*.md")
    p_cadd.add_argument("--bib", help="Explicit path to BibTeX .bib file")
    p_cadd.add_argument("--no-pdf", action="store_true", help="Disable standalone PDF ingestion")
    p_crm = col_sub.add_parser("remove", help="Remove a collection and its indexed chunks")
    p_crm.add_argument("name")
    p_cren = col_sub.add_parser("rename", help="Rename a collection")
    p_cren.add_argument("old_name")
    p_cren.add_argument("new_name")

    # context
    p_ctx = sub.add_parser("context", help="Manage collection context descriptions")
    ctx_sub = p_ctx.add_subparsers(dest="ctx_action", required=True)
    ctx_sub.add_parser("list", help="List contexts")
    p_ctx_add = ctx_sub.add_parser("add", help="Set context for / or zapiski://col/[prefix]")
    p_ctx_add.add_argument("target")
    p_ctx_add.add_argument("description")
    p_ctx_rm = ctx_sub.add_parser("rm", help="Remove context")
    p_ctx_rm.add_argument("target")

    # status / doctor / cleanup
    p_stat = sub.add_parser("status", help="Show index stats, health, and warm daemon status")
    p_stat.add_argument("--json", dest="json_out", action="store_true")

    p_doc = sub.add_parser(
        "doctor", help="Check the store, its full-text indexes, vector dimension, GGUF models, and llama-server"
    )
    p_doc.add_argument("--fix", action="store_true", help="Rebuild missing full-text indexes")
    p_doc.add_argument("--json", dest="json_out", action="store_true")

    sub.add_parser("cleanup", help="Compact the store and prune untagged versions older than 30 days")

    # versions
    p_ver = sub.add_parser("versions", help="List store versions (version, time, operation, tags) or restore one")
    p_ver.add_argument("--restore", type=int, default=None, metavar="N", help="Restore the store to version N")
    p_ver.add_argument("--json", dest="json_out", action="store_true", help="Output JSON")

    # migrate
    p_mig = sub.add_parser("migrate", help="Move a legacy index-v2.sqlite into the LanceDB store (no re-embedding)")
    p_mig.add_argument("--from", dest="from_path", default=None, help="Legacy SQLite index (default: the configured db_path)")
    p_mig.add_argument("-f", "--force", action="store_true", help="Replace the store's existing documents (tagged first)")

    # daemon
    p_dm = sub.add_parser("daemon", help="Manage warm Metal llama-server Unix-socket daemons")
    p_dm.add_argument("daemon_action", choices=["status", "start", "stop"])
    p_dm.add_argument("--role", choices=["embed", "rerank"], default=None)
    p_dm.add_argument("--json", dest="json_out", action="store_true")

    # mcp
    p_mcp = sub.add_parser("mcp", help="Serve this index over MCP (stdio) with the same tool names as upstream QMD")
    p_mcp.add_argument("--http", action="store_true", help="(Not supported; stdio only)")
    p_mcp.add_argument("--port", type=int, default=None, help="(Not supported; stdio only)")

    # serve (desktop app / browser UI)
    p_srv = sub.add_parser("serve", help="Serve the Zapiski app and its local API on 127.0.0.1")
    p_srv.add_argument("--port", type=int, default=7700, help="Port (0 picks a free one and prints it)")

    # edit (desktop editor)
    p_edit = sub.add_parser("edit", help="Open a folder in the Zapiski desktop editor (macOS)")
    p_edit.add_argument("folder", nargs="?", default=".", help="Folder to open (default: .)")

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    parser = build_parser()
    args = parser.parse_args(raw_argv)
    if not args.command:
        parser.print_help()
        return 0

    if args.command == "init":
        return _cmd_init(args)
    if args.command == "edit":
        return _cmd_edit(args)

    cfg = load_config(force_global=args.force_global, index_name=args.index_name)

    dispatch = {
        "search": _cmd_search,
        "vsearch": _cmd_vsearch,
        "query": _cmd_query,
        "get": _cmd_get,
        "multi-get": _cmd_multi_get,
        "ls": _cmd_ls,
        "update": _cmd_update,
        "sync": _cmd_update,
        "embed": _cmd_embed,
        "meta": _cmd_meta,
        "collection": _cmd_collection,
        "context": _cmd_context,
        "status": _cmd_status,
        "doctor": _cmd_doctor,
        "cleanup": _cmd_cleanup,
        "versions": _cmd_versions,
        "migrate": _cmd_migrate,
        "daemon": _cmd_daemon,
        "mcp": _cmd_mcp,
        "serve": _cmd_serve,
    }
    fn = dispatch.get(args.command)
    if fn is None:
        parser.print_help()
        return 2
    return fn(cfg, args)


if __name__ == "__main__":
    raise SystemExit(main())
