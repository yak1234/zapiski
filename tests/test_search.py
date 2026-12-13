"""Vector and hybrid search over the LanceDB Store (daemon stubbed; store, filters and ranking real)."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from zapiski.config import CollectionConfig, ZapiskiConfig
from zapiski.indexer import sync_collection
from zapiski.query_parser import parse_structured_query
from zapiski.search import SearchFilters, search_bm25, search_hybrid, search_vector
from zapiski.store import EMBED_DIM, Store

FILLER = [f"Body sentence {i} about the settler press and colonial politics in Algeria." for i in range(600)]
BIB = ["* Ageron, Charles-Robert. *Histoire de l'Algérie contemporaine.* Paris: PUF, 1979."]


def _unit(*coords: float) -> list[float]:
    v = np.zeros(EMBED_DIM, dtype=np.float32)
    v[: len(coords)] = coords
    return (v / np.linalg.norm(v)).tolist()


Q = _unit(1.0)


class _Daemon:
    """Embeds every query to Q; rerank returns fixed scores per document text."""

    def __init__(self, rerank_scores=None):
        self.rerank_scores = rerank_scores or {}
        self.reranked: list[list[str]] = []

    def embed_query(self, q):
        return np.array(Q, dtype=np.float32)

    def embed_texts(self, texts, batch_size=1):
        return np.array([Q] * len(texts), dtype=np.float32)

    def format_document(self, text, title=None):
        return text

    def rerank(self, q, docs):
        self.reranked.append(list(docs))
        return [self.rerank_scores.get(i, 0.5) for i in range(len(docs))]


@pytest.fixture
def env(tmp_path: Path):
    col = tmp_path / "docs"
    col.mkdir()
    lines = ["# The Politics of Frenchness", ""] + FILLER + ["", "# Bibliography", ""] + BIB
    (col / "book.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    (col / "short.md").write_text("# Short\n\nAl-Umma was founded in 1930.\n", encoding="utf-8")
    cfg = ZapiskiConfig(
        config_path=tmp_path / "i.yml",
        db_path=tmp_path / "i.sqlite",
        run_dir=tmp_path / "run",
        models_dir=tmp_path / "m",
        collections={"lit": CollectionConfig(name="lit", path=col)},
    )
    store = Store.open(cfg.store_path)
    sync_collection(store, cfg.collections["lit"], quiet=True)
    yield cfg, store
    store.close()


def _chunks(store):
    return store._rows("chunks", columns=["chunk_id", "kind", "rel_path", "text"])


def _set(store, cfg, assign: dict[int, list[float]], model: str | None = None):
    cids = list(assign)
    store.set_vectors(cids, [assign[c] for c in cids], model or cfg.embed_model)


def test_vector_search_cosine_kind_weight_and_model_filter(env):
    cfg, store = env
    rows = _chunks(store)
    bib = next(r["chunk_id"] for r in rows if r["kind"] == "bibliography")
    body = [r["chunk_id"] for r in rows if r["kind"] == "body" and r["rel_path"] == "book.md"]
    short = next(r["chunk_id"] for r in rows if r["rel_path"] == "short.md")
    assign = {c: _unit(0.0, 1.0) for c in body}  # orthogonal: similarity 0, never returned
    assign[body[0]] = _unit(0.8, 0.6)  # cosine 0.8
    assign[bib] = Q  # cosine 1.0, but bibliography weight 0.45
    _set(store, cfg, assign)
    _set(store, cfg, {short: Q}, model="some-other-model")  # another model's vector is ignored

    hits = search_vector(store, cfg, "press", SearchFilters(), limit=10, daemon=_Daemon())
    assert [h.chunk_id for h in hits] == [body[0], bib]
    assert hits[0].scores["vec"] == pytest.approx(0.8, abs=1e-4)
    assert hits[1].scores["vec"] == pytest.approx(0.45, abs=1e-4)
    assert hits[1].kind == "bibliography"

    flat = search_vector(store, cfg, "press", SearchFilters(no_kind_penalty=True), limit=10, daemon=_Daemon())
    assert [h.chunk_id for h in flat] == [bib, body[0]]

    no_bib = search_vector(store, cfg, "press", SearchFilters(exclude_kinds={"bibliography"}), limit=10, daemon=_Daemon())
    assert [h.chunk_id for h in no_bib] == [body[0]]


def test_vector_search_kind_weight_ranks_beyond_raw_top_k(tmp_path: Path):
    """Weighted top-k is exact: a body chunk below more than `cap` higher-cosine back-matter
    chunks still ranks first once kind weights apply (as the SQLite full scan did)."""
    col = tmp_path / "docs"
    col.mkdir()
    entries = [f"* Author{i}, Name. *Title number {i} of a book.* Paris: PUF, 19{i % 100:02d}." for i in range(2000)]
    lines = ["# T", ""] + FILLER + ["", "# Bibliography", ""] + entries
    (col / "big.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    cfg = ZapiskiConfig(
        config_path=tmp_path / "i.yml",
        db_path=tmp_path / "i.sqlite",
        run_dir=tmp_path / "run",
        models_dir=tmp_path / "m",
        collections={"lit": CollectionConfig(name="lit", path=col)},
    )
    store = Store.open(cfg.store_path)
    sync_collection(store, cfg.collections["lit"], quiet=True)
    rows = _chunks(store)
    bibs = [r["chunk_id"] for r in rows if r["kind"] == "bibliography"]
    body = [r["chunk_id"] for r in rows if r["kind"] == "body"]
    assert len(bibs) > 60  # more than the candidate cap for limit=1
    # Bibliography: cosine 1.0 -> weighted 0.45. body[0]: cosine 0.5 -> weighted 0.5.
    assign = {c: Q for c in bibs} | {c: _unit(0.0, 1.0) for c in body}
    assign[body[0]] = _unit(0.5, np.sqrt(0.75))
    _set(store, cfg, assign)
    hits = search_vector(store, cfg, "press", SearchFilters(), limit=1, daemon=_Daemon())
    assert [h.chunk_id for h in hits] == [body[0]]
    store.close()


def test_vector_search_respects_collection_and_doc_filters(env):
    cfg, store = env
    rows = _chunks(store)
    _set(store, cfg, {r["chunk_id"]: Q for r in rows})
    only_short = search_vector(store, cfg, "x", SearchFilters(doc_filter="short"), limit=50, daemon=_Daemon())
    assert only_short and {h.rel_path for h in only_short} == {"short.md"}
    assert search_vector(store, cfg, "x", SearchFilters(collections=["other"]), limit=50, daemon=_Daemon()) == []
    quote = search_vector(store, cfg, "x", SearchFilters(doc_filter="it's"), limit=50, daemon=_Daemon())
    assert quote == []  # a quote in user input is escaped, not an error


def test_hybrid_reranks_full_text_and_blends(env):
    cfg, store = env
    rows = _chunks(store)
    short = next(r for r in rows if r["rel_path"] == "short.md")
    _set(store, cfg, {r["chunk_id"]: _unit(0.0, 1.0) for r in rows} | {short["chunk_id"]: Q})
    dm = _Daemon(rerank_scores={0: 0.9})
    hits = search_hybrid(store, cfg, parse_structured_query("Al-Umma"), SearchFilters(), limit=5, daemon=dm)
    assert hits and hits[0].chunk_id == short["chunk_id"]
    top = hits[0].scores
    assert {"bm25", "vec", "rrf", "rerank"} <= set(top)
    assert hits[0].score == pytest.approx(0.76 * top["rerank"] + 0.24 * top["rrf"], abs=1e-6)
    # Rerank input is the document title + heading + the full chunk text.
    assert any(d.endswith(short["text"]) and d.startswith("Short") for d in dm.reranked[0])


def test_hybrid_without_embeddings_is_lexical_and_never_calls_embed(env):
    cfg, store = env

    class _NoEmbed(_Daemon):
        def embed_query(self, q):
            raise AssertionError("no vectors in the store: embed must not be called")

    hits = search_hybrid(store, cfg, parse_structured_query("Al-Umma"), SearchFilters(rerank=False), limit=5, daemon=_NoEmbed())
    assert hits and hits[0].rel_path == "short.md" and "vec" not in hits[0].scores


def test_hybrid_propagates_non_daemon_errors(env):
    cfg, store = env
    _set(store, cfg, {r["chunk_id"]: Q for r in _chunks(store)})

    class _Broken(_Daemon):
        def embed_query(self, q):
            raise RuntimeError("boom")

    with pytest.raises(RuntimeError, match="boom"):
        search_hybrid(store, cfg, parse_structured_query("Al-Umma"), SearchFilters(), limit=5, daemon=_Broken())


def test_bm25_search_hits_carry_store_fields(env):
    cfg, store = env
    hits = search_bm25(store, cfg, "Al-Umma", SearchFilters(), limit=5)
    assert hits and hits[0].rel_path == "short.md"
    h = hits[0]
    assert h.file == "zapiski://lit/short.md" and h.title == "Short" and h.docid.startswith("#")
    assert h.line == 3 and "3: Al-Umma was founded in 1930." in h.snippet
    assert h.abs_path.endswith("short.md") and h.chunk_text.endswith("Al-Umma was founded in 1930.")


def test_vector_search_writes_nothing_to_stderr(env, capfd):
    """Lance warns on stderr when `_distance` is not selected explicitly; a search must be silent."""
    cfg, store = env
    _set(store, cfg, {r["chunk_id"]: Q for r in _chunks(store)})
    capfd.readouterr()
    hits = search_vector(store, cfg, "press", SearchFilters(), limit=5, daemon=_Daemon())
    assert hits
    out = capfd.readouterr()
    assert out.err == ""
