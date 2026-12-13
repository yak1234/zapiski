"""Chunk-level hybrid search over the LanceDB Store: BM25 + typo pass (lexical.py), cosine vector
search, RRF fusion, Qwen3 reranking, and exact snippets."""

from __future__ import annotations

import re
import sys
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Any

import numpy as np

from .config import ZapiskiConfig, resolve_context_for_file
from .daemon import DaemonError, LlamaDaemonManager
from .filters import SearchFilters
from .metadata import DISPLAY_COLUMNS, display_label, meta_dict
from .lexical import KIND_WEIGHTS, bm25_candidates, fuzzy_candidates
from .query_parser import (
    StructuredQuery,
    build_query_plan,
    fold_text,
    parse_structured_query,
)
from .store import Store, _sql_in, sql_str, uri_for

__all__ = [
    "KIND_WEIGHTS",
    "PassageResult",
    "SearchFilters",
    "SearchHit",
    "StructuredQuery",
    "get_document_passage",
    "parse_structured_query",
    "search_bm25",
    "search_hybrid",
    "search_vector",
]


@dataclass
class SearchHit:
    chunk_id: int
    doc_id: str  # the Store's stable doc_key (`collection/rel_path` without extension)
    docid: str
    collection: str
    rel_path: str
    file: str
    title: str
    citekey: str | None
    authors: str | None
    year: str | None
    section: str
    kind: str
    page: int | None
    line: int
    line_start: int
    line_end: int
    score: float
    snippet: str
    chunk_text: str
    context: str
    scores: dict[str, float] = field(default_factory=dict)
    abs_path: str = ""
    label: str = ""  # clean paper name (metadata.display_label); not part of the CLI JSON payload
    meta: dict[str, Any] = field(default_factory=dict)

    def to_json_dict(self) -> dict[str, object]:
        """Upstream-QMD compatible JSON payload with rich structured fields."""
        return {
            "docid": self.docid,
            "score": round(self.score, 4),
            "file": self.file,
            "line": self.line,
            "line_start": self.line_start,
            "line_end": self.line_end,
            "page": self.page,
            "title": self.title,
            "citekey": self.citekey,
            "authors": self.authors,
            "year": self.year,
            "section": self.section,
            "kind": self.kind,
            "chunk_id": self.chunk_id,
            "context": self.context,
            "snippet": self.snippet,
            "scores": {k: round(v, 4) for k, v in self.scores.items()},
        }


def _chunk_doc_fields(row: dict) -> dict:
    return {"title": row["doc_title"], "authors": row["authors"], "year": row["year"]}


def _warn(msg: str) -> None:
    print(f"[zapiski] warning: {msg}", file=sys.stderr)


def _kind_multiplier(kind: str, filters: SearchFilters) -> float:
    if filters.no_kind_penalty:
        return 1.0
    return KIND_WEIGHTS.get(kind, 1.0)


def _center_snippet(
    chunk_text: str,
    line_start: int,
    highlight_terms: Sequence[str],
    context_lines: int = 3,
    max_chars: int = 900,
) -> tuple[int, str]:
    """Find the exact matched line inside the chunk and return (best_1based_line, formatted_snippet)."""
    lines = chunk_text.split("\n")
    if not lines:
        return line_start, ""

    best_idx = 0
    best_hits = -1

    if highlight_terms:
        terms = [t.lower() for t in highlight_terms if len(t) >= 2]
        for i, raw_line in enumerate(lines):
            folded = fold_text(raw_line).lower()
            if not folded.strip():
                continue
            hits = 0
            for t in terms:
                if t in folded:
                    # Prefer whole-word boundary matches, still credit substring (OCR typo!)
                    if re.search(rf"(?<!\w){re.escape(t)}(?!\w)", folded):
                        hits += 3
                    else:
                        hits += 2
            if hits > best_hits:
                best_hits = hits
                best_idx = i

    if best_hits <= 0:
        # Pure vector hit: pick first non-empty, non-YAML-delimiter substantive line
        for i, raw_line in enumerate(lines):
            s = raw_line.strip()
            if s and s != "---" and not s.startswith("#"):
                best_idx = i
                break

    lo = max(0, best_idx - context_lines)
    hi = min(len(lines), best_idx + context_lines + 1)
    selected = lines[lo:hi]
    snippet_lines = [f"{line_start + lo + k}: {ln}" for k, ln in enumerate(selected)]
    snippet = "\n".join(snippet_lines)
    if len(snippet) > max_chars:
        snippet = snippet[: max_chars - 3].rstrip() + "..."
    return line_start + best_idx, snippet


