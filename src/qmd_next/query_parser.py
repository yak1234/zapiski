"""Safe FTS5 & trigram query parser plus backward-compatible multi-line QMD DSL parser."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field


# Arabic harakat, shadda, sukun, maddah/hamza marks (U+064B-U+065F) and superscript alef (U+0670).
# unicodedata.combining() already reports all of them as combining; listed explicitly so the
# Arabic folding does not depend on that.
_ARABIC_MARKS = frozenset(chr(c) for c in range(0x064B, 0x0660)) | {"\u0670"}


def fold_text(text: str) -> str:
    """Fold Unicode diacritics (Latin accents, Arabic marks) and typographic quotes/dashes for matching."""
    text = text.replace("\u2019", "'").replace("\u2018", "'").replace("\u201c", '"').replace("\u201d", '"')
    text = text.replace("\u2014", "-").replace("\u2013", "-")
    nfkd = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch) and ch not in _ARABIC_MARKS)


def fold_for_index(text: str) -> str:
    """Search form of a stored text: folded and lowercased (the `*_folded` chunk columns)."""
    return fold_text(text).lower()


_TOKEN_RE = re.compile(r'"([^"]+)"|(\S+)')
_STOPWORDS = {
    "the", "and", "for", "with", "from", "that", "this", "what", "when", "where", "which",
    "who", "how", "about", "into", "their", "there", "these", "those", "were", "have", "has",
    "had", "been", "being", "also", "than", "then", "does", "did", "are", "was", "not",
    "les", "des", "une", "dans", "pour", "avec", "sur", "par", "est", "sont", "qui", "que",
}


def _fts_words(fragment: str) -> list[str]:
    """Split a fragment into safe alphanumeric/Arabic/Unicode word tokens for FTS5 unicode61."""
    folded = fold_text(fragment).lower()
    # Keep Unicode letters and digits (works for Latin, French, Arabic, etc.)
    return re.findall(r"[^\W_]+", folded, flags=re.UNICODE)


def _quote_fts_term(words: list[str], prefix: bool = False) -> str | None:
    if not words:
        return None
    if len(words) == 1:
        w = words[0].replace('"', "")
        return f'"{w}"*' if prefix else f'"{w}"'
    phrase = " ".join(w.replace('"', "") for w in words)
    return f'"{phrase}"'


@dataclass
class FtsQueryPlan:
    strict_match: str | None     # AND over all terms/phrases
    relaxed_match: str | None    # OR over meaningful terms (fallback for long queries)
    highlight_terms: list[str]   # Lowercase diacritic-folded tokens for snippet centering
    trigram_terms: list[str]     # Distinctive >=3-char substrings for OCR typo fallback


def build_fts_query(raw_query: str) -> FtsQueryPlan:
    """Parse arbitrary user text into safe FTS5 MATCH expressions that can never throw syntax errors."""
    raw = fold_text(raw_query).strip()
    if not raw:
        return FtsQueryPlan(None, None, [], [])

    pos_clauses: list[str] = []
    neg_clauses: list[str] = []
    or_terms: list[str] = []
    highlight: list[str] = []
    trigram: list[str] = []

    for m in _TOKEN_RE.finditer(raw):
        quoted, bare = m.group(1), m.group(2)
        if quoted is not None:
            words = _fts_words(quoted)
            clause = _quote_fts_term(words)
            if clause:
                pos_clauses.append(clause)
                or_terms.append(clause)
                highlight.extend(words)
                for w in words:
                    if len(w) >= 4 and w not in _STOPWORDS:
                        trigram.append(w)
            continue

        assert bare is not None
        # Skip raw FTS boolean keywords if typed by accident
        if bare.upper() in ("AND", "OR", "NOT", "NEAR"):
            continue

        is_neg = bare.startswith("-") and len(bare) > 1
        token = bare[1:] if is_neg else bare
        is_prefix = token.endswith("*") and len(token) > 2
        if is_prefix:
            token = token[:-1]

        # Handle French/Arabic contractions & hyphenated compounds like L'Echo, d'Alger, al-Umma
        # Drop single-char French elisions (l', d', c', s', n', qu') from strict phrase if followed by a longer word
        elision_parts = re.split(r"['’]", token)
        if len(elision_parts) >= 2 and len(elision_parts[0]) <= 2 and len(elision_parts[-1]) >= 3:
            words = _fts_words(elision_parts[-1])
        else:
            words = _fts_words(token)

        clause = _quote_fts_term(words, prefix=is_prefix)
        if not clause:
            continue

        if is_neg:
            neg_clauses.append(clause)
        else:
            pos_clauses.append(clause)
            for w in words:
                highlight.append(w)
                if len(w) >= 3 and w not in _STOPWORDS:
                    or_terms.append(f'"{w}"')
                if len(w) >= 4 and w not in _STOPWORDS:
                    trigram.append(w)
            if len(words) > 1:
                or_terms.append(clause)

    # Deduplicate while preserving order
    def dedup(items: list[str]) -> list[str]:
        seen: set[str] = set()
        out: list[str] = []
        for x in items:
            if x not in seen:
                seen.add(x)
                out.append(x)
        return out

    pos_clauses = dedup(pos_clauses)
    neg_clauses = dedup(neg_clauses)
    or_terms = dedup(or_terms)
    highlight = dedup(highlight)
    trigram = dedup(trigram)

    if not pos_clauses:
        return FtsQueryPlan(None, None, highlight, trigram)

    strict = " AND ".join(pos_clauses)
    if neg_clauses:
        strict = f"({strict}) " + " ".join(f"NOT {nc}" for nc in neg_clauses)

    # Relaxed OR query for multi-word natural-language queries
    relaxed: str | None = None
    if len(or_terms) >= 2:
        # Cap to top 12 longest/distinctive terms so FTS5 stays super fast
        picked = sorted(or_terms, key=lambda s: -len(s))[:12]
        relaxed = " OR ".join(picked)
        if neg_clauses:
            relaxed = f"({relaxed}) " + " ".join(f"NOT {nc}" for nc in neg_clauses)

    return FtsQueryPlan(
        strict_match=strict,
        relaxed_match=relaxed,
        highlight_terms=highlight,
        trigram_terms=trigram[:6],
    )


def build_trigram_match(terms: list[str]) -> str | None:
    """Build a safe FTS5 trigram MATCH expression from >=3-char substrings.

    For OCR typos like `UEcho` vs `echo`, querying `"echo" OR "alger"` on the trigram index
    finds substring matches even when leading/trailing letters were corrupted by OCR.
    """
    usable = []
    for t in terms:
        clean = re.sub(r'["*\\]', "", t).strip()
        if len(clean) >= 4:
            usable.append(f'"{clean}"')
    if not usable:
        return None
    if len(usable) >= 2:
        # Prefer chunks matching the two most distinctive terms, or fall back to OR
        return " OR ".join(usable[:5])
    return usable[0]


@dataclass
class QueryPlan:
    """Backend-neutral keyword query. Every string is diacritic-folded and lowercased.

    terms / phrases / prefixes must all match (strict pass); relaxed_terms are the any-term
    pass (single words or space-joined phrases); excluded / excluded_prefixes must not match.
    """

    terms: list[str]
    phrases: list[str]              # space-joined multi-word phrases
    excluded: list[str]             # words or space-joined phrases
    highlight_terms: list[str]
    fuzzy_terms: list[str]          # >=4 chars, not stop words: typo pass
    prefixes: list[str] = field(default_factory=list)
    excluded_prefixes: list[str] = field(default_factory=list)
    relaxed_terms: list[str] = field(default_factory=list)

    @property
    def is_empty(self) -> bool:
        return not (self.terms or self.phrases or self.prefixes)


def _dedup(items: list[str]) -> list[str]:
    return list(dict.fromkeys(items))


def build_query_plan(raw_query: str) -> QueryPlan:
    """Parse arbitrary user text into a QueryPlan, with the same rules as `build_fts_query`.

    Junk input (punctuation, quotes, stop words or negations only) gives an empty plan.
    Unlike `build_fts_query`, no term list is capped.
    """
    empty = QueryPlan([], [], [], [], [])
    raw = fold_text(raw_query).strip()
    if not raw:
        return empty

    terms: list[str] = []
    phrases: list[str] = []
    prefixes: list[str] = []
    excluded: list[str] = []
    excluded_prefixes: list[str] = []
    relaxed: list[str] = []
    highlight: list[str] = []
    fuzzy: list[str] = []

    def add_positive(words: list[str], prefix: bool = False) -> None:
        if len(words) > 1:
            phrases.append(" ".join(words))
        elif prefix:
            prefixes.append(words[0])
        else:
            terms.append(words[0])

    for m in _TOKEN_RE.finditer(raw):
        quoted, bare = m.group(1), m.group(2)
        if quoted is not None:
            words = _fts_words(quoted)
            if not words:
                continue
            add_positive(words)
            relaxed.append(" ".join(words))
            highlight.extend(words)
            fuzzy.extend(w for w in words if len(w) >= 4 and w not in _STOPWORDS)
            continue

        assert bare is not None
        if bare.upper() in ("AND", "OR", "NOT", "NEAR"):
            continue

        is_neg = bare.startswith("-") and len(bare) > 1
        token = bare[1:] if is_neg else bare
        is_prefix = token.endswith("*") and len(token) > 2
        if is_prefix:
            token = token[:-1]

        elision_parts = re.split(r"['\u2019]", token)
        if len(elision_parts) >= 2 and len(elision_parts[0]) <= 2 and len(elision_parts[-1]) >= 3:
            words = _fts_words(elision_parts[-1])
        else:
            words = _fts_words(token)
        if not words:
            continue
        # A prefix marker only applies to a single word (FTS5 quoted a phrase without it).
        prefix = is_prefix and len(words) == 1

        if is_neg:
            (excluded_prefixes if prefix else excluded).append(" ".join(words))
            continue

        add_positive(words, prefix=prefix)
        for w in words:
            highlight.append(w)
            if len(w) >= 3 and w not in _STOPWORDS:
                relaxed.append(w)
            if len(w) >= 4 and w not in _STOPWORDS:
                fuzzy.append(w)
        if len(words) > 1:
            relaxed.append(" ".join(words))

    terms = _dedup(terms)
    phrases = _dedup(phrases)
    prefixes = _dedup(prefixes)
    # Stop words alone carry no search intent (and FTS5 needed a real term): empty plan.
    if not phrases and not prefixes and all(t in _STOPWORDS for t in terms):
        return empty

    return QueryPlan(
        terms=terms,
        phrases=phrases,
        excluded=_dedup(excluded),
        highlight_terms=_dedup(highlight),
        fuzzy_terms=_dedup(fuzzy),
        prefixes=prefixes,
        excluded_prefixes=_dedup(excluded_prefixes),
        relaxed_terms=_dedup(relaxed),
    )


@dataclass
class StructuredQuery:
    raw: str = ""
    intent: str = ""
    lex_queries: list[str] = field(default_factory=list)
    vec_queries: list[str] = field(default_factory=list)
    hyde_queries: list[str] = field(default_factory=list)


_DSL_LINE_RE = re.compile(r"^\s*(intent|lex|vec|hyde)\s*:\s*(.+?)\s*$", re.IGNORECASE)


def parse_structured_query(
    positional: str | None = None,
    *,
    intent: str | None = None,
    lex: list[str] | None = None,
    vec: list[str] | None = None,
    hyde: list[str] | None = None,
) -> StructuredQuery:
    """Parse either typed CLI flags OR upstream QMD's multi-line `intent:/lex:/vec:` DSL."""
    sq = StructuredQuery(raw=(positional or "").strip())

    if positional:
        lines = [l for l in positional.splitlines() if l.strip()]
        dsl_hits = [(_DSL_LINE_RE.match(l), l) for l in lines]
        if any(m is not None for m, _ in dsl_hits):
            for m, line in dsl_hits:
                if m is None:
                    sq.lex_queries.append(line.strip())
                    sq.vec_queries.append(line.strip())
                    continue
                kind = m.group(1).lower()
                val = m.group(2).strip()
                if not val:
                    continue
                if kind == "intent":
                    sq.intent = f"{sq.intent} {val}".strip() if sq.intent else val
                elif kind == "lex":
                    sq.lex_queries.append(val)
                elif kind == "vec":
                    sq.vec_queries.append(val)
                elif kind == "hyde":
                    sq.hyde_queries.append(val)
        else:
            sq.lex_queries.append(sq.raw)
            sq.vec_queries.append(sq.raw)

    if intent:
        sq.intent = intent.strip()
    for q in lex or []:
        if q.strip():
            sq.lex_queries.append(q.strip())
    for q in vec or []:
        if q.strip():
            sq.vec_queries.append(q.strip())
    for q in hyde or []:
        if q.strip():
            sq.hyde_queries.append(q.strip())

    # If user gave only --vec or --hyde, still derive a raw fallback for reranking
    if not sq.raw:
        sq.raw = (
            (sq.vec_queries[0] if sq.vec_queries else "")
            or (sq.lex_queries[0] if sq.lex_queries else "")
            or sq.intent
            or (sq.hyde_queries[0] if sq.hyde_queries else "")
        )
    return sq
