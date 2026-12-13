"""Clean, Zotero-style paper names (`Asseraf 2019 — Electric News in Colonial Algeria`).

For each document, `resolve` tries in order and records which one gave the metadata (`meta_source`):

1. `bib`: the linked BibTeX entry (by citekey, from `bib_entries`). No network.
2. `crossref` / `arxiv`: a DOI or arXiv id found in the front matter, the title, the file name, or
   the first 200 lines of the text. An id found only in the body text is applied only when the
   looked-up title appears in those lines (or matches the parsed title), so a DOI of a cited paper
   is never taken for the document's own.
3. `openalex`: a title search, applied only at normalised title similarity >= 0.9 and when the
   first author and year agree with what is known (see `_openalex_accepts`).
4. `parsed`: what parsing found, cleaned (`clean_title`), creators reduced to family names.

`manual` (set by `zapiski meta --set`) is never overwritten. Metadata is stored in the documents
table only; the user's files are never written.

HTTP: stdlib `urllib`, sequential, 10 s timeout, User-Agent `zapiski/<version>` and nothing about
the user. A failed lookup is never silent: `resolve_all` reports the documents left unresolved;
they keep their cleaned parsed name (`meta_source=parsed`, `meta_checked_at` null, so the next
`zapiski meta` retries them).
"""

from __future__ import annotations

import difflib
import html
import json
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from dataclasses import dataclass, field
from typing import Any, Protocol

import yaml

from . import __version__
from .query_parser import fold_for_index
from .store import META_FIELDS, Store, uri_for

TIMEOUT = 10.0
HEAD_LINES = 200
OPENALEX_MIN_SIMILARITY = 0.9
OPENALEX_TITLE_LINES = 60

CROSSREF_URL = "https://api.crossref.org/works/{doi}"
ARXIV_URL = "https://export.arxiv.org/api/query?id_list={id}"
OPENALEX_URL = "https://api.openalex.org/works?search={query}&per-page=5"

# ---------------------------------------------------------------------- HTTP


class NotFound(Exception):
    """The service does not know this identifier (HTTP 404). Not a network failure."""


class Http(Protocol):
    def get_json(self, url: str, timeout: float) -> dict: ...

    def get_text(self, url: str, timeout: float) -> str: ...


class UrllibHttp:
    """Sequential GETs with the stdlib. Waits between requests to one host as each service asks
    (arXiv: one request every 3 seconds)."""

    MIN_INTERVAL = {"export.arxiv.org": 3.0, "api.openalex.org": 1.0}
    RETRY_AFTER_CAP = 30.0

    def __init__(self) -> None:
        self._last: dict[str, float] = {}

    def _get(self, url: str, timeout: float, accept: str) -> bytes:
        host = urllib.parse.urlsplit(url).hostname or ""
        last = self._last.get(host)
        if last is not None:
            wait = self.MIN_INTERVAL.get(host, 0.0) - (time.monotonic() - last)
            if wait > 0:
                time.sleep(wait)
        req = urllib.request.Request(url, headers={"User-Agent": f"zapiski/{__version__}", "Accept": accept})
        retried = False
        while True:
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    return resp.read()
            except urllib.error.HTTPError as exc:
                if exc.code == 404:
                    raise NotFound(url) from exc
                if exc.code == 429 and not retried:
                    retried = True
                    try:
                        delay = float((exc.headers or {}).get("Retry-After", ""))
                    except (TypeError, ValueError):
                        delay = self.MIN_INTERVAL.get(host, 0.0) or 1.0
                    time.sleep(min(max(delay, 0.0), self.RETRY_AFTER_CAP))
                    continue
                raise
            finally:
                self._last[host] = time.monotonic()

    def get_json(self, url: str, timeout: float) -> dict:
        return json.loads(self._get(url, timeout, "application/json").decode("utf-8"))

    def get_text(self, url: str, timeout: float) -> str:
        return self._get(url, timeout, "application/atom+xml, text/xml").decode("utf-8")


