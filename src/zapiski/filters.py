"""Search filter dataclass shared by search.py and store.py (kept separate to avoid an import cycle)."""

from __future__ import annotations

from dataclasses import dataclass, field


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
