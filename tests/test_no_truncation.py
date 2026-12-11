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

    def __init__(self, max_chars: int = 10**9):
        self.max_chars = max_chars
        self.requests: list[dict] = []

    def __call__(self, sock, method, path, payload=None, timeout=60.0):
        self.requests.append({"path": path, **(payload or {})})
        if path == "/v1/embeddings":
            if any(len(t) > self.max_chars for t in payload["input"]):
                return 400, '{"error": "input is larger than the max context size"}'
            data = [{"index": i, "embedding": [1.0, 0.0, 0.0]} for i in range(len(payload["input"]))]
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


def test_hybrid_warns_on_stderr_when_models_unavailable(tmp_path, capsys):
    from qmd_next.config import CollectionConfig
    from qmd_next.db import connect
    from qmd_next.indexer import sync_collection
    from qmd_next.query_parser import parse_structured_query
    from qmd_next.search import SearchFilters, search_hybrid

    col = tmp_path / "docs"
    col.mkdir()
    (col / "a.md").write_text("# A\n\nAl-Umma was founded in 1930.\n", encoding="utf-8")
    cfg = _cfg(tmp_path)
    cfg.collections = {"lit": CollectionConfig(name="lit", path=col)}
    con = connect(cfg.db_path)
    sync_collection(con, cfg.collections["lit"], quiet=True)
    cid = con.execute("SELECT chunk_id FROM chunks").fetchone()[0]
    with con:
        con.execute(
            "INSERT INTO chunk_embeddings(chunk_id, model_id, dim, vec) VALUES (?, ?, ?, ?)",
            (cid, cfg.embed_model, 3, np.ones(3, dtype=np.float16).tobytes()),
        )

    hits = search_hybrid(con, cfg, parse_structured_query("Al-Umma"), SearchFilters(), limit=5, daemon=_NoModels())
    assert hits  # still answers from BM25
    err = capsys.readouterr().err
    assert "vector search skipped" in err
    assert "rerank skipped" in err


def test_embed_missing_failure_names_the_chunk(tmp_path, monkeypatch):
    from qmd_next.config import CollectionConfig
    from qmd_next.db import connect
    from qmd_next.indexer import embed_missing, sync_collection

    col = tmp_path / "docs"
    col.mkdir()
    (col / "a.md").write_text("# A\n\nshort\n\n# B\n\n" + ("long " * 400) + "\n", encoding="utf-8")
    cfg = _cfg(tmp_path)
    cfg.collections = {"lit": CollectionConfig(name="lit", path=col)}
    con = connect(cfg.db_path)
    sync_collection(con, cfg.collections["lit"], quiet=True)
    long_cid = con.execute("SELECT chunk_id FROM chunks WHERE text LIKE '%long long%'").fetchone()[0]

    monkeypatch.setattr(LlamaDaemonManager, "ensure_running", lambda self, role: tmp_path / "embed.sock")
    monkeypatch.setattr(daemon_mod, "_unix_request", FakeServer(max_chars=500))
    with pytest.raises(DaemonError) as exc:
        embed_missing(con, cfg, quiet=True)
    assert f"chunk {long_cid}" in str(exc.value)