class Offline(OSError):
    """A lookup skipped because an earlier request in this run failed at the network level."""


def is_network_error(exc: BaseException) -> bool:
    """Connection refused, DNS failure, timeout... (an HTTP error status is not one)."""
    return isinstance(exc, OSError) and not isinstance(exc, urllib.error.HTTPError)


class CircuitBreakerHttp:
    """Wraps an Http for one run: after the first network-level failure every later request
    fails at once with `Offline`, so an offline machine waits for one timeout, not one per lookup."""

    def __init__(self, inner: Http) -> None:
        self.inner = inner
        self.tripped: str | None = None

    def _call(self, fn, url: str, timeout: float):
        if self.tripped is not None:
            raise Offline(f"skipped: an earlier lookup failed ({self.tripped})")
        try:
            return fn(url, timeout)
        except NotFound:
            raise
        except Exception as exc:
            if is_network_error(exc):
                self.tripped = f"{type(exc).__name__}: {exc}"
            raise

    def get_json(self, url: str, timeout: float) -> dict:
        return self._call(self.inner.get_json, url, timeout)

    def get_text(self, url: str, timeout: float) -> str:
        return self._call(self.inner.get_text, url, timeout)


def default_http() -> Http:
    """The HTTP client lookups use when none is given (tests replace this)."""
    return UrllibHttp()


# ---------------------------------------------------------------------- labels, titles, names


def format_label(creators: list[str], year: int | None, title: str) -> str:
    """`A 2019 — T`, `A & B 2019 — T`, `A et al. 2019 — T`, `A n.d. — T`; no creator: `T (2019)` or `T`."""
    if not creators:
        return f"{title} ({year})" if year is not None else title
    if len(creators) == 1:
        who = creators[0]
    elif len(creators) == 2:
        who = f"{creators[0]} & {creators[1]}"
    else:
        who = f"{creators[0]} et al."
    return f"{who} {year if year is not None else 'n.d.'} — {title}"


ACRONYMS = {a.casefold(): a for a in ("LLaMA", "LLM", "LLMs", "BERT", "NLP", "TF-IDF", "AI", "GPT", "arXiv")}
_SMALL_WORDS = {
    "a", "an", "the", "and", "or", "but", "nor", "of", "in", "on", "at", "to", "for", "by", "with",
    "from", "via", "vs", "vs.", "as", "into", "over", "per",
}
_TRAILING_MARKS = "∗*†‡⋆"
_TRAILING_ARXIV_RE = re.compile(r"\s*[(\[]?(?:arxiv:\s*)?\d{4}\.\d{4,5}(?:v\d+)?[)\]]?$", re.IGNORECASE)
_FILE_EXT_RE = re.compile(r"\.(?:pdf|md|markdown|txt)$", re.IGNORECASE)


def _case_word(word: str, first: bool) -> str:
    lead, core, trail = re.match(r"^(\W*)(.*?)(\W*)$", word).groups()
    if not core:
        return word
    if core.casefold() in ACRONYMS:
        return lead + ACRONYMS[core.casefold()] + trail
    if not first and core.casefold() in _SMALL_WORDS:
        return lead + core.lower() + trail
    if "-" in core:
        parts = [_case_word(p, True) if p else p for p in core.split("-")]
        return lead + "-".join(parts) + trail
    if any(ch.isdigit() for ch in core):
        return word  # 3D, COVID19: kept as written
    return lead + core[0].upper() + core[1:].lower() + trail


def _title_case(text: str) -> str:
    words = text.split(" ")
    out = []
    for i, w in enumerate(words):
        first = i == 0 or words[i - 1].endswith((":", "?", "!", "—", "–"))
        out.append(_case_word(w, first))
    return " ".join(out)


_TAG_RE = re.compile(r"<[^>]+>")


def strip_markup(raw: str) -> str:
    """A looked-up title without HTML markup: tags become spaces, entities are decoded."""
    return re.sub(r"\s+", " ", html.unescape(_TAG_RE.sub(" ", raw or ""))).strip()


