"""Embedding and reranking must send full text, and fail loudly instead of silently shortening input.

The llama-server HTTP boundary (`_unix_request`, `ensure_running`) is stubbed; everything else is real.
"""

from __future__ import annotations

import json
from pathlib import Path

import numpy as np
import pytest

from qmd_next import daemon as daemon_mod
from qmd_next.config import QmdConfig
from qmd_next.daemon import DaemonError, LlamaDaemonManager


def _cfg(tmp_path: Path) -> QmdConfig:
    return QmdConfig(
        config_path=tmp_path / "index.yml",
        db_path=tmp_path / "index.sqlite",
        run_dir=tmp_path / "run",
        models_dir=tmp_path / "models",
    )


class FakeServer:
    """Records every request body; fails any input longer than `max_chars`."""

    def __init__(self, max_chars: int = 10**9, dim: int = 3):
        self.max_chars = max_chars
        self.dim = dim
        self.requests: list[dict] = []

    def __call__(self, sock, method, path, payload=None, timeout=60.0):
        self.requests.append({"path": path, **(payload or {})})
        if path == "/v1/embeddings":
            if any(len(t) > self.max_chars for t in payload["input"]):
                return 400, '{"error": "input is larger than the max context size"}'
            vec = [1.0] + [0.0] * (self.dim - 1)
            data = [{"index": i, "embedding": vec} for i in range(len(payload["input"]))]
            return 200, json.dumps({"data": data})
        if path == "/v1/rerank":
            if any(len(d) > self.max_chars for d in payload["documents"]) or len(payload["query"]) > self.max_chars:
                return 400, '{"error": "too long"}'
            res = [{"index": i, "relevance_score": 0.5} for i in range(len(payload["documents"]))]
            return 200, json.dumps({"results": res})
        raise AssertionError(path)


@pytest.fixture
def dm(tmp_path, monkeypatch):
    m = LlamaDaemonManager(_cfg(tmp_path))
    monkeypatch.setattr(m, "ensure_running", lambda role: tmp_path / f"{role}.sock")
    return m


def test_embed_sends_full_text(dm, monkeypatch):
    srv = FakeServer()
    monkeypatch.setattr(daemon_mod, "_unix_request", srv)
    long_text = "mot " * 2000  # 8,000 chars
    dm.embed_texts([dm.format_document(long_text, "Title")])
    sent = srv.requests[0]["input"][0]
    assert long_text.strip() in sent


def test_embed_failure_raises_and_never_sends_shortened_input(dm, monkeypatch):
    srv = FakeServer(max_chars=1000)
    monkeypatch.setattr(daemon_mod, "_unix_request", srv)
    texts = ["short text", "x" * 3000]
    with pytest.raises(DaemonError) as exc:
        dm.embed_texts(texts)
    assert "input 1" in str(exc.value)
    sent_lengths = {len(t) for r in srv.requests for t in r["input"]}
    assert sent_lengths <= {len(t) for t in texts}


def test_rerank_sends_full_query_and_documents(dm, monkeypatch):
    srv = FakeServer()
    monkeypatch.setattr(daemon_mod, "_unix_request", srv)
    query = "q" * 1500
    docs = ["d" * 2400, "short"]
    assert dm.rerank(query, docs) == [0.5, 0.5]
    assert srv.requests[0]["query"] == query
    assert srv.requests[0]["documents"] == docs


def test_rerank_failure_raises_and_never_sends_shortened_input(dm, monkeypatch):
    srv = FakeServer(max_chars=1000)
    monkeypatch.setattr(daemon_mod, "_unix_request", srv)
    docs = ["ok", "d" * 3000]
    with pytest.raises(DaemonError):
        dm.rerank("query", docs)
    sent = {d for r in srv.requests for d in r["documents"]}
    assert sent <= set(docs)


class _NoModels:
    """Stand-in daemon whose models are unavailable."""

    def embed_query(self, q):
        raise DaemonError("embed server down")

    def embed_texts(self, texts, batch_size=1):
        raise DaemonError("embed server down")

    def format_document(self, text, title=None):
        return text

    def rerank(self, q, docs):
        raise DaemonError("rerank server down")


def _synced_store(tmp_path: Path, files: dict[str, str]):
    from qmd_next.config import CollectionConfig
    from qmd_next.indexer import sync_collection
    from qmd_next.store import Store

    col = tmp_path / "docs"
    col.mkdir()
    for name, text in files.items():
        (col / name).write_text(text, encoding="utf-8")
    cfg = _cfg(tmp_path)
    cfg.collections = {"lit": CollectionConfig(name="lit", path=col)}
    store = Store.open(cfg.store_path)
    sync_collection(store, cfg.collections["lit"], quiet=True)
    return cfg, store