def _weight_groups(filters: SearchFilters) -> list[str]:
    """One `kind` filter per distinct kind weight (no filter when kind weights are off).

    Within one group the weight is constant, so the group's top-k by cosine is its top-k by
    weighted score; the union of the groups' top-k therefore holds the exact overall weighted
    top-k (as the SQLite full scan computed it).
    """
    if filters.no_kind_penalty:
        return [""]
    by_weight: dict[float, list[str]] = {}
    for kind, w in KIND_WEIGHTS.items():
        if w != 1.0:
            by_weight.setdefault(w, []).append(kind)
    weighted_kinds = sorted(k for ks in by_weight.values() for k in ks)
    groups = [f"kind NOT IN {_sql_in(weighted_kinds)}"] if weighted_kinds else [""]
    groups += [f"kind IN {_sql_in(sorted(ks))}" for _, ks in sorted(by_weight.items(), reverse=True)]
    return groups


def _embedded_where(store: Store, cfg: ZapiskiConfig, filters: SearchFilters) -> str:
    parts = [f"embed_model = {sql_str(cfg.embed_model)}", "vector IS NOT NULL"]
    fs = store.filter_sql(filters)
    if fs:
        parts.append(f"({fs})")
    return " AND ".join(parts)


def _has_embeddings(store: Store, cfg: ZapiskiConfig) -> bool:
    where = f"embed_model = {sql_str(cfg.embed_model)} AND vector IS NOT NULL"
    return store._table("chunks").count_rows(where) > 0


def _vector_candidates(
    store: Store,
    cfg: ZapiskiConfig,
    query_vec: np.ndarray,
    filters: SearchFilters,
    limit: int = 80,
) -> list[tuple[int, float]]:
    """Exact (brute-force, no ANN index) cosine search over chunks embedded with `cfg.embed_model`.

    Similarity = 1 - cosine distance, clipped to [0, 1], times the kind weight; top `limit` by
    that weighted score, zero-score chunks dropped.
    """
    base = _embedded_where(store, cfg, filters)
    qv = np.asarray(query_vec, dtype=np.float32)
    weighted: dict[int, float] = {}
    for group in _weight_groups(filters):
        where = f"{base} AND {group}" if group else base
        rows = (
            store._table("chunks")
            .search(qv, vector_column_name="vector")
            .distance_type("cosine")
            .where(where, prefilter=True)
            .select(["chunk_id", "kind", "_distance"])  # explicit: Lance stops auto-adding it
            .limit(limit)
            .to_arrow()
            .to_pylist()
        )
        for r in rows:
            sim = min(1.0, max(0.0, 1.0 - float(r["_distance"])))
            weighted[int(r["chunk_id"])] = sim * _kind_multiplier(r["kind"], filters)

    ranked = sorted(weighted.items(), key=lambda x: -x[1])[:limit]
    return [(cid, sc) for cid, sc in ranked if sc > 0.0]