_TEX_DOUBLE_RE = re.compile(r"``(.*?)''", re.DOTALL)
_TEX_SINGLE_RE = re.compile(r"(?<![`'])`([^`']*?)'(?!')")


def tex_quotes(text: str) -> str:
    """BibTeX/TeX quotes to typographic ones: ``x'' -> “x”, `x' -> ‘x’."""
    t = _TEX_DOUBLE_RE.sub("“\\1”", text)
    t = _TEX_SINGLE_RE.sub("‘\\1’", t)
    return t.replace("``", "“").replace("''", "”")


def clean_title(raw: str) -> str:
    """Strip footnote marks (∗, *), a trailing arXiv id and file-name artefacts; turn an all-caps
    title into title case (known acronyms kept as written). Mixed-case and non-Latin titles are
    not re-cased. A title that is only an identifier is kept as it is."""
    t = re.sub(r"\s+", " ", raw or "").strip()
    original = t
    while True:
        new = t.rstrip(_TRAILING_MARKS + " ")
        new = _TRAILING_ARXIV_RE.sub("", new).rstrip()
        if new == t:
            break
        t = new
    if not re.search(r"[^\W\d_]", t):
        return original
    if " " not in t:
        t = _FILE_EXT_RE.sub("", t)
        if "_" in t:
            t = re.sub(r"_+", " ", t).strip()
    cased = [ch for ch in t if ch.isupper() or ch.islower()]
    if len(cased) >= 2 and all(ch.isupper() for ch in cased):
        t = _title_case(t)
    return t


_PARTICLES = {
    "el", "al", "ben", "ibn", "bin", "abu", "bou", "ait", "aït", "de", "del", "della", "der", "van",
    "von", "da", "di", "du", "des", "le", "la", "dos", "das", "ter", "ten", "st.",
    "بن", "ابن", "أبو", "آل",
}
_SUFFIXES = {"jr", "jr.", "sr", "sr.", "ii", "iii", "iv"}


def _family_case(name: str) -> str:
    """`EL AIDI` -> `El Aidi`, only when the whole name is upper-case Latin letters."""
    letters = [c for c in name if c.isalpha()]
    if len(letters) >= 2 and all(c.isupper() and unicodedata.name(c, "").startswith("LATIN") for c in letters):
        return re.sub(r"[^\W\d_]+", lambda m: m.group(0).capitalize(), name)
    return name


def family_name(author: str) -> str:
    """Family name of one author: `Last, First` -> Last; `First Y. Last` -> Last; particles kept
    (`Abdellatif El Aidi` -> `El Aidi`). Arabic names are taken as written (last word), not reordered."""
    a = re.sub(r"\s+", " ", author or "").strip().strip(",")
    if "," in a:
        return _family_case(a.split(",", 1)[0].strip())
    tokens = a.split(" ")
    while len(tokens) > 1 and tokens[-1].casefold() in _SUFFIXES:
        tokens.pop()
    if len(tokens) == 2 and tokens[0].casefold() in _PARTICLES:
        return _family_case(" ".join(tokens))  # "El Aidi", "Al Ghazali": the whole name is the family name
    i = len(tokens) - 1
    while i > 1 and tokens[i - 1].casefold() in _PARTICLES:
        i -= 1
    return _family_case(" ".join(tokens[i:]))


_MACHINE_RE = re.compile(r"(?:imac|macbook|mac|pc|laptop|desktop)$|^(?:admin|administrator|user|owner|unknown)$", re.IGNORECASE)


def is_machine_name(author: str) -> bool:
    """A PDF producer's account or machine name (`AndysiMac`, `Administrator`, `Microsoft Office User`)."""
    a = (author or "").strip()
    if re.search(r"microsoft|office user", a, re.IGNORECASE):
        return True
    return bool(a) and " " not in a and "," not in a and bool(_MACHINE_RE.search(a))


