"""Resolve a single bibliographic source and render it with Pandoc's CSL processor."""

from __future__ import annotations

import json
import re
import subprocess
import tempfile
from pathlib import Path
from urllib.parse import quote

import httpx
from citeproc_styles import get_style_filepath

from .bibtex import bibtex_for

STYLES = {
    "chicago": "chicago-author-date", "chicago-notes": "chicago-fullnote-bibliography",
    "apa": "apa", "mla": "modern-language-association", "ieee": "ieee",
    "apsa": "american-political-science-association", "nature": "nature",
}


def _pandoc(data, *args):
    try:
        run = subprocess.run(["pandoc", *args], input=data, capture_output=True, text=True, timeout=15)
    except FileNotFoundError as exc:
        raise ValueError("Install Pandoc to format citations.") from exc
    except subprocess.TimeoutExpired as exc:
        raise ValueError("Citation formatting timed out.") from exc
    if run.returncode or "[WARNING]" in run.stderr:
        raise ValueError(run.stderr.strip() or "Pandoc could not render this source.")
    return run.stdout.strip()


def _lookup(url):
    response = httpx.get(url, timeout=12, headers={"User-Agent": "Zapiski/3.1 (bibliographic lookup)"})
    response.raise_for_status()
    return response.json()


def _resolve(source):
    doi = re.sub(r"^(?:https?://(?:dx\.)?doi\.org/|doi:\s*)", "", source, flags=re.I)
    if re.fullmatch(r"10\.\d{4,9}/[^\s?#]+", doi):
        item = _lookup("https://api.crossref.org/works/" + quote(doi, safe="/") +
                       "/transform/application/vnd.citationstyles.csl+json")
        if str(item.get("DOI", "")).casefold() != doi.casefold():
            raise ValueError("Crossref returned a different DOI.")
        kind = item.get("type")
        item["type"] = {"journal-article": "article-journal", "proceedings-article": "paper-conference",
                        "book-chapter": "chapter", "edited-book": "book", "monograph": "book",
                        "posted-content": "article"}.get(kind, kind)
        fields = ("type title container-title volume issue page publisher publisher-place DOI ISBN "
                  "URL edition number event-title collection-title language").split()
        raw, item = item, {}
        for field in fields:
            value = raw.get(field)
            if isinstance(value, list) and value:
                value = value[0]
            if isinstance(value, (str, int)):
                item[field] = str(value)
        for role in ("author", "editor", "translator"):
            if raw.get(role):
                item[role] = [{k: v for k, v in person.items()
                               if k in ("family", "given", "literal", "suffix", "non-dropping-particle")
                               and isinstance(v, str)} for person in raw[role]]
        if raw.get("issued", {}).get("date-parts", [[]])[0]:
            item["issued"] = {"date-parts": raw["issued"]["date-parts"]}
        return item, "Crossref", "https://doi.org/" + doi
    isbn = re.sub(r"[\s-]", "", re.sub(r"^isbn(?:-1[03])?:?\s*", "", source, flags=re.I)).upper()
    if re.fullmatch(r"\d{9}[\dX]|\d{13}", isbn):
        weights = range(10, 0, -1) if len(isbn) == 10 else [1, 3] * 6 + [1]
        if sum(int(c) * w if c != "X" else 10 for c, w in zip(isbn, weights)) % (11 if len(isbn) == 10 else 10):
            raise ValueError("Invalid ISBN checksum.")
        key = "ISBN:" + isbn
        book = _lookup(f"https://openlibrary.org/api/books?bibkeys={key}&jscmd=data&format=json").get(key)
        if not book:
            raise ValueError("No Open Library edition found for this ISBN.")
        item = {"type": "book", "ISBN": isbn, "title": book.get("title", ""),
                "publisher": ", ".join(p["name"] for p in book.get("publishers", []))}
        if book.get("subtitle"):
            item["title"] += ": " + book["subtitle"]
        year = re.search(r"\b\d{4}\b", book.get("publish_date", ""))
        if year:
            item["issued"] = {"date-parts": [[int(year[0])]]}
        item["author"] = []
        for author in book.get("authors", []):
            given, _, family = author["name"].rpartition(" ")
            item["author"].append({"given": given, "family": family})
        return item, "Open Library", "https://openlibrary.org/isbn/" + isbn
    raise ValueError("Use a DOI, DOI link, ISBN, #library-id or @project-key.")


def format_citation(body, row=None):
    style = body.get("style", "chicago")
    if not isinstance(style, str) or style not in STYLES:
        raise ValueError("Choose a style from " + ", ".join(STYLES))
    page = body.get("page", "")
    if not isinstance(page, str) or not re.fullmatch(r"[\dixvlcdmIVXLCDM, –-]{0,40}", page):
        raise ValueError("Enter page numbers or a range.")
    page = page.strip()
    source = str(body.get("source", "")).strip()
    bib = body.get("entry")
    if row is not None:
        _, bib = bibtex_for(row)
    if bib is not None:
        if not isinstance(bib, str) or len(bib) > 250_000:
            raise ValueError("Expected a single bibliography entry.")
        items = json.loads(_pandoc(bib, "--sandbox", "-f", "biblatex", "-t", "csljson"))
        if len(items) != 1:
            raise ValueError("Expected exactly one bibliography entry.")
        item = items[0]
        key = item["id"]
        provider = "Zapiski library" if row is not None else "Project bibliography"
    else:
        item, provider, source = _resolve(source)
        authors = item.get("author") or []
        year = (item.get("issued") or {}).get("date-parts", [[]])[0]
        key, _ = bibtex_for({"meta_title": item.get("title"), "meta_year": year[0] if year else None,
                             "meta_creators": [authors[0].get("family", "")] if authors else []})
        item["id"] = key
        bib = _pandoc(json.dumps([item]), "--sandbox", "-f", "csljson", "-t", "biblatex")
    if not item.get("title") or not re.fullmatch(r"[\w:.+/-]+", key):
        raise ValueError("Check the source title and citation key.")
    warnings = []
    for field in ("author", "issued"):
        if not item.get(field):
            warnings.append("Missing " + field + " metadata.")
    if item.get("type") in ("article", "article-journal") and not item.get("container-title"):
        warnings.append("Check publication type and venue before use.")
    if provider == "Open Library":
        warnings.append("Check author name order against the edition.")
    if style in ("ieee", "nature"):
        warnings.append("Standalone numbering. The document determines the final number.")
    if page:
        warnings.append("Page locator supplied by caller. Check it against the original.")
    locator = (", p. " + page) if page else ""
    item["id"] = "source"
    with tempfile.TemporaryDirectory(prefix="zapiski-cite-") as tmp:
        records = Path(tmp) / "source.json"
        records.write_text(json.dumps([item]), encoding="utf-8")
        result = _pandoc(f"[@source{locator}]", "-f", "markdown", "-t", "gfm-raw_html",
                         "--wrap=none", "--citeproc", "--bibliography", str(records),
                         "--csl", get_style_filepath(STYLES[style]))
    citation, _, reference = result.partition("\n\n")
    if style == "chicago-notes":
        reference, _, citation = reference.partition("\n\n[^1]: ")
    if not citation or not reference or "@source" in citation:
        raise ValueError("Could not render this entry. Check the metadata.")
    return {"title": item["title"], "provider": provider, "source": source, "style": STYLES[style], "key": key,
            "citation": citation, "reference": reference, "biblatex": bib.strip(),
            "latex": (r"\footcite" if style == "chicago-notes" else r"\parencite") + ("[" + page + "]" if page else "") + "{" + key + "}",
            "markdown": "[@" + key + locator + "]", "warnings": warnings}
