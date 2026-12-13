"""Configuration, project-local .zapiski/ discovery, and model path resolution."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

DEFAULT_EMBED_MODEL = "hf:ggml-org/embeddinggemma-300M-GGUF/embeddinggemma-300M-Q8_0.gguf"
DEFAULT_RERANK_MODEL = "hf:ggml-org/Qwen3-Reranker-0.6B-Q8_0-GGUF/qwen3-reranker-0.6b-q8_0.gguf"


@dataclass
class CollectionConfig:
    name: str
    path: Path
    pattern: str = "**/*.md"
    include_pdf: bool = True
    bib_path: Path | None = None
    context: dict[str, str] = field(default_factory=dict)


@dataclass
class ZapiskiConfig:
    config_path: Path
    db_path: Path  # legacy SQLite index, read only by migration
    run_dir: Path
    models_dir: Path
    is_project_local: bool = False
    collections: dict[str, CollectionConfig] = field(default_factory=dict)
    embed_model: str = DEFAULT_EMBED_MODEL
    rerank_model: str = DEFAULT_RERANK_MODEL
    global_context: str = ""
    store_path: Path = None  # type: ignore[assignment]  # LanceDB store; set in __post_init__ when omitted

    def __post_init__(self) -> None:
        if self.store_path is None:
            self.store_path = self.db_path.parent / "zapiski.lancedb"


LEGACY_CACHE_DIR = Path("~/.cache/qmd")  # where the previous tool kept `index-v2.sqlite`; migrate reads it


def config_dir() -> Path:
    return Path(os.environ.get("ZAPISKI_CONFIG_DIR", "~/.config/zapiski")).expanduser()


def cache_dir() -> Path:
    return Path(os.environ.get("ZAPISKI_CACHE_DIR", "~/.cache/zapiski")).expanduser()


def find_project_zapiski_dir(start: Path | None = None) -> Path | None:
    """Walk upward from CWD like git to find a project-local `.zapiski/` directory."""
    cur = (start or Path.cwd()).resolve()
    for candidate in (cur, *cur.parents):
        zapiski_dir = candidate / ".zapiski"
        if zapiski_dir.is_dir() and (
            (zapiski_dir / "config.yml").exists()
            or (zapiski_dir / "index.sqlite").exists()
            or (zapiski_dir / "zapiski.lancedb").exists()
        ):
            return zapiski_dir
    return None


def _auto_detect_bib(col_path: Path) -> Path | None:
    """Find a refs.bib or *.bib file in the collection dir or its immediate parent."""
    for base in (col_path, col_path.parent):
        if not base.is_dir():
            continue
        preferred = base / "refs.bib"
        if preferred.is_file():
            return preferred
        bibs = sorted(base.glob("*.bib"))
        if len(bibs) == 1:
            return bibs[0]
    return None


def _parse_yaml_config(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    return raw if isinstance(raw, dict) else {}


def load_config(
    *,
    force_global: bool = False,
    index_name: str | None = None,
    cwd: Path | None = None,
) -> ZapiskiConfig:
    """Load either project-local `.zapiski/` config or global `~/.config/zapiski/index.yml`."""
    cache_root = cache_dir()
    models_dir = cache_root / "models"
    run_dir = cache_root / "run"

    local_dir = None if (force_global or index_name) else find_project_zapiski_dir(cwd)
    if local_dir is not None:
        config_path = local_dir / "config.yml"
        db_path = local_dir / "index.sqlite"
        store_path = local_dir / "zapiski.lancedb"
        is_local = True
    else:
        cfg_name = index_name or "index"
        config_path = config_dir() / f"{cfg_name}.yml"
        db_name = f"{cfg_name}-v2.sqlite"
        # The legacy SQLite index lives where the old tool put it, not under the Zapiski cache.
        db_path = Path(os.environ.get("ZAPISKI_DB_PATH", str(LEGACY_CACHE_DIR / db_name))).expanduser()
        store_name = "zapiski.lancedb" if cfg_name == "index" else f"{cfg_name}.lancedb"
        store_path = cache_root / store_name
        is_local = False

    data = _parse_yaml_config(config_path)
    models = data.get("models") or {}
    embed_model = os.environ.get("ZAPISKI_EMBED_MODEL") or models.get("embed") or DEFAULT_EMBED_MODEL
    rerank_model = os.environ.get("ZAPISKI_RERANK_MODEL") or models.get("rerank") or DEFAULT_RERANK_MODEL

    collections: dict[str, CollectionConfig] = {}
    for name, cdata in (data.get("collections") or {}).items():
        if not isinstance(cdata, dict) or not cdata.get("path"):
            continue
        col_path = Path(cdata["path"]).expanduser().resolve()
        bib_raw = cdata.get("bib") or cdata.get("bib_path")
        bib_path = Path(bib_raw).expanduser().resolve() if bib_raw else _auto_detect_bib(col_path)
        ctx = cdata.get("context") or {}
        if not isinstance(ctx, dict):
            ctx = {"": str(ctx)}
        collections[name] = CollectionConfig(
            name=name,
            path=col_path,
            pattern=str(cdata.get("pattern") or "**/*.md"),
            include_pdf=bool(cdata.get("include_pdf", True)),
            bib_path=bib_path,
            context={str(k): str(v) for k, v in ctx.items()},
        )

    return ZapiskiConfig(
        config_path=config_path,
        db_path=db_path,
        store_path=store_path,
        run_dir=run_dir,
        models_dir=models_dir,
        is_project_local=is_local,
        collections=collections,
        embed_model=embed_model,
        rerank_model=rerank_model,
        global_context=str(data.get("global_context") or ""),
    )


def save_config(cfg: ZapiskiConfig) -> None:
    """Persist collection and context changes back to YAML without clobbering unknown keys."""
    existing = _parse_yaml_config(cfg.config_path)
    cols_out: dict[str, Any] = {}
    for name, col in cfg.collections.items():
        entry: dict[str, Any] = {
            "path": str(col.path),
            "pattern": col.pattern,
        }
        if not col.include_pdf:
            entry["include_pdf"] = False
        if col.bib_path:
            entry["bib"] = str(col.bib_path)
        if col.context:
            entry["context"] = dict(col.context)
        cols_out[name] = entry

    existing["collections"] = cols_out
    if cfg.global_context:
        existing["global_context"] = cfg.global_context
    models = dict(existing.get("models") or {})
    models.setdefault("embed", cfg.embed_model)
    models.setdefault("rerank", cfg.rerank_model)
    existing["models"] = models

    cfg.config_path.parent.mkdir(parents=True, exist_ok=True)
    cfg.config_path.write_text(
        yaml.safe_dump(existing, sort_keys=False, allow_unicode=True),
        encoding="utf-8",
    )


def resolve_gguf_path(model_spec: str, models_dir: Path) -> Path | None:
    """Resolve an `hf:...` spec or local file path to an existing GGUF file on disk."""
    direct = Path(model_spec).expanduser()
    if direct.is_file():
        return direct

    # Parse `hf:<org>/<repo>/<filename.gguf>`
    filename = model_spec.rsplit("/", 1)[-1]
    if models_dir.is_dir():
        # Match QMD cache naming: hf_<org>_<filename> or exact filename
        for candidate in sorted(models_dir.glob("*.gguf")):
            if candidate.name == filename or candidate.name.lower().endswith("_" + filename.lower()):
                return candidate
        # Fuzzy stem match (e.g. embeddinggemma-300M-Q8_0.gguf)
        stem = filename.lower()
        for candidate in sorted(models_dir.glob("*.gguf")):
            if stem in candidate.name.lower():
                return candidate

    # Fallback: check HuggingFace hub cache
    hf_hub = Path("~/.cache/huggingface/hub").expanduser()
    if hf_hub.is_dir():
        for candidate in hf_hub.rglob(filename):
            if candidate.is_file():
                return candidate
    return None


def resolve_context_for_file(cfg: ZapiskiConfig, collection: str, rel_path: str) -> str:
    """Resolve longest-prefix context description for a file inside a collection."""
    col = cfg.collections.get(collection)
    if not col or not col.context:
        return cfg.global_context
    norm_rel = "/" + rel_path.lstrip("/")
    best_prefix = ""
    best_val = ""
    for prefix, val in col.context.items():
        norm_pref = "" if prefix in ("", "/") else "/" + prefix.strip("/")
        if norm_pref == "" or norm_rel == norm_pref or norm_rel.startswith(norm_pref + "/"):
            if len(norm_pref) >= len(best_prefix):
                best_prefix = norm_pref
                best_val = val
    return best_val or cfg.global_context


def infer_default_collections(cfg: ZapiskiConfig, explicit: list[str] | None, cwd: Path | None = None) -> list[str] | None:
    """If the user omitted -c, infer collection from CWD or single-collection setup."""
    if explicit:
        return explicit
    if len(cfg.collections) <= 1:
        return list(cfg.collections.keys()) or None
    here = (cwd or Path.cwd()).resolve()
    matched = []
    for name, col in cfg.collections.items():
        if here == col.path or col.path in here.parents or here in col.path.parents:
            matched.append(name)
    return matched if matched else None