_INITIALS_RE = re.compile(r"^(?:[^\W\d_]\.\s?-?)+$")


def split_authors(authors: str | None) -> list[str]:
    """Split an author string (`A and B`, `A; B`, `A, B`, or one `Last, First`) into names."""
    s = re.sub(r"\s+", " ", authors or "").strip()
    s = re.sub(r",?\s*et al\.?$", "", s, flags=re.IGNORECASE).strip()
    if not s:
        return []
    if re.search(r"\s(?:and|&)\s", s):
        parts = re.split(r"\s(?:and|&)\s", s)
    elif ";" in s:
        parts = s.split(";")
    elif "," in s:
        parts = [p.strip() for p in s.split(",")]
        if len(parts) == 2 and len(parts[0].split()) == 1 and len(parts[1].split()) <= 2:
            parts = [s]  # one "Last, First"
        elif len(parts) % 2 == 0 and all(_INITIALS_RE.match(p) for p in parts[1::2]):
            parts = [f"{parts[i]}, {parts[i + 1]}" for i in range(0, len(parts), 2)]  # "Smith, J., Jones, K."
    else:
        parts = [s]
    return [p.strip() for p in parts if p.strip()]


def creators_from(authors: str | None) -> list[str]:
    """Family names, in order, with machine names left out."""
    return [family_name(a) for a in split_authors(authors) if not is_machine_name(a)]


def _year(value: Any) -> int | None:
    if value is None:
        return None
    if isinstance(value, int):
        return value
    m = re.search(r"\b(1[5-9]\d{2}|20\d{2})\b", str(value))
    return int(m.group(1)) if m else None


def _norm(text: str) -> str:
    return re.sub(r"[\W_]+", " ", fold_for_index(unicodedata.normalize("NFKC", text or ""))).strip()


def title_similarity(a: str, b: str) -> float:
    """Similarity (0..1) of two titles after folding case, accents and punctuation."""
    return difflib.SequenceMatcher(None, _norm(a), _norm(b)).ratio()


# ---------------------------------------------------------------------- resolving


@dataclass
class Meta:
    meta_title: str
    meta_creators: list[str]
    meta_year: int | None
    meta_container: str | None = None
    meta_doi: str | None = None
    meta_arxiv: str | None = None
    meta_source: str = "parsed"
    meta_checked_at: float | None = None
    label: str = ""
    errors: list[str] = field(default_factory=list)  # lookups that failed (not stored)

    def __post_init__(self) -> None:
        if not self.label:
            self.label = format_label(self.meta_creators, self.meta_year, self.meta_title)

    def row(self) -> dict[str, Any]:
        return {f: getattr(self, f) for f in META_FIELDS}


@dataclass
class MetaReport:
    resolved: int
    unresolved: list[str]
    by_source: dict[str, int]


# Stops at brackets so a Markdown link `[10.1/x](https://…)` gives `10.1/x`.
_DOI_RE = re.compile(r"\b(10\.\d{4,9}/[^\s\"'<>\[\]]+)", re.IGNORECASE)
_ARXIV_ID = r"(\d{4}\.\d{4,5}|[a-z][a-z\-]+(?:\.[A-Z]{2})?/\d{7})(?:v\d+)?"
_ARXIV_CONTEXT_RE = re.compile(r"(?:arxiv\s*:\s*|arxiv\.org/(?:abs|pdf)/)" + _ARXIV_ID, re.IGNORECASE)
_ARXIV_BARE_RE = re.compile(r"(?<![\d.])(\d{4}\.\d{4,5})(?:v\d+)?(?!\d)")


def _clean_doi(doi: str) -> str:
    return doi.strip().rstrip(".,;:)]}").removeprefix("https://doi.org/").removeprefix("http://dx.doi.org/")


def _valid_arxiv(aid: str) -> bool:
    if "/" in aid:
        return True
    return 1 <= int(aid[2:4]) <= 12


