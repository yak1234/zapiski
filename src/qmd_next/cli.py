"""Clean, ergonomic, QMD-compatible CLI with strict stdout/stderr separation."""

from __future__ import annotations

import argparse
import csv
import fnmatch
import io
import json
import os
import shutil
import sys
import time
from pathlib import Path
from typing import Sequence

from . import __version__
from .config import (
    CollectionConfig,
    QmdConfig,
    infer_default_collections,
    load_config,
    resolve_gguf_path,
    save_config,
)
from .daemon import DaemonError, LlamaDaemonManager
from .db import check_integrity, connect, delete_document, rebuild_fts, stats
from .indexer import embed_missing, sync_all
from .query_parser import parse_structured_query
from .search import (
    SearchFilters,
    SearchHit,
    get_document_passage,
    search_bm25,
    search_hybrid,
    search_vector,
)


def _format_anchor(hit: SearchHit) -> str:
    parts: list[str] = []
    if hit.citekey:
        parts.append(hit.citekey)
    parts.append(hit.title)
    if hit.page is not None:
        parts.append(f"p. {hit.page}")
    parts.append(f"L{hit.line_start}-{hit.line_end}")
    return " | ".join(parts)


def _render_hits(hits: list[SearchHit], fmt: str, *, full_chunk: bool = False) -> str:
    if fmt == "json":
        return json.dumps([h.to_json_dict() for h in hits], ensure_ascii=False, indent=2)

    if fmt == "jsonl":
        return "\n".join(json.dumps(h.to_json_dict(), ensure_ascii=False) for h in hits)

    if fmt == "files":
        lines = []
        for h in hits:
            ck = f"\t{h.citekey}" if h.citekey else ""
            lines.append(f"{h.docid}\t{h.score:.3f}\t{h.file}:{h.line}\t[{h.kind}]{ck}")
        return "\n".join(lines)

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
            blocks.append(
                f"### {idx}. [{h.score:.2f}] {_format_anchor(h)}\n"
                f"`{h.file}:{h.line}` ({h.docid}, `{h.kind}`){sec}\n\n"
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
        meta = f"   {sec_part}[{h.kind}]  {h.docid}  {h.file}:{h.line}"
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


def _build_filters(cfg: QmdConfig, args: argparse.Namespace) -> SearchFilters:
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
    p.add_argument("--format", choices=["compact", "json", "jsonl", "files", "md", "csv"], default=None)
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


def _cmd_search(cfg: QmdConfig, args: argparse.Namespace) -> int:
    query = " ".join(args.query).strip()
    if not query:
        print("Error: search requires a non-empty query.", file=sys.stderr)
        return 2
    con = connect(cfg.db_path)
    try:
        filters = _build_filters(cfg, args)
        hits = search_bm25(con, cfg, query, filters, limit=args.limit)
        print(_render_hits(hits, _resolve_format(args), full_chunk=args.full))
        return 0
    finally:
        con.close()


def _cmd_vsearch(cfg: QmdConfig, args: argparse.Namespace) -> int:
    query = " ".join(args.query).strip()
    if not query:
        print("Error: vsearch requires a non-empty query.", file=sys.stderr)
        return 2
    con = connect(cfg.db_path)
    try:
        filters = _build_filters(cfg, args)
        hits = search_vector(con, cfg, query, filters, limit=args.limit)
        print(_render_hits(hits, _resolve_format(args), full_chunk=args.full))
        return 0
    except DaemonError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    finally:
        con.close()


def _cmd_query(cfg: QmdConfig, args: argparse.Namespace) -> int:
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

    con = connect(cfg.db_path)
    try:
        filters = _build_filters(cfg, args)
        mode = args.mode
        if mode == "bm25":
            hits = search_bm25(con, cfg, sq.lex_queries[0] if sq.lex_queries else sq.raw, filters, limit=args.limit)
        elif mode == "fuzzy":
            filters.fuzzy = True
            hits = search_bm25(con, cfg, sq.lex_queries[0] if sq.lex_queries else sq.raw, filters, limit=args.limit)
        elif mode == "vec":
            hits = search_vector(con, cfg, sq.vec_queries[0] if sq.vec_queries else sq.raw, filters, limit=args.limit)
        else:
            hits = search_hybrid(con, cfg, sq, filters, limit=args.limit)
        print(_render_hits(hits, _resolve_format(args), full_chunk=args.full))
        return 0
    except DaemonError as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 2
    finally:
        con.close()


def _cmd_get(cfg: QmdConfig, args: argparse.Namespace) -> int:
    con = connect(cfg.db_path)
    try:
        cols = infer_default_collections(cfg, args.collection) if args.collection else None
        res = get_document_passage(
            con,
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
        con.close()


def _cmd_multi_get(cfg: QmdConfig, args: argparse.Namespace) -> int:
    con = connect(cfg.db_path)
    try:
        pattern = args.pattern.strip()
        targets: list[str] = []
        if "," in pattern and not any(ch in pattern for ch in "*?[]"):
            targets = [t.strip() for t in pattern.split(",") if t.strip()]
        else:
            rows = con.execute("SELECT collection, rel_path, docid_short FROM documents ORDER BY collection, rel_path").fetchall()
            for r in rows:
                full_p = f"{r['collection']}/{r['rel_path']}"
                if fnmatch.fnmatch(r["rel_path"], pattern) or fnmatch.fnmatch(full_p, pattern):
                    targets.append(f"qmd://{full_p}")

        if not targets:
            print("No matching documents.", file=sys.stderr)
            return 1

        out_items = []
        for tgt in targets:
            res = get_document_passage(con, cfg, tgt, max_lines=args.lines, full=(args.lines is None))
            if res is None:
                continue
            if args.json_out:
                out_items.append(
                    {
                        "docid": res.docid,
                        "file": res.file,
                        "title": res.title,
                        "citekey": res.citekey,
                        "text": res.text,
                    }
                )
            else:
                out_items.append(f"=== {res.file} ({res.docid}) ===\n{res.text}")

        if args.json_out:
            print(json.dumps(out_items, ensure_ascii=False, indent=2))
        else:
            print("\n\n".join(out_items))
        return 0
    finally:
        con.close()


def _cmd_ls(cfg: QmdConfig, args: argparse.Namespace) -> int:
    con = connect(cfg.db_path)
    try:
        target = (args.path or "").strip()
        if not target:
            st = stats(con)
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

        if target.startswith("qmd://"):
            target = target[len("qmd://") :]
        if "/" in target:
            col_name, prefix = target.split("/", 1)
        else:
            col_name, prefix = target, ""

        rows = con.execute(
            """
            SELECT d.docid_short, d.rel_path, d.title, d.citekey, d.source_type, d.line_count,
                   COUNT(c.chunk_id) AS chunks
            FROM documents d
            LEFT JOIN chunks c ON c.doc_id = d.doc_id
            WHERE d.collection = ?
            GROUP BY d.doc_id
            ORDER BY d.rel_path
            """,
            (col_name,),
        ).fetchall()

        filtered = [r for r in rows if not prefix or r["rel_path"].startswith(prefix)]
        if args.json_out:
            print(json.dumps([dict(r) for r in filtered], ensure_ascii=False, indent=2))
            return 0
        for r in filtered:
            ck = f"[{r['citekey']}]" if r["citekey"] else ""
            print(
                f"{r['docid_short']}  {r['source_type']:<3}  {r['line_count']:>6}L  "
                f"{r['chunks']:>4}ch  {ck:<28}  qmd://{col_name}/{r['rel_path']}"
            )
        return 0
    finally:
        con.close()


def _cmd_update(cfg: QmdConfig, args: argparse.Namespace) -> int:
    con = connect(cfg.db_path)
    try:
        cols = args.collection or None
        reports = sync_all(con, cfg, collections=cols, force=args.force, quiet=args.quiet)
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
            emb_rep = embed_missing(con, cfg, collections=cols, force=False, quiet=args.quiet)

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
        con.close()


def _cmd_embed(cfg: QmdConfig, args: argparse.Namespace) -> int:
    con = connect(cfg.db_path)
    try:
        rep = embed_missing(con, cfg, collections=args.collection or None, force=args.force, quiet=args.quiet)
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
        con.close()


def _cmd_collection(cfg: QmdConfig, args: argparse.Namespace) -> int:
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
        del cfg.collections[args.name]
        save_config(cfg)
        con = connect(cfg.db_path)
        try:
            doc_ids = [r["doc_id"] for r in con.execute("SELECT doc_id FROM documents WHERE collection = ?", (args.name,)).fetchall()]
            with con:
                for did in doc_ids:
                    delete_document(con, did)
                con.execute("DELETE FROM bib_entries WHERE collection = ?", (args.name,))
        finally:
            con.close()
        print(f"Removed collection '{args.name}' and {len(doc_ids)} indexed documents.")
        return 0

    if sub == "rename":
        if args.old_name not in cfg.collections:
            print(f"Collection not found: {args.old_name}", file=sys.stderr)
            return 1
        col = cfg.collections.pop(args.old_name)
        col.name = args.new_name
        cfg.collections[args.new_name] = col
        save_config(cfg)
        con = connect(cfg.db_path)
        try:
            with con:
                con.execute("UPDATE documents SET collection = ? WHERE collection = ?", (args.new_name, args.old_name))
                con.execute("UPDATE bib_entries SET collection = ? WHERE collection = ?", (args.new_name, args.old_name))
        finally:
            con.close()
        print(f"Renamed collection '{args.old_name}' -> '{args.new_name}'.")
        return 0

    return 2


def _cmd_context(cfg: QmdConfig, args: argparse.Namespace) -> int:
    sub = args.ctx_action
    if sub == "list":
        if cfg.global_context:
            print(f"/  {cfg.global_context}")
        for name, col in sorted(cfg.collections.items()):
            for prefix, text in sorted(col.context.items()):
                uri = f"qmd://{name}/{prefix.lstrip('/')}" if prefix else f"qmd://{name}/"
                print(f"{uri}  {text}")
        return 0

    target = args.target
    if sub == "add":
        if target in ("/", "global"):
            cfg.global_context = args.description
        elif target.startswith("qmd://"):
            rest = target[len("qmd://") :]
            col_name, _, prefix = rest.partition("/")
            col = cfg.collections.get(col_name)
            if not col:
                print(f"Collection not found: {col_name}", file=sys.stderr)
                return 1
            col.context[prefix.strip("/")] = args.description
        else:
            print("Target must be `/` or `qmd://<collection>/[prefix]`.", file=sys.stderr)
            return 2
        save_config(cfg)
        print(f"Saved context for {target}.")
        return 0

    if sub == "rm":
        if target in ("/", "global"):
            cfg.global_context = ""
        elif target.startswith("qmd://"):
            rest = target[len("qmd://") :]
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
    qmd_dir = root / ".qmd"
    qmd_dir.mkdir(parents=True, exist_ok=True)
    col_dir = Path(args.dir).expanduser().resolve() if args.dir else root
    col_name = args.name or col_dir.name
    cfg = load_config(cwd=root)
    cfg.config_path = qmd_dir / "config.yml"
    cfg.db_path = qmd_dir / "index.sqlite"
    cfg.collections[col_name] = CollectionConfig(name=col_name, path=col_dir)
    save_config(cfg)
    con = connect(cfg.db_path)
    con.close()
    print(f"Initialized project-local QMD index at {qmd_dir} (collection '{col_name}' -> {col_dir}).")
    return 0


def _cmd_status(cfg: QmdConfig, args: argparse.Namespace) -> int:
    con = connect(cfg.db_path)
    try:
        st = stats(con)
        integ = check_integrity(con)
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
            "db_path": str(cfg.db_path),
            "db_size_mb": round(cfg.db_path.stat().st_size / (1024 * 1024), 2) if cfg.db_path.exists() else 0.0,
            "stats": st,
            "integrity_ok": integ["ok"],
            "orphans": {
                "chunks": integ["orphan_chunks"],
                "embeddings": integ["orphan_embeddings"],
                "sections": integ["orphan_sections"],
            },
            "daemons": dstat,
        }
        if args.json_out:
            print(json.dumps(out, ensure_ascii=False, indent=2))
            return 0

        print(f"qmd-next v{__version__} ({out['scope']})")
        print(f"  Config : {cfg.config_path}")
        print(f"  Index  : {cfg.db_path} ({out['db_size_mb']} MB)")
        print(
            f"  Totals : {st['documents']} docs, {st['chunks']} chunks "
            f"({st['embedded_chunks']} embedded, {st['unembedded_chunks']} pending), "
            f"{st['linked_citekeys']} BibTeX-linked"
        )
        print(f"  Kinds  : {st['by_kind']}")
        print(
            f"  Health : {'OK' if integ['ok'] else 'NEEDS REPAIR'} "
            f"(orphans: {integ['orphan_chunks']} chunks / {integ['orphan_embeddings']} embeddings)"
        )
        for d in dstat:
            state = f"warm (pid {d['pid']})" if d["healthy"] else ("starting/unhealthy" if d["running"] else "idle")
            print(f"  Daemon : {d['role']:<7} {state}")
        return 0
    finally:
        con.close()


def _cmd_doctor(cfg: QmdConfig, args: argparse.Namespace) -> int:
    con = connect(cfg.db_path)
    try:
        integ = check_integrity(con)
        if args.fix and not integ["fts_ok"]:
            rebuild_fts(con)
            integ = check_integrity(con)
        llama_bin = shutil.which("llama-server")
        emb_gguf = resolve_gguf_path(cfg.embed_model, cfg.models_dir)
        rer_gguf = resolve_gguf_path(cfg.rerank_model, cfg.models_dir)
        dm = LlamaDaemonManager(cfg)
        dstat = [
            {"role": s.role, "running": s.running, "healthy": s.healthy, "pid": s.pid}
            for s in dm.status()
        ]
        report = {
            "ok": bool(integ["ok"] and llama_bin and emb_gguf and rer_gguf),
            "db_path": str(cfg.db_path),
            "integrity": integ,
            "llama_server": llama_bin,
            "embed_model_gguf": str(emb_gguf) if emb_gguf else None,
            "rerank_model_gguf": str(rer_gguf) if rer_gguf else None,
            "daemons": dstat,
        }
        if args.json_out:
            print(json.dumps(report, ensure_ascii=False, indent=2))
        else:
            print(f"Database integrity : {'OK' if integ['ok'] else 'FAILED'} ({cfg.db_path})")
            print(f"  FTS5 check       : {'OK' if integ['fts_ok'] else integ['fts_error']}")
            print(f"  Orphans          : chunks={integ['orphan_chunks']} embeddings={integ['orphan_embeddings']} sections={integ['orphan_sections']}")
            print(f"llama-server       : {llama_bin or 'MISSING'}")
            print(f"Embed GGUF         : {emb_gguf or 'MISSING'}")
            print(f"Rerank GGUF        : {rer_gguf or 'MISSING'}")
            for d in dstat:
                print(f"Daemon ({d['role']})   : {'healthy' if d['healthy'] else ('running' if d['running'] else 'stopped')}")
        return 0 if report["ok"] else 1
    finally:
        con.close()


def _cmd_cleanup(cfg: QmdConfig, args: argparse.Namespace) -> int:
    con = connect(cfg.db_path)
    try:
        con.execute("PRAGMA optimize;")
        con.execute("VACUUM;")
        integ = check_integrity(con)
        print(
            f"Cleaned and vacuumed {cfg.db_path}. "
            f"Orphans: {integ['orphan_chunks']} chunks, {integ['orphan_embeddings']} embeddings."
        )
        return 0
    finally:
        con.close()


def _cmd_daemon(cfg: QmdConfig, args: argparse.Namespace) -> int:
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


def _cmd_mcp_passthrough(extra_args: list[str]) -> int:
    upstream = Path("/opt/homebrew/bin/qmd")
    if upstream.exists():
        os.execv(str(upstream), [str(upstream), "mcp", *extra_args])
    print("Error: upstream /opt/homebrew/bin/qmd not found for `mcp` passthrough.", file=sys.stderr)
    return 2


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="qmd",
        description="Chunk-first, BibTeX-aware local literature & markdown hybrid search CLI.",
    )
    parser.add_argument("--version", action="version", version=f"qmd-next {__version__}")
    parser.add_argument("--global", dest="force_global", action="store_true", help="Ignore project-local .qmd/ and use global index")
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
    p_get = sub.add_parser("get", help="Retrieve a passage by #docid, citekey, qmd:// URI, or path")
    p_get.add_argument("target", help="Target (#docid:start:count, citekey:start-end, qmd://col/path, etc.)")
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
    p_mget.add_argument("-l", "--lines", type=int, default=None, help="Max lines per document")
    p_mget.add_argument("--json", dest="json_out", action="store_true", help="Output JSON")

    # ls
    p_ls = sub.add_parser("ls", help="List collections or indexed documents")
    p_ls.add_argument("path", nargs="?", help="Optional collection or collection/prefix")
    p_ls.add_argument("--json", dest="json_out", action="store_true", help="Output JSON")

    # init
    p_init = sub.add_parser("init", help="Initialize a project-local .qmd/ index in the current directory")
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
    p_ctx_add = ctx_sub.add_parser("add", help="Set context for / or qmd://col/[prefix]")
    p_ctx_add.add_argument("target")
    p_ctx_add.add_argument("description")
    p_ctx_rm = ctx_sub.add_parser("rm", help="Remove context")
    p_ctx_rm.add_argument("target")

    # status / doctor / cleanup
    p_stat = sub.add_parser("status", help="Show index stats, health, and warm daemon status")
    p_stat.add_argument("--json", dest="json_out", action="store_true")

    p_doc = sub.add_parser("doctor", help="Check DB integrity, FTS5 indexes, GGUF models, and llama-server")
    p_doc.add_argument("--fix", action="store_true", help="Rebuild FTS5 indexes if integrity check fails")
    p_doc.add_argument("--json", dest="json_out", action="store_true")

    sub.add_parser("cleanup", help="Optimize and VACUUM SQLite database")

    # daemon
    p_dm = sub.add_parser("daemon", help="Manage warm Metal llama-server Unix-socket daemons")
    p_dm.add_argument("daemon_action", choices=["status", "start", "stop"])
    p_dm.add_argument("--role", choices=["embed", "rerank"], default=None)
    p_dm.add_argument("--json", dest="json_out", action="store_true")

    return parser


def main(argv: Sequence[str] | None = None) -> int:
    raw_argv = list(sys.argv[1:] if argv is None else argv)
    if raw_argv and raw_argv[0] == "mcp":
        return _cmd_mcp_passthrough(raw_argv[1:])

    parser = build_parser()
    args = parser.parse_args(raw_argv)
    if not args.command:
        parser.print_help()
        return 0

    if args.command == "init":
        return _cmd_init(args)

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
        "collection": _cmd_collection,
        "context": _cmd_context,
        "status": _cmd_status,
        "doctor": _cmd_doctor,
        "cleanup": _cmd_cleanup,
        "daemon": _cmd_daemon,
    }
    fn = dispatch.get(args.command)
    if fn is None:
        parser.print_help()
        return 2
    return fn(cfg, args)


if __name__ == "__main__":
    raise SystemExit(main())