def _assemble_hits(
    store: Store,
    cfg: ZapiskiConfig,
    ranked_items: Sequence[tuple[int, float, dict[str, float]]],
    highlight_terms: Sequence[str],
    filters: SearchFilters,
    limit: int,
) -> list[SearchHit]:
    if not ranked_items:
        return []

    chunk_map = store.chunks_by_ids([cid for cid, _, _ in ranked_items])
    doc_rows = store.documents_by_keys([r["doc_key"] for r in chunk_map.values()], DISPLAY_COLUMNS)  # one read for all hits
    per_doc_counts: dict[str, int] = {}
    hits: list[SearchHit] = []

    for cid, score, detail_scores in ranked_items:
        if score < filters.min_score:
            continue
        row = chunk_map.get(cid)
        if row is None:
            continue
        doc_id = row["doc_key"]
        if filters.per_doc is not None and per_doc_counts.get(doc_id, 0) >= filters.per_doc:
            continue

        best_line, snippet = _center_snippet(
            row["text"],
            int(row["line_start"]),
            highlight_terms,
            context_lines=filters.context_lines,
        )
        # Overlapping chunks can match on the same passage: keep only the higher-ranked hit
        # when this one's best line is already inside an earlier hit's snippet window.
        if any(h.doc_id == doc_id and abs(h.line - best_line) <= filters.context_lines for h in hits):
            continue
        per_doc_counts[doc_id] = per_doc_counts.get(doc_id, 0) + 1
        col_name = row["collection"]
        rel_path = row["rel_path"]
        hits.append(
            SearchHit(
                chunk_id=cid,
                doc_id=doc_id,
                docid=row["docid"],
                collection=col_name,
                rel_path=rel_path,
                file=uri_for(col_name, rel_path),
                title=row["doc_title"],
                citekey=row["citekey"],
                authors=row["authors"],
                year=row["year"],
                section=row["heading_path"],
                kind=row["kind"],
                page=row["page_num"],
                line=best_line,
                line_start=int(row["line_start"]),
                line_end=int(row["line_end"]),
                score=float(score),
                snippet=snippet,
                chunk_text=row["text"],
                context=resolve_context_for_file(cfg, col_name, rel_path),
                scores=detail_scores,
                abs_path=row["abs_path"],
                label=display_label(doc_rows.get(doc_id) or _chunk_doc_fields(row)),
                meta=meta_dict(doc_rows.get(doc_id) or {}),
            )
        )
        if len(hits) >= limit:
            break

    return hits


