"""Chunk-level BM25, trigram OCR fallback, BLAS vector cosine, RRF fusion, Qwen3 reranking, and exact snippets."""

from __future__ import annotations

import re
import sqlite3
import sys
from dataclasses import dataclass, field
from typing import Sequence

import numpy as np

from .config import QmdConfig, resolve_context_for_file
from .daemon import DaemonError, LlamaDaemonManager
from .query_parser import (
    StructuredQuery,
    build_fts_query,
    build_trigram_match,
    fold_text,
    parse_structured_query,
)

KIND_WEIGHTS: dict[str, float] = {
    "body": 1.00,
    "footnote": 0.72,
    "frontmatter": 0.55,
    "bibliography": 0.45,
    "index": 0.35,
}


@dataclass
class SearchFilters:
    collections: list[str] | None = None
    doc_filter: str | None = None  # citekey, docid (#abc123), or path substring
    exclude_kinds: set[str] = field(default_factory=set)
    include_kinds: set[str] | None = None
    per_doc: int | None = None
    min_score: float = 0.0
    context_lines: int = 3
    fuzzy: bool = False
    rerank: bool = True
    no_kind_penalty: bool = False


@dataclass
class SearchHit:
    chunk_id: int
    doc_id: int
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


def _build_where_clause(filters: SearchFilters) -> tuple[str, list[object]]:
    clauses: list[str] = []
    params: list[object] = []

    if filters.collections:
        ph = ",".join("?" for _ in filters.collections)
        clauses.append(f"d.collection IN ({ph})")
        params.extend(filters.collections)

    if filters.doc_filter:
        df = filters.doc_filter.strip()
        if df.startswith("#"):
            clauses.append("d.docid_short = ?")
            params.append(df)
        elif df.startswith("qmd://"):
            rest = df[len("qmd://") :]
            if "/" in rest:
                col_part, path_part = rest.split("/", 1)
                clauses.append("d.collection = ? AND d.rel_path = ?")
                params.extend([col_part, path_part])
            else:
                clauses.append("d.collection = ?")
                params.append(rest)
        else:
            clauses.append("(LOWER(COALESCE(d.citekey, '')) = LOWER(?) OR LOWER(d.rel_path) LIKE LOWER(?) OR LOWER(d.title) LIKE LOWER(?))")
            like = f"%{df}%"
            params.extend([df, like, like])

    if filters.include_kinds:
        ph = ",".join("?" for _ in filters.include_kinds)
        clauses.append(f"c.kind IN ({ph})")
        params.extend(sorted(filters.include_kinds))

    if filters.exclude_kinds:
        ph = ",".join("?" for _ in filters.exclude_kinds)
        clauses.append(f"c.kind NOT IN ({ph})")
        params.extend(sorted(filters.exclude_kinds))

    if not clauses:
        return "", params
    return " AND " + " AND ".join(clauses), params


def _warn(msg: str) -> None:
    print(f"[qmd] warning: {msg}", file=sys.stderr)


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


def _fetch_chunk_rows(con: sqlite3.Connection, chunk_ids: Sequence[int]) -> dict[int, sqlite3.Row]:
    if not chunk_ids:
        return {}
    ph = ",".join("?" for _ in chunk_ids)
    rows = con.execute(
        f"""
        SELECT c.chunk_id, c.doc_id, c.kind, c.heading_path, c.text,
               c.line_start, c.line_end, c.page_num,
               d.collection, d.rel_path, d.abs_path, d.docid_short, d.title,
               d.citekey, d.authors, d.year
        FROM chunks c
        JOIN documents d ON d.doc_id = c.doc_id
        WHERE c.chunk_id IN ({ph})
        """,
        list(chunk_ids),
    ).fetchall()
    return {int(r["chunk_id"]): r for r in rows}


