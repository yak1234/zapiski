"""BibTeX for one document, built from its resolved metadata (the `meta_*` columns, manual overrides included)."""

from __future__ import annotations

import re
import unicodedata

from .metadata import family_name


class MetadataMissing(Exception):
    """The document has no resolved metadata yet (run `zapiski meta`)."""


_RAW_FIELDS = {"doi", "eprint", "url"}


def _escape(text: str) -> str:
    # Characters BibTeX/LaTeX treats specially are escaped; the text is otherwise as written.
    return re.sub(r"([{}\\&%_#$])", r"\\\1", text)


def _ascii_word(text: str) -> str:
    folded = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]", "", folded.lower())


def _key_part(text: str) -> str:
    """Lowercase letters/digits of a word; non-Latin words (Arabic) are kept as they are."""
    ascii_ = _ascii_word(text)
    return ascii_ or re.sub(r"[^\w]", "", text, flags=re.UNICODE).lower()


def _author(name: str) -> str:
    fam = family_name(name)
    given = re.sub(r"\s+", " ", name).strip()
    if "," in given:
        return given
    given = given[: len(given) - len(fam)].strip() if given.endswith(fam) else ""
    return f"{fam}, {given}" if given else fam


def bibtex_for(row: dict) -> tuple[str, str]:
    """`(key, bibtex)` for a document row. Raises MetadataMissing when there is no resolved title."""
    title = row.get("meta_title")
    if not title or not title.strip():
        raise MetadataMissing(f"{row.get('rel_path')} has no resolved metadata; run `zapiski meta --doc {row.get('docid')}`")
    creators = list(row.get("meta_creators") or [])
    year = row.get("meta_year")
    container = row.get("meta_container")
    doi = row.get("meta_doi")
    key = (row.get("citekey") or "").strip()
    if not key:
        first = _key_part(family_name(creators[0])) if creators else ""
        word = next((w for w in (_key_part(w) for w in re.findall(r"\w+", title)) if w), "")
        key = f"{first}{year if year else ''}{word}"
        if not key:
            raise MetadataMissing(f"{row.get('rel_path')}: no author, year or title to build a BibTeX key from")
    fields: list[tuple[str, str]] = [("title", title)]
    if creators:
        fields.append(("author", " and ".join(_author(c) for c in creators)))
    if year:
        fields.append(("year", str(year)))
    if container:
        fields.append(("journal", container))
    if doi:
        fields.append(("doi", doi))
    if row.get("meta_arxiv"):
        fields.append(("eprint", row["meta_arxiv"]))
        fields.append(("archiveprefix", "arXiv"))
    entry_type = "article" if container else "misc"
    # Identifiers go in as they are: escaping _ % # in a DOI, arXiv id or URL breaks the link biblatex makes from it.
    body = ",\n".join(f"  {name} = {{{value if name in _RAW_FIELDS else _escape(value)}}}" for name, value in fields)
    return key, f"@{entry_type}{{{key},\n{body}\n}}\n"