def search_bm25(
    store: Store,
    cfg: ZapiskiConfig,
    query: str,
    filters: SearchFilters,
    limit: int = 10,
) -> list[SearchHit]:
    """Chunk-level BM25 search with automatic typo / OCR (fuzzy + 3-gram) fallback."""
    cand_cap = max(limit * 4, 60)
    bm25_list, hl_terms = bm25_candidates(store, query, filters, limit=cand_cap)

    combined: dict[int, tuple[float, dict[str, float]]] = {
        cid: (sc, {"bm25": sc}) for cid, sc in bm25_list
    }

    if filters.fuzzy or len(combined) < max(3, limit // 2):
        tri_list = fuzzy_candidates(store, query, filters, limit=max(limit * 2, 30))
        for cid, tsc in tri_list:
            if cid in combined:
                old_sc, det = combined[cid]
                det["trigram"] = tsc
                combined[cid] = (max(old_sc, old_sc + 0.08 * tsc), det)
            else:
                # Keep trigram-only hits cleanly ranked below strong exact BM25 hits
                adj = tsc * (0.90 if filters.fuzzy else 0.72)
                combined[cid] = (adj, {"trigram": tsc})

    ranked = sorted(
        [(cid, sc, det) for cid, (sc, det) in combined.items()],
        key=lambda x: -x[1],
    )
    return _assemble_hits(store, cfg, ranked, hl_terms, filters, limit)


def search_vector(
    store: Store,
    cfg: ZapiskiConfig,
    query: str,
    filters: SearchFilters,
    limit: int = 10,
    daemon: LlamaDaemonManager | None = None,
) -> list[SearchHit]:
    """Pure semantic vector search over chunk embeddings via warm Metal daemon."""
    dm = daemon or LlamaDaemonManager(cfg)
    q_vec = dm.embed_query(query)
    cand_cap = max(limit * 4, 60)
    vec_list = _vector_candidates(store, cfg, q_vec, filters, limit=cand_cap)
    plan = build_query_plan(query)
    ranked = [(cid, sc, {"vec": sc}) for cid, sc in vec_list]
    return _assemble_hits(store, cfg, ranked, plan.highlight_terms, filters, limit)


def search_hybrid(
    store: Store,
    cfg: ZapiskiConfig,
    sq: StructuredQuery,
    filters: SearchFilters,
    limit: int = 10,
    daemon: LlamaDaemonManager | None = None,
    candidate_limit: int | None = None,
) -> list[SearchHit]:
    """Full hybrid retrieval: chunk BM25 + typo/OCR fallback + vector cosine -> RRF -> Qwen3 rerank."""
    dm = daemon or LlamaDaemonManager(cfg)
    cand_cap = max(limit * 3, 60)

    rrf_scores: dict[int, float] = {}
    detail_map: dict[int, dict[str, float]] = {}
    hl_terms: list[str] = []

    def add_ranking(items: Sequence[tuple[int, float]], key: str, weight: float = 1.0) -> None:
        for rank, (cid, raw_sc) in enumerate(items, start=1):
            rrf = weight / (60.0 + rank)
            if rank == 1:
                rrf += 0.04 * weight
            elif rank <= 3:
                rrf += 0.015 * weight
            rrf_scores[cid] = rrf_scores.get(cid, 0.0) + rrf
            det = detail_map.setdefault(cid, {})
            if key not in det or raw_sc > det[key]:
                det[key] = raw_sc

    # 1. Lexical BM25 + typo/OCR fallback across all lex queries
    lex_qs = sq.lex_queries or ([sq.raw] if sq.raw else [])
    for idx, lq in enumerate(lex_qs):
        w = 1.6 if idx == 0 else 1.0
        bm25_list, terms = bm25_candidates(store, lq, filters, limit=cand_cap)
        hl_terms.extend(terms)
        add_ranking(bm25_list, "bm25", weight=w)
        if filters.fuzzy or len(bm25_list) < max(5, limit // 2):
            tri_list = fuzzy_candidates(store, lq, filters, limit=30)
            add_ranking(tri_list, "trigram", weight=0.75 * w)

    # 2. Semantic vector retrieval across all vec & hyde queries
    vec_qs = list(sq.vec_queries)
    if not vec_qs and sq.raw:
        vec_qs.append(sq.raw)
    if sq.intent and sq.intent not in vec_qs and not sq.vec_queries:
        vec_qs.append(sq.intent)

    if _has_embeddings(store, cfg):
        try:
            for idx, vq in enumerate(vec_qs):
                w = 1.8 if idx == 0 else 1.0
                q_vec = dm.embed_query(vq)
                vec_list = _vector_candidates(store, cfg, q_vec, filters, limit=cand_cap)
                add_ranking(vec_list, "vec", weight=w)
            for hq in sq.hyde_queries:
                q_vec = dm.embed_texts([dm.format_document(hq, None)], batch_size=1)[0]
                vec_list = _vector_candidates(store, cfg, q_vec, filters, limit=cand_cap)
                add_ranking(vec_list, "hyde", weight=1.1)
        except DaemonError as exc:
            # Degrade to lexical+trigram, but say so: results are not semantic
            _warn(f"vector search skipped, results are lexical only: {exc}")

    if not rrf_scores:
        return []

    max_rrf = max(rrf_scores.values()) or 1.0
    pre_ranked = sorted(rrf_scores.items(), key=lambda x: -x[1])

    # Deduplicate highlight terms
    seen_hl: set[str] = set()
    uniq_hl = [t for t in hl_terms if not (t in seen_hl or seen_hl.add(t))]

    # 3. Cross-encoder reranking with Qwen3-Reranker-0.6B
    default_pool = max(limit, 24) if limit <= 24 else 32
    rerank_pool_size = min(len(pre_ranked), candidate_limit or default_pool)
    pool = pre_ranked[:rerank_pool_size]
    chunk_rows = store.chunks_by_ids([cid for cid, _ in pool])

    final_ranked: list[tuple[int, float, dict[str, float]]] = []
    rerank_ok = False
    if filters.rerank and pool:
        rerank_query = f"{sq.intent}\n{sq.raw}".strip() if sq.intent and sq.intent != sq.raw else sq.raw
        if not rerank_query:
            rerank_query = (vec_qs[0] if vec_qs else (lex_qs[0] if lex_qs else ""))
        doc_texts: list[str] = []
        pool_cids: list[int] = []
        for cid, _ in pool:
            row = chunk_rows.get(cid)
            if row is None:
                continue
            prefix = f"{row['doc_title']}"
            if row["heading_path"]:
                prefix += f" | {row['heading_path']}"
            doc_texts.append(f"{prefix}\n{row['text']}")
            pool_cids.append(cid)

        try:
            rr_scores = dm.rerank(rerank_query, doc_texts)
            rerank_ok = len(rr_scores) == len(pool_cids)
            if rerank_ok:
                for cid, rrs in zip(pool_cids, rr_scores):
                    row = chunk_rows[cid]
                    norm_rrf = rrf_scores[cid] / max_rrf
                    kw = _kind_multiplier(row["kind"], filters)
                    blended = (0.76 * rrs + 0.24 * norm_rrf) * kw
                    det = dict(detail_map.get(cid, {}))
                    det["rrf"] = norm_rrf
                    det["rerank"] = rrs
                    final_ranked.append((cid, blended, det))
        except DaemonError as exc:
            rerank_ok = False
            _warn(f"rerank skipped, results use fused retrieval scores only: {exc}")

    if not rerank_ok:
        for cid, rrf in pre_ranked:
            row = chunk_rows.get(cid)
            kw = _kind_multiplier(row["kind"], filters) if row is not None else 1.0
            norm_rrf = (rrf / max_rrf) * kw
            det = dict(detail_map.get(cid, {}))
            det["rrf"] = norm_rrf
            final_ranked.append((cid, norm_rrf, det))
    elif len(pre_ranked) > rerank_pool_size:
        # Append remaining tail below reranked pool if caller requested a large `-n`
        tail_rows = store.chunks_by_ids([cid for cid, _ in pre_ranked[rerank_pool_size : limit * 2]])
        for cid, rrf in pre_ranked[rerank_pool_size : limit * 2]:
            row = tail_rows.get(cid)
            kw = _kind_multiplier(row["kind"], filters) if row is not None else 1.0
            norm_rrf = (rrf / max_rrf) * 0.20 * kw
            det = dict(detail_map.get(cid, {}))
            det["rrf"] = rrf / max_rrf
            final_ranked.append((cid, norm_rrf, det))

    final_ranked.sort(key=lambda x: -x[1])
    return _assemble_hits(store, cfg, final_ranked, uniq_hl, filters, limit)


@dataclass
class PassageResult:
    docid: str
    file: str
    abs_path: str
    title: str
    citekey: str | None
    context: str
    line_start: int
    line_end: int
    total_lines: int
    text: str
    label: str = ""
    meta: dict[str, Any] = field(default_factory=dict)


def _parse_target_spec(target: str) -> tuple[str, int | None, int | None]:
    """Parse target specs:
      - `#3e2930:4130:50`  -> (doc, start=4130, count=50)
      - `#3e2930:4130-4180` -> (doc, start=4130, count=51)
      - `file.md:4130`     -> (doc, start=4130, count=None)
      - `gosnell2002`      -> (doc, None, None)
    """
    m_count = re.match(r"^(.+):(\d+):(\d+)$", target)
    if m_count:
        return m_count.group(1), int(m_count.group(2)), int(m_count.group(3))
    m_range = re.match(r"^(.+):(\d+)-(\d+)$", target)
    if m_range:
        s, e = int(m_range.group(2)), int(m_range.group(3))
        return m_range.group(1), s, max(1, e - s + 1)
    m_line = re.match(r"^(.+):(\d+)$", target)
    if m_line:
        return m_line.group(1), int(m_line.group(2)), None
    return target, None, None


def get_document_passage(
    store: Store,
    cfg: ZapiskiConfig,
    target: str,
    *,
    from_line: int | None = None,
    max_lines: int | None = None,
    full: bool = False,
    collections: list[str] | None = None,
) -> PassageResult | None:
    """Resolve `#docid`, `zapiski://col/path` (or legacy `qmd://col/path`), `citekey`, or path and return the requested line slice."""
    doc_ref, spec_start, spec_count = _parse_target_spec(target.strip())
    start_line = from_line if from_line is not None else (spec_start or 1)
    count = None if full else (max_lines if max_lines is not None else spec_count)

    row = store.find_document(doc_ref, collections)
    if row is None:
        return None

    all_lines = row["raw_text"].split("\n")
    total_lines = len(all_lines)
    s_idx = max(0, start_line - 1)
    if count is None:
        e_idx = total_lines
    else:
        e_idx = min(total_lines, s_idx + max(1, count))

    sliced = "\n".join(all_lines[s_idx:e_idx])
    col_name = row["collection"]
    rel_path = row["rel_path"]
    return PassageResult(
        docid=row["docid"],
        file=uri_for(col_name, rel_path),
        abs_path=row["abs_path"],
        title=row["title"],
        citekey=row["citekey"],
        context=resolve_context_for_file(cfg, col_name, rel_path),
        line_start=s_idx + 1,
        line_end=max(s_idx + 1, e_idx),
        total_lines=total_lines,
        text=sliced,
        label=display_label(row),
        meta=meta_dict(row),
    )