def _bm25_candidates(
    con: sqlite3.Connection,
    raw_query: str,
    filters: SearchFilters,
    limit: int = 80,
) -> tuple[list[tuple[int, float]], list[str]]:
    """Run safe chunk-level FTS5 BM25 (strict AND first, then relaxed OR supplement)."""
    plan = build_fts_query(raw_query)
    if not plan.strict_match:
        return [], plan.highlight_terms

    where_extra, extra_params = _build_where_clause(filters)
    scores: dict[int, float] = {}

    def run_match(match_expr: str, discount: float, cap: int) -> None:
        try:
            rows = con.execute(
                f"""
                SELECT c.chunk_id, c.kind, bm25(chunks_fts, 4.0, 2.0, 1.0) AS raw_bm25
                FROM chunks_fts
                JOIN chunks c ON c.chunk_id = chunks_fts.rowid
                JOIN documents d ON d.doc_id = c.doc_id
                WHERE chunks_fts MATCH ?{where_extra}
                ORDER BY raw_bm25 ASC
                LIMIT ?
                """,
                [match_expr, *extra_params, cap],
            ).fetchall()
        except sqlite3.OperationalError:
            return
        for r in rows:
            cid = int(r["chunk_id"])
            # SQLite bm25() is negative (more negative = better match). Map smoothly to (0, 1].
            neg = max(0.0, -float(r["raw_bm25"]))
            norm = (neg / (neg + 4.0)) * discount * _kind_multiplier(r["kind"], filters)
            if cid not in scores or norm > scores[cid]:
                scores[cid] = norm

    run_match(plan.strict_match, discount=1.0, cap=limit)
    if len(scores) < limit and plan.relaxed_match:
        run_match(plan.relaxed_match, discount=0.72, cap=limit)

    ranked = sorted(scores.items(), key=lambda x: -x[1])[:limit]
    return ranked, plan.highlight_terms


def _trigram_candidates(
    con: sqlite3.Connection,
    raw_query: str,
    filters: SearchFilters,
    limit: int = 40,
) -> list[tuple[int, float]]:
    """Run FTS5 trigram substring lookup to catch OCR typos (e.g. `UEcho` for `Echo`)."""
    plan = build_fts_query(raw_query)
    tri_expr = build_trigram_match(plan.trigram_terms)
    if not tri_expr:
        return []

    where_extra, extra_params = _build_where_clause(filters)
    try:
        rows = con.execute(
            f"""
            SELECT c.chunk_id, c.kind, c.text, bm25(chunks_trigram) AS raw_bm25
            FROM chunks_trigram
            JOIN chunks c ON c.chunk_id = chunks_trigram.rowid
            JOIN documents d ON d.doc_id = c.doc_id
            WHERE chunks_trigram MATCH ?{where_extra}
            ORDER BY raw_bm25 ASC
            LIMIT ?
            """,
            [tri_expr, *extra_params, limit * 2],
        ).fetchall()
    except sqlite3.OperationalError:
        return []

    # Score by how many distinctive query substrings appear inside the chunk
    terms = [t.lower() for t in plan.trigram_terms]
    scored: list[tuple[int, float]] = []
    for r in rows:
        folded = fold_text(r["text"]).lower()
        matched_terms = sum(1 for t in terms if t in folded)
        if matched_terms == 0:
            continue
        coverage = matched_terms / max(1, len(terms))
        neg = max(0.0, -float(r["raw_bm25"]))
        bm = neg / (neg + 6.0)
        sc = (0.65 * coverage + 0.35 * bm) * _kind_multiplier(r["kind"], filters)
        scored.append((int(r["chunk_id"]), sc))

    scored.sort(key=lambda x: -x[1])
    return scored[:limit]


def _vector_candidates(
    con: sqlite3.Connection,
    cfg: QmdConfig,
    query_vec: np.ndarray,
    filters: SearchFilters,
    limit: int = 80,
) -> list[tuple[int, float]]:
    """Fast BLAS cosine search over float16 L2-normalized chunk embeddings in SQLite."""
    where_extra, extra_params = _build_where_clause(filters)
    rows = con.execute(
        f"""
        SELECT e.chunk_id, e.dim, e.vec, c.kind
        FROM chunk_embeddings e
        JOIN chunks c ON c.chunk_id = e.chunk_id
        JOIN documents d ON d.doc_id = c.doc_id
        WHERE e.model_id = ?{where_extra}
        """,
        [cfg.embed_model, *extra_params],
    ).fetchall()
    if not rows:
        return []

    dim = int(rows[0]["dim"])
    if query_vec.shape[0] != dim:
        return []

    n = len(rows)
    chunk_ids = np.empty(n, dtype=np.int64)
    kind_mults = np.empty(n, dtype=np.float32)
    mat = np.empty((n, dim), dtype=np.float32)

    for i, r in enumerate(rows):
        chunk_ids[i] = int(r["chunk_id"])
        kind_mults[i] = _kind_multiplier(r["kind"], filters)
        mat[i] = np.frombuffer(r["vec"], dtype=np.float16)

    sims = mat @ query_vec.astype(np.float32)
    # Clamp cosine similarity to [0, 1] and apply kind weighting
    weighted = np.clip(sims, 0.0, 1.0) * kind_mults

    k = min(limit, n)
    if k < n:
        top_idx = np.argpartition(-weighted, k - 1)[:k]
        top_idx = top_idx[np.argsort(-weighted[top_idx])]
    else:
        top_idx = np.argsort(-weighted)

    return [(int(chunk_ids[i]), float(weighted[i])) for i in top_idx if weighted[i] > 0.0]