def _front_matter(text: str) -> dict:
    lines = text.split("\n")
    if len(lines) < 3 or lines[0].strip() != "---":
        return {}
    for i in range(1, min(len(lines), 80)):
        if lines[i].strip() in ("---", "..."):
            try:
                fm = yaml.safe_load("\n".join(lines[1:i]))
            except yaml.YAMLError:
                return {}
            return fm if isinstance(fm, dict) else {}
    return {}


_BACKMATTER_RE = re.compile(
    r"^\s*(?:#+\s*)?(?:[\dIVX]+\.?\s+)?(?:references|bibliography|works cited|literature cited|notes|endnotes|"
    r"sources|bibliographie|références|notes et références)\s*:?\s*$",
    re.IGNORECASE,
)


def _head_before_references(raw: str) -> str:
    """The first 200 lines, cut at a References / Bibliography / Works Cited / Notes heading (ids
    after it belong to cited works)."""
    lines = raw.split("\n")[:HEAD_LINES]
    for i, line in enumerate(lines):
        if _BACKMATTER_RE.match(line):
            return "\n".join(lines[:i])
    return "\n".join(lines)


def find_identifiers(doc: dict) -> list[tuple[str, str, bool]]:
    """(kind, id, trusted) candidates, most reliable first: front matter, title, file name, then
    the first 200 lines (untrusted: an id there may belong to a cited paper)."""
    out: list[tuple[str, str, bool]] = []

    def add(kind: str, value: str, trusted: bool) -> None:
        value = _clean_doi(value) if kind == "doi" else value
        if kind == "arxiv" and not _valid_arxiv(value):
            return
        if all(v != value for _, v, _ in out):
            out.append((kind, value, trusted))

    raw = doc.get("raw_text") or ""
    fm = _front_matter(raw)
    for key in ("doi", "DOI"):
        if fm.get(key):
            add("doi", str(fm[key]), True)
    for key in ("arxiv", "arxiv_id", "eprint"):
        if fm.get(key):
            m = _ARXIV_BARE_RE.search(str(fm[key])) or re.search(_ARXIV_ID, str(fm[key]))
            if m:
                add("arxiv", m.group(1), True)
    for source in (doc.get("title") or "", doc.get("rel_path") or ""):
        for m in _DOI_RE.finditer(source):
            add("doi", m.group(1), True)
        for m in _ARXIV_CONTEXT_RE.finditer(source):
            add("arxiv", m.group(1), True)
        for m in _ARXIV_BARE_RE.finditer(source):
            add("arxiv", m.group(1), True)
    head = _head_before_references(raw)
    for m in _DOI_RE.finditer(head):
        add("doi", m.group(1), False)
    for m in _ARXIV_CONTEXT_RE.finditer(head):
        add("arxiv", m.group(1), False)
    return out


def _lookup_crossref(doi: str, http: Http) -> Meta | None:
    data = http.get_json(CROSSREF_URL.format(doi=urllib.parse.quote(doi, safe="/:;()")), TIMEOUT)
    msg = data.get("message") or {}
    titles = msg.get("title") or []
    if not titles or not titles[0].strip():
        return None
    creators = []
    for a in msg.get("author") or []:
        name = a.get("family") or a.get("name")
        if name:
            creators.append(strip_markup(a["family"]) if a.get("family") else family_name(strip_markup(name)))
    year = None
    for key in ("issued", "published", "published-print", "published-online"):
        parts = ((msg.get(key) or {}).get("date-parts") or [[None]])[0]
        if parts and parts[0]:
            year = int(parts[0])
            break
    container = (msg.get("container-title") or [None])[0] or msg.get("publisher")
    container = strip_markup(container) if container else None
    return Meta(clean_title(strip_markup(titles[0])), creators, year, meta_container=container, meta_doi=doi, meta_source="crossref")


_ATOM = "{http://www.w3.org/2005/Atom}"
_ARXIV_NS = "{http://arxiv.org/schemas/atom}"


