"""Local HTTP API and web UI for the zapiski index. Served by `zapiski serve`; the Electron app in `desktop/` opens it.

Binds to 127.0.0.1 only. The app keeps one long-lived LanceDB `Store` per store path for the whole process:
requests read through it (it reads with zero consistency lag, so writes by the CLI show up at once), and
indexing jobs write through it (its write lock is re-entrant in this process and exclusive across processes).
Indexing (update / embed) runs as one background job at a time, with progress that the UI polls.
"""

from __future__ import annotations

import json
import re
import threading
import time
import traceback
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Callable

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Mount, Route
from starlette.staticfiles import StaticFiles

from . import __version__, consensus, model_settings, nlp, readwise
from .bibtex import MetadataMissing, bibtex_for
from .config import CollectionConfig, ZapiskiConfig, load_config, save_config
from .daemon import DaemonError, LlamaDaemonManager
from .indexer import embed_missing, sync_all
from .metadata import DISPLAY_COLUMNS, display_label, meta_dict
from .newspapers import newspapers
from .corpora import endpoint as corpora
from .query_parser import parse_structured_query
from .search import SearchFilters, SearchHit, get_document_passage, search_bm25, search_hybrid, search_vector
from .store import Store

UI_DIR = Path(__file__).parent / "ui"
KINDS = ("body", "footnote", "frontmatter", "bibliography", "index")


class StorePool:
    """One open Store per store path, kept for the life of the process."""

    def __init__(self) -> None:
        self._stores: dict[Path, Store] = {}
        self._lock = threading.Lock()

    def get(self, cfg: ZapiskiConfig) -> Store:
        path = Path(cfg.store_path)
        with self._lock:
            store = self._stores.get(path)
            if store is None:
                store = Store.open(path)
                self._stores[path] = store
            return store


def _err(status: int, msg: str) -> JSONResponse:
    return JSONResponse({"error": msg}, status_code=status)


def _hit_json(h: SearchHit) -> dict[str, Any]:
    return {
        "docid": h.docid,
        "collection": h.collection,
        "rel_path": h.rel_path,
        "abs_path": h.abs_path,
        "title": h.title,
        "citekey": h.citekey,
        "authors": h.authors,
        "year": h.year,
        "section": h.section,
        "kind": h.kind,
        "page": h.page,
        "line": h.line,
        "line_start": h.line_start,
        "line_end": h.line_end,
        "score": round(float(h.score), 4),
        "snippet": h.snippet,
        "scores": {k: round(float(v), 4) for k, v in (h.scores or {}).items()},
        "label": h.label,
        "meta": h.meta,
    }


@dataclass
class Job:
    id: str
    action: str
    collection: str | None
    state: str = "running"  # running | done | error
    done: int = 0
    total: int = 0
    message: str = ""
    result: dict[str, Any] = field(default_factory=dict)
    started: float = field(default_factory=time.time)
    finished: float | None = None