def test_hybrid_warns_on_stderr_when_models_unavailable(tmp_path, capsys):
    from qmd_next.query_parser import parse_structured_query
    from qmd_next.search import SearchFilters, search_hybrid
    from qmd_next.store import EMBED_DIM

    cfg, store = _synced_store(tmp_path, {"a.md": "# A\n\nAl-Umma was founded in 1930.\n"})
    cids = store._column("chunks", "chunk_id")
    store.set_vectors(cids, [[1.0] * EMBED_DIM] * len(cids), cfg.embed_model)

    hits = search_hybrid(store, cfg, parse_structured_query("Al-Umma"), SearchFilters(), limit=5, daemon=_NoModels())
    assert hits  # still answers from BM25
    err = capsys.readouterr().err
    assert "vector search skipped" in err
    assert "rerank skipped" in err


def test_embed_missing_fills_vectors_and_reports_chunk_on_failure(tmp_path, monkeypatch):
    from qmd_next.indexer import embed_missing
    from qmd_next.store import EMBED_DIM

    cfg, store = _synced_store(tmp_path, {"a.md": "# A\n\nshort\n\n# B\n\n" + ("long " * 400) + "\n"})
    rows = store._rows("chunks", columns=["chunk_id", "text"])
    assert len(rows) >= 2
    long_cid = next(r["chunk_id"] for r in rows if "long long" in r["text"])
    long_text = next(r["text"] for r in rows if "long long" in r["text"])
    monkeypatch.setattr(LlamaDaemonManager, "ensure_running", lambda self, role: tmp_path / "embed.sock")

    # 1. Every chunk gets a full-dimension vector for the active model; full text is sent.
    srv = FakeServer(dim=EMBED_DIM)
    monkeypatch.setattr(daemon_mod, "_unix_request", srv)
    seen = []
    rep = embed_missing(store, cfg, quiet=True, progress=lambda done, total: seen.append((done, total)))
    assert rep.embedded == len(rows) and rep.skipped == 0 and rep.model == cfg.embed_model
    assert seen[-1] == (len(rows), len(rows))
    assert any(long_text in t for r in srv.requests for t in r["input"])
    after = store._rows("chunks", columns=["chunk_id", "vector", "embed_model"])
    assert all(r["embed_model"] == cfg.embed_model and len(r["vector"]) == EMBED_DIM for r in after)
    assert store.stats()["unembedded_chunks"] == 0

    # 2. Nothing missing: nothing embedded, every chunk skipped.
    rep2 = embed_missing(store, cfg, quiet=True)
    assert rep2.embedded == 0 and rep2.skipped == len(rows)

    # 3. A chunk the model rejects is named by its chunk id, and nothing is shortened.
    monkeypatch.setattr(daemon_mod, "_unix_request", FakeServer(max_chars=500, dim=EMBED_DIM))
    with pytest.raises(DaemonError) as exc:
        embed_missing(store, cfg, force=True, quiet=True)
    assert f"chunk {long_cid}" in str(exc.value)
    assert "Nothing was shortened" in str(exc.value)


def test_embed_missing_rejects_vectors_of_the_wrong_dimension(tmp_path, monkeypatch):
    from qmd_next.indexer import embed_missing

    cfg, store = _synced_store(tmp_path, {"a.md": "# A\n\nAl-Umma.\n"})
    monkeypatch.setattr(LlamaDaemonManager, "ensure_running", lambda self, role: tmp_path / "embed.sock")
    monkeypatch.setattr(daemon_mod, "_unix_request", FakeServer(dim=3))
    with pytest.raises(ValueError, match="768"):
        embed_missing(store, cfg, quiet=True)
    assert store.stats()["embedded_chunks"] == 0


def test_embed_failure_error_survives_failing_maintenance(tmp_path, monkeypatch, capsys):
    from qmd_next import indexer
    from qmd_next.store import EMBED_DIM

    cfg, store = _synced_store(
        tmp_path, {"a.md": "# A\n\nshort\n\n# B\n\n" + ("long " * 400) + "\n"}
    )
    long_cid = next(r["chunk_id"] for r in store._rows("chunks", columns=["chunk_id", "text"]) if "long long" in r["text"])
    monkeypatch.setattr(LlamaDaemonManager, "ensure_running", lambda self, role: tmp_path / "embed.sock")
    monkeypatch.setattr(daemon_mod, "_unix_request", FakeServer(max_chars=500, dim=EMBED_DIM))

    def broken(store):
        raise RuntimeError("maintenance broke")

    monkeypatch.setattr(indexer, "_maintain", broken)
    # batch_size=1: the short chunk is written first, so maintenance runs while the error propagates.
    with pytest.raises(DaemonError) as exc:
        indexer.embed_missing(store, cfg, quiet=True, batch_size=1)
    assert f"chunk {long_cid}" in str(exc.value)
    assert "maintenance broke" in capsys.readouterr().err