def _lookup_arxiv(aid: str, http: Http) -> Meta | None:
    feed = ET.fromstring(http.get_text(ARXIV_URL.format(id=urllib.parse.quote(aid, safe="/.")), TIMEOUT))
    entry = feed.find(f"{_ATOM}entry")
    if entry is None:
        return None
    entry_id = entry.findtext(f"{_ATOM}id") or ""
    title = re.sub(r"\s+", " ", entry.findtext(f"{_ATOM}title") or "").strip()
    if "/api/errors" in entry_id or not title or title == "Error":
        return None
    creators = [family_name(strip_markup(n.text or "")) for n in entry.findall(f"{_ATOM}author/{_ATOM}name") if (n.text or "").strip()]
    doi = entry.findtext(f"{_ARXIV_NS}doi")
    return Meta(
        clean_title(strip_markup(title)),
        creators,
        _year(entry.findtext(f"{_ATOM}published")),
        meta_container=(strip_markup(journal_ref) if (journal_ref := entry.findtext(f"{_ARXIV_NS}journal_ref")) else None),
        meta_doi=_clean_doi(doi) if doi else None,
        meta_arxiv=aid,
        meta_source="arxiv",
    )


def _title_in_text(title: str, head: str) -> bool:
    t = _norm(title)
    return bool(t) and t in _norm(head)


def _fold_name(name: str) -> str:
    return _norm(name).replace(" ", "")


def _openalex_accepts(doc: dict, parsed: Meta, result: dict) -> bool:
    """Title similarity >= 0.9, and the first author and year agree when they are known. With
    neither known, the title must have at least 4 words. A PDF's parsed year is usually the file's
    creation date, so for a PDF the work may be older (but at most one year newer)."""
    rtitle = result.get("display_name") or result.get("title") or ""
    if title_similarity(parsed.meta_title, rtitle) < OPENALEX_MIN_SIMILARITY:
        return False
    ryear = result.get("publication_year")
    if parsed.meta_year is not None and ryear:
        if doc.get("source_type") == "pdf":
            if int(ryear) > parsed.meta_year + 1:
                return False
        elif abs(int(ryear) - parsed.meta_year) > 1:
            return False
    rnames = [((a.get("author") or {}).get("display_name") or "") for a in result.get("authorships") or []]
    if parsed.meta_creators:
        if not rnames or _fold_name(family_name(rnames[0])) != _fold_name(parsed.meta_creators[0]):
            return False
    if not parsed.meta_creators:
        # No author to check: the result's own title must appear near the top of the document
        # ("Attention Is Not All You Need" is 0.93 similar to "Attention Is All You Need").
        top = "\n".join((doc.get("raw_text") or "").split("\n")[:OPENALEX_TITLE_LINES])
        if not _title_in_text(rtitle, top):
            return False
        if parsed.meta_year is None and len(_norm(parsed.meta_title).split()) < 4:
            return False
    return True


def _from_openalex(result: dict) -> Meta:
    rnames = [((a.get("author") or {}).get("display_name") or "") for a in result.get("authorships") or []]
    source = ((result.get("primary_location") or {}).get("source") or {}).get("display_name")
    doi = result.get("doi")
    return Meta(
        clean_title(strip_markup(result.get("display_name") or result.get("title") or "")),
        [family_name(strip_markup(n)) for n in rnames if n.strip()],
        int(result["publication_year"]) if result.get("publication_year") else None,
        meta_container=strip_markup(source) if source else None,
        meta_doi=_clean_doi(doi) if doi else None,
        meta_source="openalex",
    )


def _parsed(doc: dict) -> Meta:
    return Meta(clean_title(doc.get("title") or ""), creators_from(doc.get("authors")), _year(doc.get("year")))


def _from_bib(bib: dict, parsed: Meta) -> Meta:
    title = clean_title(tex_quotes((bib.get("title") or "").replace("{", "").replace("}", ""))) or parsed.meta_title
    creators = creators_from(bib.get("authors")) or parsed.meta_creators
    year = _year(bib.get("year"))
    return Meta(title, creators, year if year is not None else parsed.meta_year, meta_source="bib")