def _assemble_hits(
    con: sqlite3.Connection,
    cfg: QmdConfig,
    ranked_items: Sequence[tuple[int, float, dict[str, float]]],
    highlight_terms: Sequence[str],
    filters: SearchFilters,
    limit: int,
) -> list[SearchHit]:
    if not ranked_items:
        return []

    chunk_map = _fetch_chunk_rows(con, [cid for cid, _, _ in ranked_items])
    per_doc_counts: dict[int, int] = {}
    hits: list[SearchHit] = []

    for cid, score, detail_scores in ranked_items:
        if score < filters.min_score:
            continue
        row = chunk_map.get(cid)
        if row is None:
            continue
        doc_id = int(row["doc_id"])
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
                docid=row["docid_short"],
                collection=col_name,
                rel_path=rel_path,
                file=f"qmd://{col_name}/{rel_path}",
                title=row["title"],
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
            )
        )
        if len(hits) >= limit:
            break

    return hits


def search_bm25(
    con: sqlite3.Connection,
    cfg: QmdConfig,
    query: str,
    filters: SearchFilters,
    limit: int = 10,
) -> list[SearchHit]:
    """Chunk-level BM25 search with automatic trigram OCR-typo fallback."""
    cand_cap = max(limit * 4, 60)
    bm25_list, hl_terms = _bm25_candidates(con, query, filters, limit=cand_cap)

    combined: dict[int, tuple[float, dict[str, float]]] = {
        cid: (sc, {"bm25": sc}) for cid, sc in bm25_list
    }

    if filters.fuzzy or len(combined) < max(3, limit // 2):
        tri_list = _trigram_candidates(con, query, filters, limit=max(limit * 2, 30))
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
    return _assemble_hits(con, cfg, ranked, hl_terms, filters, limit)


def search_vector(
    con: sqlite3.Connection,
    cfg: QmdConfig,
    query: str,
    filters: SearchFilters,
    limit: int = 10,
    daemon: LlamaDaemonManager | None = None,
) -> list[SearchHit]:
    """Pure semantic vector search over chunk embeddings via warm Metal daemon."""
    dm = daemon or LlamaDaemonManager(cfg)
    q_vec = dm.embed_query(query)
    cand_cap = max(limit * 4, 60)
    vec_list = _vector_candidates(con, cfg, q_vec, filters, limit=cand_cap)
    plan = build_fts_query(query)
    ranked = [(cid, sc, {"vec": sc}) for cid, sc in vec_list]
    return _assemble_hits(con, cfg, ranked, plan.highlight_terms, filters, limit)


def search_hybrid(
    con: sqlite3.Connection,
    cfg: QmdConfig,
    sq: StructuredQuery,
    filters: SearchFilters,
    limit: int = 10,
    daemon: LlamaDaemonManager | None = None,
    candidate_limit: int | None = None,
) -> list[SearchHit]:
    """Full hybrid retrieval: chunk BM25 + trigram OCR fallback + vector cosine -> RRF -> Qwen3 rerank."""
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

    # 1. Lexical BM25 + trigram fallback across all lex queries
    lex_qs = sq.lex_queries or ([sq.raw] if sq.raw else [])
    for idx, lq in enumerate(lex_qs):
        w = 1.6 if idx == 0 else 1.0
        bm25_list, terms = _bm25_candidates(con, lq, filters, limit=cand_cap)
        hl_terms.extend(terms)
        add_ranking(bm25_list, "bm25", weight=w)
        if filters.fuzzy or len(bm25_list) < max(5, limit // 2):
            tri_list = _trigram_candidates(con, lq, filters, limit=30)
            add_ranking(tri_list, "trigram", weight=0.75 * w)

    # 2. Semantic vector retrieval across all vec & hyde queries
    vec_qs = list(sq.vec_queries)
    if not vec_qs and sq.raw:
        vec_qs.append(sq.raw)
    if sq.intent and sq.intent not in vec_qs and not sq.vec_queries:
        vec_qs.append(sq.intent)

    has_embeddings = con.execute(
        "SELECT 1 FROM chunk_embeddings WHERE model_id = ? LIMIT 1", (cfg.embed_model,)
    ).fetchone() is not None

    if has_embeddings:
        try:
            for idx, vq in enumerate(vec_qs):
                w = 1.8 if idx == 0 else 1.0
                q_vec = dm.embed_query(vq)
                vec_list = _vector_candidates(con, cfg, q_vec, filters, limit=cand_cap)
                add_ranking(vec_list, "vec", weight=w)
            for hq in sq.hyde_queries:
                q_vec = dm.embed_texts([dm.format_document(hq, None)], batch_size=1)[0]
                vec_list = _vector_candidates(con, cfg, q_vec, filters, limit=cand_cap)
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
    chunk_rows = _fetch_chunk_rows(con, [cid for cid, _ in pool])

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
            prefix = f"{row['title']}"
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
        tail_rows = _fetch_chunk_rows(con, [cid for cid, _ in pre_ranked[rerank_pool_size : limit * 2]])
        for cid, rrf in pre_ranked[rerank_pool_size : limit * 2]:
            row = tail_rows.get(cid)
            kw = _kind_multiplier(row["kind"], filters) if row is not None else 1.0
            norm_rrf = (rrf / max_rrf) * 0.20 * kw
            det = dict(detail_map.get(cid, {}))
            det["rrf"] = rrf / max_rrf
            final_ranked.append((cid, norm_rrf, det))

    final_ranked.sort(key=lambda x: -x[1])
    return _assemble_hits(con, cfg, final_ranked, uniq_hl, filters, limit)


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
    con: sqlite3.Connection,
    cfg: QmdConfig,
    target: str,
    *,
    from_line: int | None = None,
    max_lines: int | None = None,
    full: bool = False,
    collections: list[str] | None = None,
) -> PassageResult | None:
    """Resolve `#docid`, `qmd://col/path`, `citekey`, or path and return the requested line slice."""
    doc_ref, spec_start, spec_count = _parse_target_spec(target.strip())
    start_line = from_line if from_line is not None else (spec_start or 1)
    count = None if full else (max_lines if max_lines is not None else spec_count)

    row: sqlite3.Row | None = None
    col_filter_sql = ""
    col_params: list[object] = []
    if collections:
        ph = ",".join("?" for _ in collections)
        col_filter_sql = f" AND collection IN ({ph})"
        col_params.extend(collections)

    if doc_ref.startswith("#"):
        row = con.execute(
            f"SELECT * FROM documents WHERE docid_short = ?{col_filter_sql} LIMIT 1",
            [doc_ref, *col_params],
        ).fetchone()
    elif doc_ref.startswith("qmd://"):
        rest = doc_ref[len("qmd://") :]
        if "/" in rest:
            col_name, rel_path = rest.split("/", 1)
            row = con.execute(
                "SELECT * FROM documents WHERE collection = ? AND rel_path = ? LIMIT 1",
                (col_name, rel_path),
            ).fetchone()
    else:
        # 1. Exact citekey match
        row = con.execute(
            f"SELECT * FROM documents WHERE LOWER(COALESCE(citekey, '')) = LOWER(?){col_filter_sql} LIMIT 1",
            [doc_ref, *col_params],
        ).fetchone()
        # 2. collection/rel_path match
        if row is None and "/" in doc_ref:
            col_name, rel_path = doc_ref.split("/", 1)
            row = con.execute(
                "SELECT * FROM documents WHERE collection = ? AND rel_path = ? LIMIT 1",
                (col_name, rel_path),
            ).fetchone()
        # 3. Exact rel_path match
        if row is None:
            row = con.execute(
                f"SELECT * FROM documents WHERE rel_path = ?{col_filter_sql} LIMIT 1",
                [doc_ref, *col_params],
            ).fetchone()
        # 4. Safe literal substring match (no SQL LIKE wildcards leaking `_` or `%`)
        if row is None:
            all_docs = con.execute(
                f"SELECT doc_id, rel_path, title FROM documents WHERE 1=1{col_filter_sql}",
                col_params,
            ).fetchall()
            needle = doc_ref.lower()
            for cand in all_docs:
                if needle in cand["rel_path"].lower() or needle in cand["title"].lower():
                    row = con.execute("SELECT * FROM documents WHERE doc_id = ?", (cand["doc_id"],)).fetchone()
                    break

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
        docid=row["docid_short"],
        file=f"qmd://{col_name}/{rel_path}",
        abs_path=row["abs_path"],
        title=row["title"],
        citekey=row["citekey"],
        context=resolve_context_for_file(cfg, col_name, rel_path),
        line_start=s_idx + 1,
        line_end=max(s_idx + 1, e_idx),
        total_lines=total_lines,
        text=sliced,
    )
