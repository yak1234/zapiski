"""Keyword, phrase, prefix and typo search over the Store's `chunks` table (LanceDB full-text search).

Indexes (`ensure_indexes`):
- `title_idx`, `heading_path_idx`, `text_idx`: word indexes on the folded copies `title_folded`,
  `heading_path_folded`, `text_folded` (Store writes them with `fold_for_index`, because LanceDB's
  `ascii_folding` does not remove Arabic shadda/harakat). Queries are folded the same way.
- `text_ng_idx`: 3-gram index on the raw `text` column, for OCR-damaged words (`UEcho` for `Echo`).
  It sits on its own column because a query cannot pick between two FTS indexes on one column.

Scoring follows the SQLite FTS5 code it replaced (the former search.py `_bm25_candidates` /
`_trigram_candidates`): field weights title 4, heading_path 2, text 1; strict pass (all terms)
discount 1.0, relaxed pass (any term) discount 0.72 only when strict found fewer than `limit`;
`s / (s + 4)` x discount x kind weight; best score per chunk kept.

No error is swallowed: junk input gives an empty QueryPlan and no query runs; any LanceDB error
propagates to the caller.
"""

from __future__ import annotations

import re
import warnings
from typing import Any

from lancedb.query import BooleanQuery, FullTextOperator, MatchQuery, MultiMatchQuery, Occur, PhraseQuery

from .filters import SearchFilters
from .query_parser import QueryPlan, build_query_plan, fold_for_index
from .store import Store, sql_str

KIND_WEIGHTS: dict[str, float] = {
    "body": 1.00,
    "footnote": 0.72,
    "frontmatter": 0.55,
    "bibliography": 0.45,
    "index": 0.35,
}

WORD_COLUMNS = ("title_folded", "heading_path_folded", "text_folded")
WORD_BOOSTS = [4.0, 2.0, 1.0]
NGRAM_COLUMN = "text"

_WORD_INDEX = dict(
    base_tokenizer="simple",
    stem=False,
    remove_stop_words=False,
    ascii_folding=True,
    lower_case=True,
    with_position=True,
)
_NGRAM_INDEX = dict(base_tokenizer="ngram", ngram_min_length=3, ngram_max_length=3, ascii_folding=True)

# The FTS indexes `ensure_indexes` creates on `chunks`.
INDEX_NAMES = ("text_idx", "title_idx", "heading_path_idx", "text_ng_idx")

STRICT_DISCOUNT = 1.0
RELAXED_DISCOUNT = 0.72


def ensure_indexes(store: Store) -> None:
    """(Re)create the four FTS indexes on `chunks`. Runs under the store write lock."""
    with store.writing():
        tbl = store._table("chunks")
        with warnings.catch_warnings():
            # create_fts_index is marked deprecated in favour of create_index(config=FTS()),
            # whose table-level signature has no column argument for FTS in lancedb 0.42.
            warnings.simplefilter("ignore", DeprecationWarning)
            warnings.filterwarnings("ignore", message=".*create_fts_index is deprecated.*")
            tbl.create_fts_index("text_folded", replace=True, name="text_idx", **_WORD_INDEX)
            tbl.create_fts_index("title_folded", replace=True, name="title_idx", **_WORD_INDEX)
            tbl.create_fts_index("heading_path_folded", replace=True, name="heading_path_idx", **_WORD_INDEX)
            tbl.create_fts_index(NGRAM_COLUMN, replace=True, name="text_ng_idx", **_NGRAM_INDEX)
        store._log("ensure_indexes")


# ---------------------------------------------------------------------- query building


def _kind_multiplier(kind: str, filters: SearchFilters) -> float:
    if filters.no_kind_penalty:
        return 1.0
    return KIND_WEIGHTS.get(kind, 1.0)


def _word(term: str) -> Any:
    return MultiMatchQuery(term, list(WORD_COLUMNS), boosts=list(WORD_BOOSTS))


def _phrase(phrase: str) -> Any:
    """Every word (field-boosted, for the score) and the exact phrase in at least one field."""
    parts: list[tuple[Occur, Any]] = [(Occur.MUST, _word(w)) for w in phrase.split()]
    parts.append((Occur.MUST, BooleanQuery([(Occur.SHOULD, PhraseQuery(phrase, c)) for c in WORD_COLUMNS])))
    return BooleanQuery(parts)


def _clause(text: str) -> Any:
    return _phrase(text) if " " in text else _word(text)


def _token_regex(text: str, prefix: bool) -> str:
    """Regex for a folded word / phrase at token boundaries (prefix: open-ended last word)."""
    body = r"\W+".join(re.escape(w) for w in text.split())
    return rf"\b{body}" if prefix else rf"\b{body}\b"


def _any_field_matches(regex: str) -> str:
    lit = sql_str(regex)
    return "(" + " OR ".join(f"regexp_like({c}, {lit})" for c in WORD_COLUMNS) + ")"


def _and(*parts: str) -> str:
    return " AND ".join(f"({p})" for p in parts if p)


def _run_fts(store: Store, query: Any, where: str, cap: int, columns: list[str]) -> list[dict]:
    q = store._table("chunks").search(query, query_type="fts")
    if where:
        q = q.where(where, prefilter=True)
    return q.select([*columns, "_score"]).limit(cap).to_arrow().to_pylist()


def _run_scan(store: Store, where: str, cap: int, columns: list[str]) -> list[dict]:
    return store._table("chunks").search().where(where).select(columns).limit(cap).to_arrow().to_pylist()