def resolve(doc: dict, bib: dict | None, http: Http) -> Meta:
    """Clean metadata for one document row (see the module doc for the order). Never raises for a
    failed lookup: failures are listed in `Meta.errors` and the result falls back to `parsed`."""
    parsed = _parsed(doc)
    now = time.time()
    if bib:
        meta = _from_bib(bib, parsed)
        meta.meta_checked_at = now
        return meta

    errors: list[str] = []
    ids = find_identifiers(doc)
    for kind, value, trusted in ids:
        try:
            found = _lookup_crossref(value, http) if kind == "doi" else _lookup_arxiv(value, http)
        except NotFound:
            continue
        except Exception as exc:  # network, HTTP, JSON/XML: reported, never silent
            errors.append(f"{'crossref' if kind == 'doi' else 'arxiv'} {value}: {type(exc).__name__}: {exc}")
            continue
        if found is None:
            continue
        # An id from the body text may be a cited work's: applied only when its title is the document's.
        if not trusted and title_similarity(found.meta_title, parsed.meta_title) < OPENALEX_MIN_SIMILARITY:
            continue
        found.meta_checked_at = now
        return found

    if re.search(r"[^\W\d_]", parsed.meta_title):
        url = OPENALEX_URL.format(query=urllib.parse.quote(parsed.meta_title, safe=""))
        try:
            results = (http.get_json(url, TIMEOUT) or {}).get("results") or []
        except Exception as exc:
            errors.append(f"openalex: {type(exc).__name__}: {exc}")
        else:
            for result in results[:5]:
                if _openalex_accepts(doc, parsed, result):
                    meta = _from_openalex(result)
                    meta.meta_checked_at = now
                    return meta

    doi = next((v for k, v, t in ids if k == "doi" and t), None)
    arxiv = next((v for k, v, t in ids if k == "arxiv" and t), None)
    return Meta(
        parsed.meta_title,
        parsed.meta_creators,
        parsed.meta_year,
        meta_doi=doi,
        meta_arxiv=arxiv,
        meta_source="parsed",
        meta_checked_at=None if errors else now,
        errors=errors,
    )


def needs_resolving(row: dict) -> bool:
    """Never resolved, or the last try failed (and not a manual override)."""
    src = row.get("meta_source")
    return src is None or (src != "manual" and row.get("meta_checked_at") is None)


def display_label(row: dict) -> str:
    """The stored label, or the cleaned parsed name for a document not resolved yet."""
    label = row.get("label") or _parsed(row).label
    if label.strip():
        return label
    return Path(row.get("rel_path") or "").stem


DISPLAY_COLUMNS = ("title", "authors", "year", "label", "meta_title", "meta_creators", "meta_year",
                   "meta_container", "meta_doi", "meta_arxiv", "meta_source", "meta_checked_at")


def meta_dict(row: dict) -> dict[str, Any]:
    """The `meta_*` fields of a document row, for the API."""
    return {f: row.get(f) for f in META_FIELDS if f != "label"}