class JobRunner:
    """Runs one indexing job at a time on a worker thread."""

    def __init__(self) -> None:
        self.jobs: dict[str, Job] = {}
        self._lock = threading.Lock()

    def busy(self) -> Job | None:
        return next((j for j in self.jobs.values() if j.state == "running"), None)

    def start(
        self, cfg_loader, store_for: Callable[[ZapiskiConfig], Store], action: str, collection: str | None, force: bool
    ) -> Job:
        with self._lock:
            if self.busy():
                raise RuntimeError("Another indexing job is running.")
            job = Job(id=uuid.uuid4().hex[:12], action=action, collection=collection)
            self.jobs[job.id] = job
        threading.Thread(target=self._run, args=(job, cfg_loader, store_for, force), daemon=True).start()
        return job

    def _run(self, job: Job, cfg_loader, store_for: Callable[[ZapiskiConfig], Store], force: bool) -> None:
        try:
            cfg: ZapiskiConfig = cfg_loader()
            cols = [job.collection] if job.collection else None
            store = store_for(cfg)
            if job.action in ("update", "add"):
                job.message = "Scanning and parsing files"
                reports = sync_all(store, cfg, collections=cols, force=force, quiet=True)
                job.result["sync"] = [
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
            if job.action in ("embed", "add"):
                job.message = "Embedding chunks"

                def progress(done: int, total: int) -> None:
                    job.done, job.total = done, total

                rep = embed_missing(store, cfg, collections=cols, force=force and job.action == "embed", quiet=True, progress=progress)
                if job.total == 0:
                    job.done = job.total = rep.embedded
                job.result["embed"] = {
                    "embedded": rep.embedded,
                    "model": rep.model,
                    "elapsed_sec": round(rep.elapsed_sec, 2),
                }
            job.state = "done"
            job.message = "Finished"
        except DaemonError as exc:
            job.state, job.message = "error", str(exc)
        except Exception as exc:  # report, never swallow
            job.state, job.message = "error", f"{type(exc).__name__}: {exc}"
            job.result["traceback"] = traceback.format_exc()
        finally:
            job.finished = time.time()


def build_app(cfg: ZapiskiConfig | None = None) -> Starlette:
    """`cfg` is used for tests; otherwise the config is re-read on each request so CLI edits show up."""
    fixed_cfg = cfg
    runner = JobRunner()
    stores = StorePool()

    def current_cfg() -> ZapiskiConfig:
        return load_config() if fixed_cfg is None else _reload(fixed_cfg)

    async def analysis(request: Request) -> JSONResponse:
        from starlette.concurrency import run_in_threadpool

        if request.headers.get("content-type", "").split(";")[0] != "application/json":
            return _err(400, "Expected JSON.")
        try:
            body = await request.json()
            store = stores.get(current_cfg()) if body.get("source") == "literature" else None
            plan = await run_in_threadpool(nlp.prepare, body, store)
            result = await nlp.run(request, plan)
            return JSONResponse(result, status_code=400 if "error" in result else 200)
        except (LookupError, ValueError, AttributeError, TypeError, RuntimeError, OSError) as exc:
            return _err(400, str(exc))

    async def status(request: Request) -> JSONResponse:
        cfg = current_cfg()
        store = stores.get(cfg)
        st = store.stats()
        integ = store.integrity()
        daemons = [{"role": s.role, "healthy": s.healthy, "running": s.running} for s in LlamaDaemonManager(cfg).status()]
        return JSONResponse(
            {
                "version": __version__,
                "db_path": str(cfg.store_path),
                "db_size_mb": round(store.size_bytes() / 2**20, 2),
                "documents": st["documents"],
                "chunks": st["chunks"],
                "embedded": st["embedded_chunks"],
                "pending": st["unembedded_chunks"],
                "linked_citekeys": st["linked_citekeys"],
                "by_kind": st["by_kind"],
                "integrity_ok": bool(integ["ok"]),
                "orphans": {"chunks": integ["orphan_chunks"], "embeddings": integ["orphan_embeddings"]},
                "embed_model": cfg.embed_model,
                "rerank_model": cfg.rerank_model,
                "daemons": daemons,
                "job": asdict(runner.busy()) if runner.busy() else None,
            }
        )

    async def collections(request: Request) -> JSONResponse:
        cfg = current_cfg()
        if request.method == "POST":
            return _add_collection(cfg, await request.json())
        store = stores.get(cfg)
        per = {r["collection"]: r for r in store.stats()["collections"]}
        cited: dict[str, int] = {}
        for d in store.documents(columns=["citekey"]):
            if d["citekey"] is not None:
                cited[d["collection"]] = cited.get(d["collection"], 0) + 1
        out = []
        for name, col in sorted(cfg.collections.items()):
            row = per.get(name)
            files = {"md": 0, "pdf": 0}
            if col.path.is_dir():
                files["md"] = sum(1 for _ in col.path.glob(col.pattern))
                files["pdf"] = sum(1 for _ in col.path.rglob("*.pdf"))
            out.append(
                {
                    "name": name,
                    "path": str(col.path),
                    "pattern": col.pattern,
                    "bib": str(col.bib_path) if col.bib_path else None,
                    "context": col.context.get("", ""),
                    "docs": row["docs"] if row else 0,
                    "chunks": row["chunks"] if row else 0,
                    "embedded": row["embedded"] if row else 0,
                    "with_citekey": cited.get(name, 0),
                    "files": files,
                    "exists": col.path.is_dir(),
                }
            )
        return JSONResponse(out)

    def _add_collection(cfg: ZapiskiConfig, body: dict[str, Any]) -> JSONResponse:
        raw = (body.get("path") or "").strip()
        if not raw:
            return _err(400, "path is required")
        p = Path(raw).expanduser().resolve()
        if not p.is_dir():
            return _err(400, f"Not a folder: {p}")
        name = (body.get("name") or p.name).strip()
        if name in cfg.collections:
            return _err(409, f"A collection named '{name}' already exists.")
        bib = (body.get("bib") or "").strip()
        bib_p = Path(bib).expanduser()
        if bib and not bib_p.is_absolute():
            bib_p = p / bib_p
        col = CollectionConfig(
            name=name,
            path=p,
            pattern=(body.get("pattern") or "**/*.md").strip(),
            bib_path=bib_p.resolve() if bib else None,
        )
        ctx = (body.get("context") or "").strip()
        if ctx:
            col.context[""] = ctx
        cfg.collections[name] = col
        save_config(cfg)
        return JSONResponse({"name": name, "path": str(p)}, status_code=201)

    async def documents(request: Request) -> JSONResponse:
        cfg = current_cfg()
        name = request.path_params["name"]
        store = stores.get(cfg)
        counts = store.chunk_counts(name)
        fields = ["doc_key", "docid", "rel_path", "title", "citekey", "authors", "year", "source_type", "line_count"]
        rows = [
            {
                **{f: d[f] for f in fields if f != "doc_key"},
                "chunks": counts.get(d["doc_key"], 0),
                "label": display_label(d),
                "meta": meta_dict(d),
            }
            for d in store.documents(name, list(dict.fromkeys([*fields, *DISPLAY_COLUMNS])))
        ]
        rows.sort(key=lambda r: r["label"].casefold())
        return JSONResponse(rows)

    async def search(request: Request) -> JSONResponse:
        cfg = current_cfg()
        body = await request.json()
        mode = body.get("mode", "hybrid")
        query = (body.get("query") or "").strip()
        lex = [s for s in [(body.get("lex") or "").strip()] if s]
        vec = [s for s in [(body.get("vec") or "").strip()] if s]
        hyde = [s for s in [(body.get("hyde") or "").strip()] if s]
        intent = (body.get("intent") or "").strip() or None
        if not (query or lex or vec or hyde):
            return _err(400, "Type something to search for.")
        docid = body.get("docid")
        if docid is not None and (not isinstance(docid, str) or not re.fullmatch(r"#[0-9a-f]{6}", docid)):
            return _err(400, "Choose a valid literature document.")
        kinds = body.get("kinds")
        filters = SearchFilters(
            doc_filter=docid,
            collections=body.get("collections") or None,
            include_kinds=set(kinds) if kinds is not None else None,
            per_doc=body.get("per_doc") or None,
            min_score=float(body.get("min_score") or 0.0),
            rerank=bool(body.get("rerank", True)),
        )
        limit = int(body.get("limit") or 10)
        t0 = time.time()
        store = stores.get(cfg)
        try:
            if mode == "keyword":
                hits = search_bm25(store, cfg, query or lex[0] if (query or lex) else (vec or hyde)[0], filters, limit=limit)
            elif mode == "meaning":
                hits = search_vector(store, cfg, query or (vec or hyde or lex)[0], filters, limit=limit)
            else:
                sq = parse_structured_query(query or None, intent=intent, lex=lex or None, vec=vec or None, hyde=hyde or None)
                hits = search_hybrid(store, cfg, sq, filters, limit=limit)
        except DaemonError as exc:
            return _err(503, f"The search model isn't available: {exc}")
        return JSONResponse({"results": [_hit_json(h) for h in hits], "elapsed_sec": round(time.time() - t0, 2)})

    async def document(request: Request) -> JSONResponse:
        cfg = current_cfg()
        ref = request.query_params.get("ref", "").strip()
        if not ref:
            return _err(400, "ref is required")
        frm = request.query_params.get("from")
        cnt = request.query_params.get("count")
        if request.query_params.get("full", "").lower() in ("1", "true", "yes"):
            # The reader renders the whole document: every line from line 1, whatever line the ref points at.
            res = get_document_passage(stores.get(cfg), cfg, ref, from_line=1, full=True)
        else:
            res = get_document_passage(
                stores.get(cfg), cfg, ref, from_line=int(frm) if frm else None, max_lines=int(cnt) if cnt else None
            )
        if res is None:
            return _err(404, f"No document matches {ref}")
        return JSONResponse(asdict(res))

    async def citation_sources(request: Request) -> JSONResponse:
        # Preserve duplicate keys so the editor never silently picks a different edition.
        fields = ["docid", "citekey", "title", "meta_title", "meta_creators", "meta_year",
                  "meta_container", "meta_doi", "meta_arxiv"]
        sources = []
        for row in stores.get(current_cfg()).documents(columns=fields):
            key = row["citekey"]
            if not key:
                try:
                    key, _ = bibtex_for(row)
                except MetadataMissing:
                    continue
            sources.append(dict(key=key, docid=row["docid"], title=row["meta_title"] or row["title"],
                                year=row["meta_year"]))
        return JSONResponse(sources)

    async def chats(request: Request) -> JSONResponse:
        folder = request.query_params.get("folder", "")
        if not folder:
            return _err(400, "folder is required")
        return JSONResponse(stores.get(current_cfg()).list_chats(folder))

    async def chat(request: Request) -> JSONResponse:
        chat_id = request.path_params["chat_id"]
        store = stores.get(current_cfg())
        if request.method == "PUT":
            try:
                body = await request.json()
            except ValueError:
                return _err(400, "The body must be JSON")
            if not isinstance(body, dict) or not isinstance(body.get("folder"), str) or not body["folder"]:
                return _err(400, "folder is required")
            if not isinstance(body.get("title"), str) or not isinstance(body.get("messages"), list):
                return _err(400, "title (text) and messages (list) are required")
            updated = time.time()
            store.put_chat(chat_id, body["folder"], body["title"], json.dumps(body["messages"], ensure_ascii=False), updated)
            return JSONResponse({"chat_id": chat_id, "updated": updated})
        if request.method == "DELETE":
            if not store.delete_chat(chat_id):
                return _err(404, f"No chat {chat_id}")
            return JSONResponse({"deleted": chat_id})
        row = store.get_chat(chat_id)
        if row is None:
            return _err(404, f"No chat {chat_id}")
        return JSONResponse(
            {
                "chat_id": row["chat_id"],
                "folder": row["folder"],
                "title": row["title"],
                "messages": json.loads(row["messages_json"]),
                "updated": row["updated"],
            }
        )

    async def bibtex(request: Request) -> JSONResponse:
        ref = request.query_params.get("docid", "").strip()
        if not ref:
            return _err(400, "docid is required")
        row = stores.get(current_cfg()).find_document(ref)
        if row is None:
            return _err(404, f"No document matches {ref}")
        try:
            key, text = bibtex_for(row)
        except MetadataMissing as exc:
            return _err(422, str(exc))
        return JSONResponse({"key": key, "bibtex": text})

    async def citation(request: Request) -> JSONResponse:
        import httpx
        from starlette.concurrency import run_in_threadpool
        from .citations import format_citation

        body = await request.json()
        if not isinstance(body, dict) or not isinstance(body.get("source"), str):
            return _err(400, "Expected a source identifier.")
        ref = body["source"].strip()
        row = None
        if ref.startswith("#"):
            row = stores.get(current_cfg()).find_document(ref)
            if row is None:
                return _err(404, f"No document matches {ref}")
        elif ref.startswith("@") != ("entry" in body):
            return _err(400, "Supply a project entry with its @key.")
        try:
            return JSONResponse(await run_in_threadpool(format_citation, body, row))
        except (ValueError, MetadataMissing, httpx.HTTPError) as exc:
            return _err(422, str(exc))

    async def jobs(request: Request) -> JSONResponse:
        body = await request.json()
        action = body.get("action")
        if action not in ("update", "embed", "add"):
            return _err(400, "action must be update, embed or add")
        try:
            job = runner.start(current_cfg, stores.get, action, body.get("collection"), bool(body.get("force")))
        except RuntimeError as exc:
            return _err(409, str(exc))
        return JSONResponse(asdict(job), status_code=202)

    async def job(request: Request) -> JSONResponse:
        j = runner.jobs.get(request.path_params["id"])
        return JSONResponse(asdict(j)) if j else _err(404, "No such job")

    async def index(request: Request) -> FileResponse:
        return FileResponse(UI_DIR / "index.html")

    routes = [
        Route("/", index),
        Route("/api/status", status),
        Route("/api/editor/models", model_settings.make_endpoint(current_cfg, runner, stores), methods=["GET", "POST"]),
        Route("/api/consensus", consensus.make_endpoint(current_cfg, stores, runner), methods=["POST"]),
        Route("/api/readwise", readwise.make_endpoint(current_cfg, stores, runner), methods=["POST"]),
        Route("/api/nlp", analysis, methods=["POST"]),
        Route("/api/collections", collections, methods=["GET", "POST"]),
        Route("/api/collections/{name}/documents", documents),
        Route("/api/search", search, methods=["POST"]),
        Route("/api/document", document),
        Route("/api/editor/citation-sources", citation_sources),
        Route("/api/newspapers", newspapers),
        Route("/api/corpora", corpora, methods=["GET", "POST"]),
        Route("/api/corpora/{key}", corpora),
        Route("/api/editor/chats", chats),
        Route("/api/editor/chats/{chat_id}", chat, methods=["GET", "PUT", "DELETE"]),
        Route("/api/bibtex", bibtex),
        Route("/api/citation", citation, methods=["POST"]),
        Route("/api/jobs", jobs, methods=["POST"]),
        Route("/api/jobs/{id}", job),
        Mount("/ui", StaticFiles(directory=UI_DIR), name="ui"),
    ]
    return Starlette(routes=routes)


def _reload(cfg: ZapiskiConfig) -> ZapiskiConfig:
    """Re-read collections from the same config file, keeping the given paths (tests pin these)."""
    fresh = load_config()
    if fresh.config_path == cfg.config_path:
        return fresh
    return cfg


def serve(host: str = "127.0.0.1", port: int = 7700) -> None:
    import socket

    import uvicorn

    if port == 0:  # pick a free port and announce it for the desktop app
        with socket.socket() as s:
            s.bind((host, 0))
            port = s.getsockname()[1]
    print(f"ZAPISKI_SERVE_READY http://{host}:{port}", flush=True)
    uvicorn.run(build_app(), host=host, port=port, log_level="warning")
