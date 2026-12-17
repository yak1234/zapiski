"""Local retrieval models shared by every window using this library."""
import asyncio
from dataclasses import replace
import os
import math
from pathlib import Path
from tempfile import NamedTemporaryFile

import yaml
from starlette.responses import JSONResponse

from .config import DEFAULT_EMBED_MODEL, DEFAULT_RERANK_MODEL, resolve_gguf_path
from .daemon import LlamaDaemonManager
from .store import EMBED_DIM


def catalog(cfg):
    data = {"directory": str(cfg.models_dir), "dimensions": EMBED_DIM}
    files = sorted(cfg.models_dir.glob("*.gguf"))
    for role, default in (("embed", DEFAULT_EMBED_MODEL), ("rerank", DEFAULT_RERANK_MODEL)):
        current = getattr(cfg, role + "_model")
        names = {}
        other = cfg.rerank_model if role == "embed" else cfg.embed_model
        other_path = resolve_gguf_path(other, cfg.models_dir)
        for spec in (current, default, *(str(p) for p in files)):
            path = resolve_gguf_path(spec, cfg.models_dir)
            if not path or not path.is_file():
                continue
            if spec != current:
                if other_path and path.resolve() == other_path.resolve():
                    continue
                if ("rerank" if role == "embed" else "embed") in path.name.casefold():
                    continue
            names.setdefault(path.resolve(), spec)
        data[role] = dict(current=current, choices=list(dict.fromkeys([current, *names.values()])),
                          locked=bool(os.getenv("ZAPISKI_" + role.upper() + "_MODEL")))
    return data


def probe(cfg, changes):
    manager = LlamaDaemonManager(replace(cfg, **{k + "_model": v for k, v in changes.items()}))
    if "embed" in changes:
        vec = manager.embed_query("Library model check")
        if len(vec) != EMBED_DIM:
            raise ValueError(f"This model produces {len(vec)} dimensions. The library requires {EMBED_DIM}.")
        if not all(map(math.isfinite, vec)) or not any(vec):
            raise ValueError("This model did not return a usable embedding.")
    if "rerank" in changes:
        scores = manager.rerank("test", ["test document"])
        if len(scores) != 1 or not math.isfinite(scores[0]):
            raise ValueError("This model did not return a ranking.")


def persist(path, changes):
    data = (yaml.safe_load(path.read_text()) or {}) if path.exists() else {}
    data["models"] = {**(data.get("models") or {}), **changes}
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile("w", dir=path.parent, encoding="utf8", delete=False) as f:
        try:
            yaml.safe_dump(data, f, sort_keys=False, allow_unicode=True)
            f.close()
            os.replace(f.name, path)
        finally:
            Path(f.name).unlink(missing_ok=True)


def make_endpoint(current_cfg, runner, stores):
    lock = asyncio.Lock()

    async def endpoint(request):
        def error(message):
            return JSONResponse({"error": message}, status_code=400)

        cfg = current_cfg()
        if request.method == "GET":
            return JSONResponse(await asyncio.to_thread(catalog, cfg))
        if request.headers.get("content-type") != "application/json" or request.headers.get("origin") not in (None, str(request.base_url).rstrip("/")):
            return error("Change models in Zapiski settings.")
        if runner.busy() or lock.locked():
            return error("Wait for the current indexing or model check to finish.")
        async with lock:
            body = await request.json()
            if not isinstance(body, dict):
                return error("Select a model.")
            options = catalog(cfg)
            changes = {}
            for role in ("embed", "rerank"):
                spec = body.get(role, options[role]["current"])
                if options[role]["current"] != spec:
                    if options[role]["locked"] or spec not in options[role]["choices"]:
                        return error("Choose an installed model without an environment override.")
                    changes[role] = spec
            if changes.get("embed", cfg.embed_model) == changes.get("rerank", cfg.rerank_model):
                return error("Choose different models for embedding and reranking.")
            if "embed" in changes and body.get("rebuild") is not True:
                return error("Confirm that all literature embeddings should be rebuilt.")
            if not changes:
                return JSONResponse({"saved": False})
            try:
                await asyncio.to_thread(probe, cfg, changes)
            except ValueError as exc:
                return error(str(exc))
            except Exception:
                return error("Model check failed. Choose a GGUF compatible with this task.")
            if runner.busy() or current_cfg() != cfg:
                return error("Library settings changed or indexing started. Reopen Settings.")
            try:
                persist(cfg.config_path, changes)
            except OSError:
                return error("Could not write the library configuration.")
            job = runner.start(current_cfg, stores.get, "embed", None, False) if "embed" in changes else None
            return JSONResponse({"saved": True, "job": job.id if job else None})

    return endpoint