# ---------------------------------------------------------------------- keyword (BM25) search


def bm25_candidates(
    store: Store,
    raw_query: str,
    filters: SearchFilters,
    limit: int = 80,
) -> tuple[list[tuple[int, float]], list[str]]:
    """Strict all-terms pass, then a relaxed any-term pass when strict found fewer than `limit`."""
    plan = build_query_plan(raw_query)
    if plan.is_empty:
        return [], plan.highlight_terms

    filter_sql = store.filter_sql(filters)
    not_prefix = [f"NOT {_any_field_matches(_token_regex(p, prefix=True))}" for p in plan.excluded_prefixes]
    excluded = [(Occur.MUST_NOT, _clause(e)) for e in plan.excluded]
    scores: dict[int, float] = {}

    def keep(rows: list[dict], discount: float) -> None:
        for r in rows:
            raw = max(0.0, float(r.get("_score") or 0.0))
            norm = (raw / (raw + 4.0)) * discount * _kind_multiplier(r["kind"], filters)
            cid = int(r["chunk_id"])
            if cid not in scores or norm > scores[cid]:
                scores[cid] = norm

    _strict_pass(store, plan, filter_sql, not_prefix, excluded, limit, keep)
    if len(scores) < limit and len(plan.relaxed_terms) >= 2:
        relaxed = BooleanQuery([(Occur.SHOULD, _clause(t)) for t in plan.relaxed_terms] + excluded)
        keep(_run_fts(store, relaxed, _and(filter_sql, *not_prefix), limit, ["chunk_id", "kind"]), RELAXED_DISCOUNT)

    ranked = sorted(scores.items(), key=lambda x: -x[1])[:limit]
    return ranked, plan.highlight_terms


def _strict_pass(store, plan: QueryPlan, filter_sql, not_prefix, excluded, limit, keep) -> None:
    musts = [(Occur.MUST, _word(t)) for t in plan.terms] + [(Occur.MUST, _phrase(p)) for p in plan.phrases]
    # LanceDB has no prefix query: a prefix is required through a regex filter on the folded
    # fields (exact, any field); the 3-gram index scores it where it occurs in the text.
    prefix_where = [_any_field_matches(_token_regex(p, prefix=True)) for p in plan.prefixes]
    prefix_scoring = [
        (Occur.SHOULD, MatchQuery(p, NGRAM_COLUMN, operator=FullTextOperator.AND)) for p in plan.prefixes if len(p) >= 3
    ]
    where = _and(filter_sql, *prefix_where, *not_prefix)
    cols = ["chunk_id", "kind"]
    if musts or prefix_scoring:
        keep(_run_fts(store, BooleanQuery(musts + prefix_scoring + excluded), where, limit, cols), STRICT_DISCOUNT)
    if not musts:
        # Prefix-only query: with no required word the 3-gram clauses become required, which
        # would miss a prefix found only in a title/heading (or one shorter than 3 letters).
        # The filter alone decides the match; chunks the FTS pass did not score get score 0.
        neg = [f"NOT {_any_field_matches(_token_regex(e, prefix=False))}" for e in plan.excluded]
        keep([{**r, "_score": 0.0} for r in _run_scan(store, _and(where, *neg), limit, cols)], STRICT_DISCOUNT)


# ---------------------------------------------------------------------- typo (fuzzy) search


def _fuzziness(term: str) -> int:
    return 1 if len(term) <= 5 else 2


def _within_distance(a: str, b: str, k: int) -> bool:
    """Levenshtein distance between a and b is at most k."""
    if abs(len(a) - len(b)) > k:
        return False
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        if min(cur) > k:
            return False
        prev = cur
    return prev[-1] <= k


def _term_in_chunk(term: str, folded: str, tokens: set[str]) -> bool:
    if term in folded:
        return True
    k = _fuzziness(term)
    return any(_within_distance(term, tok, k) for tok in tokens)


def fuzzy_candidates(
    store: Store,
    raw_query: str,
    filters: SearchFilters,
    limit: int = 40,
) -> list[tuple[int, float]]:
    """Typo / OCR pass: fuzzy word matches plus 3-gram substring matches, scored by term coverage."""
    plan = build_query_plan(raw_query)
    terms = [fold_for_index(t) for t in plan.fuzzy_terms]
    if not terms:
        return []

    clauses: list[tuple[Occur, Any]] = []
    for t in terms:
        clauses.append((Occur.SHOULD, MatchQuery(t, "text_folded", fuzziness=_fuzziness(t))))
        clauses.append((Occur.SHOULD, MatchQuery(t, NGRAM_COLUMN, operator=FullTextOperator.AND)))
    rows = _run_fts(store, BooleanQuery(clauses), store.filter_sql(filters), limit * 2, ["chunk_id", "kind", "text_folded"])

    scored: list[tuple[int, float]] = []
    for r in rows:
        folded = r["text_folded"]
        tokens = set(re.findall(r"[^\W_]+", folded))
        matched = sum(1 for t in terms if _term_in_chunk(t, folded, tokens))
        if matched == 0:
            continue
        coverage = matched / len(terms)
        raw = max(0.0, float(r["_score"]))
        bm = raw / (raw + 6.0)
        scored.append((int(r["chunk_id"]), (0.65 * coverage + 0.35 * bm) * _kind_multiplier(r["kind"], filters)))

    scored.sort(key=lambda x: -x[1])
    return scored[:limit]