def manual_meta(row: dict, assignments: dict[str, str]) -> Meta:
    """A manual override (`title=`, `creators="A; B"`, `year=`, `container=`, `doi=`, `arxiv=`) on top of
    the document's current metadata. Creators are family names, stored as given."""
    allowed = {"title", "creators", "year", "container", "doi", "arxiv"}
    bad = sorted(set(assignments) - allowed)
    if bad:
        raise ValueError(f"unknown field(s) {bad}; use {sorted(allowed)}")
    base = _parsed(row)
    current = {
        "title": row.get("meta_title") or base.meta_title,
        "creators": row.get("meta_creators") if row.get("meta_creators") is not None else base.meta_creators,
        "year": row.get("meta_year") if row.get("meta_source") else base.meta_year,
        "container": row.get("meta_container"),
        "doi": row.get("meta_doi"),
        "arxiv": row.get("meta_arxiv"),
    }
    if "title" in assignments:
        if not assignments["title"].strip():
            raise ValueError("title must not be empty")
        current["title"] = assignments["title"].strip()
    if "creators" in assignments:
        current["creators"] = [c.strip() for c in assignments["creators"].split(";") if c.strip()]
    if "year" in assignments:
        y = assignments["year"].strip()
        current["year"] = None if y in ("", "n.d.") else _year(y)
        if y not in ("", "n.d.") and current["year"] is None:
            raise ValueError(f"year {y!r} is not a year")
    for key in ("container", "doi", "arxiv"):
        if key in assignments:
            current[key] = assignments[key].strip() or None
    return Meta(
        current["title"],
        list(current["creators"]),
        current["year"],
        meta_container=current["container"],
        meta_doi=current["doi"],
        meta_arxiv=current["arxiv"],
        meta_source="manual",
        meta_checked_at=time.time(),
    )


def resolve_all(
    store: Store,
    cfg: Any,
    *,
    refresh: bool = False,
    doc: str | None = None,
    http: Http | None = None,
    quiet: bool = False,
    keys: list[str] | None = None,
) -> MetaReport:
    """Resolve documents' metadata and store it: every document still missing it (all with
    `refresh`), one document (`doc`, a reference as `get` takes), or the given doc `keys` (the
    indexer's new/changed documents). Manual overrides are skipped. Prints each label to stdout
    unless `quiet`; always prints a warning to stderr naming documents whose lookup failed."""
    http = CircuitBreakerHttp(http or default_http())
    if doc is not None:
        row = store.find_document(doc)
        if row is None:
            raise ValueError(f"no document matches {doc!r}")
        rows = [row]
    elif keys is not None:
        rows = [r for r in (store.document_by_key(k) for k in keys) if r is not None]
    else:
        rows = store.documents()
        if not refresh:
            rows = [r for r in rows if needs_resolving(r)]

    bib_by_col: dict[str, dict[str, dict]] = {}
    resolved = 0
    unresolved: list[tuple[str, list[str]]] = []
    by_source: dict[str, int] = {}
    wrote = False
    for row in rows:
        uri = uri_for(row["collection"], row["rel_path"])
        source = row.get("meta_source")
        label = row.get("label")
        if source == "manual":
            pass
        else:
            col = row["collection"]
            if col not in bib_by_col:
                bib_by_col[col] = {e["citekey"]: e for e in store.bib_entries(col)}
            bib = bib_by_col[col].get(row["citekey"]) if row.get("citekey") else None
            meta = resolve(row, bib, http)
            if meta.errors and meta.meta_source == "parsed":
                unresolved.append((uri, meta.errors))
                # Keep an earlier looked-up name; otherwise show the cleaned parsed one.
                if source in (None, "parsed"):
                    store.set_metadata(row["doc_key"], meta.row())
                    wrote = True
                    source, label = meta.meta_source, meta.label
            else:
                store.set_metadata(row["doc_key"], meta.row())
                wrote = True
                resolved += 1
                source, label = meta.meta_source, meta.label
        by_source[source or "none"] = by_source.get(source or "none", 0) + 1
        if not quiet:
            print(f"{label or display_label(row)}  [{source}]  {uri}", flush=True)

    if unresolved:
        print(
            f"[zapiski] warning: metadata lookup failed for {len(unresolved)} document(s); they keep their "
            "cleaned parsed name (meta_source=parsed). Run `zapiski meta` to retry:",
            file=sys.stderr,
        )
        for uri, errs in unresolved:
            print(f"  {uri} ({'; '.join(errs)})", file=sys.stderr)
    if wrote:
        from .indexer import _maintain  # noqa: PLC0415 (indexer imports this module)

        with store.writing():
            _maintain(store)
    return MetaReport(resolved=resolved, unresolved=[u for u, _ in unresolved], by_source=by_source)
