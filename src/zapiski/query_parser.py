"""Keyword query plan parser (backend-neutral) plus backward-compatible multi-line QMD DSL parser."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field

# Arabic harakat, shadda, sukun, maddah/hamza marks (U+064B-U+065F) and superscript alef (U+0670).
# unicodedata.combining() already reports all of them as combining; listed explicitly so the
# Arabic folding does not depend on that.
_ARABIC_MARKS = frozenset(chr(c) for c in range(0x064B, 0x0660)) | {"\u0670"}


# Letters NFKD does not decompose but LanceDB's (tantivy's) `ascii_folding` expands; folded the
# same way here so the stored `*_folded` columns, prefix regexes and typo checks agree with the
# word index (otherwise `oeuv*` misses `œuvre` and `coeur` fails the typo check on `cœur`).
_LIGATURES = str.maketrans({"œ": "oe", "Œ": "OE", "æ": "ae", "Æ": "AE", "ß": "ss", "ẞ": "SS"})


def fold_text(text: str) -> str:
    """Fold Unicode diacritics (Latin accents, Arabic marks), the ligatures œ/æ/ß and typographic
    quotes/dashes for matching."""
    text = text.translate(_LIGATURES)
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
    """Split a fragment into folded, lowercased Unicode word tokens (Latin, French, Arabic, ...)."""
    folded = fold_text(fragment).lower()
    # Keep Unicode letters and digits (works for Latin, French, Arabic, etc.)
    return re.findall(r"[^\W_]+", folded, flags=re.UNICODE)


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
    """Parse arbitrary user text into a QueryPlan (elisions, hyphenated compounds, quoted
    phrases, `-negation`, `prefix*`; stray AND/OR/NOT/NEAR ignored).

    Junk input (punctuation, quotes, stop words or negations only) gives an empty plan.
    No term list is capped.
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
        # A prefix marker only applies to a single word.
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
    # Stop words alone carry no search intent: empty plan.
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
