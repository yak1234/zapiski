"""Document parsers (.md, .pdf, .bib), Readwise heading recovery, section tree, and structural chunker."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path

import yaml

TARGET_CHUNK_CHARS = 1400
MAX_CHUNK_CHARS = 2200
OVERLAP_CHARS = 220

_PAGE_MARKER_RE = re.compile(
    r"^(?:<!--\s*page\s+(\d+)\s*-->|#{1,6}\s*Page\s+(\d+)\s*$|\[p\.?\s*(\d+)\]\s*$)",
    re.IGNORECASE,
)
_ATX_HEADING_RE = re.compile(r"^(#{1,6})\s*(.*?)\s*#*\s*$")
_SETEXT_H1_RE = re.compile(r"^={3,}\s*$")
_SETEXT_H2_RE = re.compile(r"^-{3,}\s*$")
_FOOTNOTE_DEF_RE = re.compile(r"^\[\^[^\]]+\]:\s+")

_NOTES_TITLE_RE = re.compile(
    r"^(?:notes|endnotes|footnotes|chapter\s+notes|notes\s+to\s+chapter\b.*|\d+\s+notes)$",
    re.IGNORECASE,
)
_BIB_TITLE_RE = re.compile(
    r"^(?:bibliography|bibliographie|selected\s+bibliography|references|works\s+cited|"
    r"références|sources\s+and\s+bibliography|\d+\s+bibliography|published\s+primary\s+sources|"
    r"secondary\s+sources|archival\s+sources)$",
    re.IGNORECASE,
)
_INDEX_TITLE_RE = re.compile(r"^(?:index|general\s+index|subject\s+index|\d+\s+index)$", re.IGNORECASE)
_BARE_SECTION_RE = re.compile(
    r"^\s*(?:\*{1,2}|_{1,2})?(Notes|Endnotes|Footnotes|Bibliography|Bibliographie|"
    r"Selected Bibliography|References|Works Cited|Index)(?:\*{1,2}|_{1,2})?\s*$",
    re.IGNORECASE,
)


@dataclass
class ParsedSection:
    idx: int
    parent_idx: int | None
    level: int
    heading: str
    heading_path: str
    line_start: int
    line_end: int
    page_start: int | None = None
    page_end: int | None = None
    kind_override: str | None = None


@dataclass
class ParsedChunk:
    seq: int
    section_idx: int | None
    kind: str
    title: str
    heading_path: str
    text: str
    line_start: int
    line_end: int
    page_num: int | None
    char_start: int
    char_end: int


@dataclass
class ParsedDocument:
    title: str
    authors: str | None
    year: str | None
    citekey: str | None
    source_type: str
    raw_text: str
    line_count: int
    page_count: int | None
    sections: list[ParsedSection] = field(default_factory=list)
    chunks: list[ParsedChunk] = field(default_factory=list)


@dataclass
class BibEntry:
    citekey: str
    entry_type: str
    title: str
    authors: str
    year: str


def strip_diacritics(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", text)
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def clean_latex_str(text: str) -> str:
    """Convert common LaTeX accent escapes and braces into plain Unicode text."""
    text = re.sub(r"\\c\{c\}", "ç", text)
    text = re.sub(r"\\c\{C\}", "Ç", text)
    text = re.sub(r"\\'\{?([A-Za-z])\}?", lambda m: unicodedata.normalize("NFC", m.group(1) + "\u0301"), text)
    text = re.sub(r"\\`\{?([A-Za-z])\}?", lambda m: unicodedata.normalize("NFC", m.group(1) + "\u0300"), text)
    text = re.sub(r"\\\^\{?([A-Za-z])\}?", lambda m: unicodedata.normalize("NFC", m.group(1) + "\u0302"), text)
    text = re.sub(r'\\"\{?([A-Za-z])\}?', lambda m: unicodedata.normalize("NFC", m.group(1) + "\u0308"), text)
    text = re.sub(r"\\~\{?([A-Za-z])\}?", lambda m: unicodedata.normalize("NFC", m.group(1) + "\u0303"), text)
    text = text.replace("{", "").replace("}", "").replace("---", "—").replace("--", "–")
    return re.sub(r"\s+", " ", text).strip()


_SENTENCE_END_RE = re.compile(r"[.!?؟。](?=\s)")


def split_long_line(line: str, max_chars: int, overlap: int) -> list[tuple[int, int]]:
    """Split one over-long line into (lo, hi) char ranges of at most `max_chars`, covering all text.

    Cuts at the last sentence end inside the window, else the last whitespace, else hard at
    `max_chars`. Consecutive pieces overlap by up to `overlap` chars, starting on a word boundary.
    """
    n = len(line)
    pieces: list[tuple[int, int]] = []
    lo = 0
    while lo < n:
        hi = min(n, lo + max_chars)
        if hi < n:
            window = line[lo:hi]
            min_cut = len(window) // 2
            sentence_cuts = [m.end() for m in _SENTENCE_END_RE.finditer(window) if m.end() >= min_cut]
            if sentence_cuts:
                hi = lo + sentence_cuts[-1]
            else:
                ws = window.rfind(" ", min_cut)
                if ws > 0:
                    hi = lo + ws
        pieces.append((lo, hi))
        if hi >= n:
            break
        nxt = max(lo + 1, hi - overlap)
        if nxt < hi:
            sp = line.find(" ", nxt, hi)
            nxt = sp + 1 if sp != -1 else hi
        lo = nxt
    return pieces


def _clean_heading_text(raw: str) -> str:
    text = re.sub(r"[*_`]+", "", raw).strip()
    text = re.sub(r"\s+", " ", text)
    return text[:180]


def _extract_frontmatter(lines: list[str]) -> tuple[dict, int]:
    """Return (frontmatter_dict, body_start_idx_0based)."""
    if len(lines) < 3 or lines[0].strip() != "---":
        return {}, 0
    end_idx = None
    for i in range(1, min(len(lines), 80)):
        if lines[i].strip() in ("---", "..."):
            end_idx = i
            break
    if end_idx is None:
        return {}, 0
    block = "\n".join(lines[1:end_idx])
    try:
        parsed = yaml.safe_load(block)
        if isinstance(parsed, dict):
            return parsed, end_idx + 1
    except Exception:
        pass
    return {}, 0


def _classify_heading_kind(heading: str, line_no: int, total_lines: int, next_nonempty_lines: list[str]) -> str | None:
    """Detect whether a heading begins a notes/bibliography/index section, avoiding TOC false positives."""
    h = _clean_heading_text(heading)
    rel_pos = line_no / max(1, total_lines)

    # Guard against Table of Contents entries near the front of a book
    is_early = total_lines > 400 and rel_pos < 0.14
    short_toc_like = (
        len(next_nonempty_lines) >= 2
        and all(len(l) < 75 for l in next_nonempty_lines[:3])
        and any(_BARE_SECTION_RE.match(l) or re.match(r"^(?:Chapter|\d+\.?)\s+", l, re.I) for l in next_nonempty_lines[:3])
    )
    if is_early and short_toc_like:
        return None

    if _NOTES_TITLE_RE.match(h):
        return "footnote" if not is_early else None
    if _BIB_TITLE_RE.match(h):
        if total_lines > 400 and rel_pos < 0.15:
            return None
        return "bibliography"
    if _INDEX_TITLE_RE.match(h):
        if rel_pos < 0.65:
            return None
        return "index"
    # Looser back-of-book headings, e.g. OCR'd "SELECT BIBLIOGRAPHY OP SECONDARY SOURCES"
    if _LOOSE_BIB_RE.search(h) and len(h) <= 90 and rel_pos >= 0.5:
        return "bibliography"
    return None


_LOOSE_BIB_RE = re.compile(r"\bbibliograph(?:y|ie|ies)\b", re.IGNORECASE)
# An index locator: ", 21" / ", 105-06" / ", 148-^49" (page numbers, never 4-digit years)
_INDEX_LOCATOR_RE = re.compile(r",\s+\d{1,3}(?:\s*[-–—]\s*\^?\d{1,3})?(?![\d.])")
_BRACKETED_RE = re.compile(r"\[[^\]]*\]")


def looks_like_index(text: str) -> bool:
    """A back-of-book index paragraph: dense runs of comma-separated page locators.

    Ignores numeric citation lists in brackets ([184, 130, 185]) and tables, and requires a space
    after the comma so thousands separators (4,860) never count.
    """
    if "<table" in text or "<td" in text or text.lstrip().startswith("|"):
        return False
    n = len(_INDEX_LOCATOR_RE.findall(_BRACKETED_RE.sub(" ", text)))
    return n >= 6 and len(text) / n <= 40


def _line_char_offsets(lines: list[str]) -> list[int]:
    offsets = []
    pos = 0
    for line in lines:
        offsets.append(pos)
        pos += len(line) + 1
    return offsets


def parse_markdown_text(raw_text: str, fallback_title: str, source_type: str = "md") -> ParsedDocument:
    """Parse Markdown text into metadata, section hierarchy, and structure-aware chunks."""
    text = raw_text.replace("\r\n", "\n").replace("\r", "\n")
    lines = text.split("\n")
    total_lines = len(lines)
    offsets = _line_char_offsets(lines)

    fm, body_start = _extract_frontmatter(lines)

    title = str(fm.get("title") or "").strip()
    authors_raw = fm.get("author") or fm.get("authors")
    if isinstance(authors_raw, list):
        authors = ", ".join(str(a) for a in authors_raw)
    elif authors_raw:
        authors = str(authors_raw).strip()
    else:
        authors = None

    year_raw = fm.get("year") or fm.get("date")
    year = None
    if year_raw is not None:
        ym = re.search(r"\b(1[89]\d{2}|20\d{2})\b", str(year_raw))
        year = ym.group(1) if ym else str(year_raw).strip()[:16]

    citekey = str(fm.get("citekey") or "").strip() or None

    # First pass: collect page numbers per line and detect headings (including Readwise empty headings)
    page_by_line: list[int | None] = [None] * total_lines
    cur_page: int | None = None
    max_page: int | None = None
    heading_events: dict[int, tuple[int, str, int]] = {}  # start_idx -> (level, heading, consume_until_idx)

    i = body_start
    while i < total_lines:
        line = lines[i]
        pm = _PAGE_MARKER_RE.match(line.strip())
        if pm:
            pnum = int(next(g for g in pm.groups() if g is not None))
            cur_page = pnum
            max_page = max(max_page or pnum, pnum)
            page_by_line[i] = cur_page
            i += 1
            continue
        page_by_line[i] = cur_page

        hm = _ATX_HEADING_RE.match(line)
        if hm:
            level = len(hm.group(1))
            htext = _clean_heading_text(hm.group(2))
            consume = i
            if not htext:
                # Readwise empty heading pattern: `#### \n Heading Title`
                for j in range(i + 1, min(total_lines, i + 4)):
                    cand = lines[j].strip()
                    if not cand:
                        continue
                    if cand.startswith("|") or cand.startswith("---") or _ATX_HEADING_RE.match(lines[j]):
                        break
                    cleaned = _clean_heading_text(cand)
                    # Reject inline citation fragments like `, 114)` or punctuation-leading scraps
                    if (
                        cleaned
                        and len(cleaned) <= 180
                        and not re.match(r"^[,.;:\)\]\}\-–—]", cleaned)
                        and len(re.findall(r"[A-Za-z\u00C0-\u024F\u0600-\u06FF]", cleaned)) >= 3
                    ):
                        htext = cleaned
                        consume = j
                    break
            if htext:
                heading_events[i] = (level, htext, consume)
                for k in range(i, consume + 1):
                    page_by_line[k] = cur_page
                i = consume + 1
                continue

        # Setext H1/H2 heading (`Title\n======` or `Title\n------`) — standard in Readwise turndown exports
        if (
            i + 1 < total_lines
            and line.strip()
            and not line.lstrip().startswith("|")
            and len(line.strip()) <= 180
        ):
            nxt_s = lines[i + 1].strip()
            if _SETEXT_H1_RE.match(nxt_s) or _SETEXT_H2_RE.match(nxt_s):
                lvl = 1 if _SETEXT_H1_RE.match(nxt_s) else 2
                htext = _clean_heading_text(line)
                if htext:
                    heading_events[i] = (lvl, htext, i + 1)
                    page_by_line[i] = cur_page
                    page_by_line[i + 1] = cur_page
                    i += 2
                    continue

        # Bare major section heading (Notes / Bibliography / Bibliographie / Index)
        bm = _BARE_SECTION_RE.match(line)
        if bm:
            # Confirm previous line is blank or a heading/separator so we don't catch mid-sentence words
            prev_blank = i == body_start or not lines[i - 1].strip() or lines[i - 1].strip().startswith("#")
            next_blank = i + 1 >= total_lines or not lines[i + 1].strip() or re.match(r"^\s*\d+[\.\s]", lines[i + 1])
            if prev_blank and next_blank:
                htext = _clean_heading_text(bm.group(1))
                heading_events[i] = (2, htext, i)
        i += 1

    if not title:
        # Use first non-empty H1/H2 heading near top of file if present
        for lidx in sorted(heading_events):
            if lidx > body_start + 80:
                break
            lvl, htxt, _ = heading_events[lidx]
            if lvl <= 2 and len(htxt) >= 4 and not _BARE_SECTION_RE.match(htxt):
                title = htxt
                break
    if not title:
        title = fallback_title

    # Build section tree
    sections: list[ParsedSection] = []
    stack: list[ParsedSection] = []
    line_to_section: list[int | None] = [None] * total_lines
    line_kind: list[str] = ["body"] * total_lines

    for idx in range(body_start):
        line_kind[idx] = "frontmatter"

    active_section: ParsedSection | None = None
    active_kind = "body"

    for idx in range(body_start, total_lines):
        if idx in heading_events:
            level, htext, _ = heading_events[idx]
            next_nonempty = [
                lines[k].strip() for k in range(idx + 1, min(total_lines, idx + 15)) if lines[k].strip()
            ]
            # Close previous section line_end
            if active_section is not None and active_section.line_end < idx:
                active_section.line_end = idx

            while stack and stack[-1].level >= level:
                popped = stack.pop()
                popped.line_end = idx
                popped.page_end = page_by_line[max(0, idx - 1)]

            parent = stack[-1] if stack else None
            heading_path = f"{parent.heading_path} > {htext}" if parent else htext
            kind_ov = _classify_heading_kind(htext, idx + 1, total_lines, next_nonempty)

            # Inherit enclosing bibliography/index/footnote kind from any ancestor still on the stack
            ancestor_kind = next(
                (anc.kind_override for anc in reversed(stack) if anc.kind_override in ("bibliography", "index", "footnote")),
                None,
            )
            if kind_ov is not None:
                active_kind = kind_ov
            elif ancestor_kind is not None:
                active_kind = ancestor_kind
            else:
                active_kind = "body"

            sec = ParsedSection(
                idx=len(sections),
                parent_idx=parent.idx if parent else None,
                level=level,
                heading=htext,
                heading_path=heading_path,
                line_start=idx + 1,
                line_end=total_lines,
                page_start=page_by_line[idx],
                page_end=page_by_line[idx],
                kind_override=active_kind,
            )
            sections.append(sec)
            stack.append(sec)
            active_section = sec

        line_to_section[idx] = active_section.idx if active_section else None
        if _FOOTNOTE_DEF_RE.match(lines[idx]):
            line_kind[idx] = "footnote"
        else:
            line_kind[idx] = active_kind

    for sec in stack:
        sec.line_end = total_lines
        sec.page_end = page_by_line[-1] if total_lines else None

    # Build chunks grouped by (section_idx, kind) and paragraph boundaries
    chunks: list[ParsedChunk] = []

    def emit_chunk(
        start_idx: int,
        end_idx: int,
        sec_idx: int | None,
        kind: str,
        line_slice: tuple[int, int] | None = None,
    ) -> None:
        """Emit lines start_idx..end_idx, or only chars `line_slice` of a single line."""
        if line_slice is not None:
            lo, hi = line_slice
            chunk_text = lines[start_idx][lo:hi].strip()
            c_start = offsets[start_idx] + lo
            c_end = offsets[start_idx] + hi
        else:
            chunk_text = "\n".join(lines[start_idx : end_idx + 1]).strip()
            c_start = offsets[start_idx]
            c_end = offsets[end_idx] + len(lines[end_idx])
        if not chunk_text:
            return
        hpath = sections[sec_idx].heading_path if sec_idx is not None else ""
        # Pick first non-None page number in range
        pnum = next((page_by_line[k] for k in range(start_idx, end_idx + 1) if page_by_line[k] is not None), None)
        chunks.append(
            ParsedChunk(
                seq=len(chunks),
                section_idx=sec_idx,
                kind=kind,
                title=title,
                heading_path=hpath,
                text=chunk_text,
                line_start=start_idx + 1,
                line_end=end_idx + 1,
                page_num=pnum,
                char_start=c_start,
                char_end=c_end,
            )
        )

    def span_len(start_idx: int, end_idx: int) -> int:
        """Length of the text lines start_idx..end_idx span in the source (blank lines included)."""
        return offsets[end_idx] + len(lines[end_idx]) - offsets[start_idx]

    # Emit frontmatter as a single chunk if non-empty
    if body_start > 0:
        emit_chunk(0, body_start - 1, None, "frontmatter")

    # Group body lines into paragraphs that do not cross section, kind, or explicit page boundaries
    paragraphs: list[tuple[int, int, int | None, str, int | None]] = []  # (start_idx, end_idx, sec_idx, kind, page)
    p_start: int | None = None
    p_sec: int | None = None
    p_kind: str = "body"
    p_page: int | None = None

    for idx in range(body_start, total_lines):
        line = lines[idx]
        sec_idx = line_to_section[idx]
        kind = line_kind[idx]
        pg = page_by_line[idx]

        # Skip pure page-marker comments from creating empty paragraphs
        if _PAGE_MARKER_RE.match(line.strip()):
            if p_start is not None:
                paragraphs.append((p_start, idx - 1, p_sec, p_kind, p_page))
                p_start = None
            continue

        if not line.strip():
            if p_start is not None:
                paragraphs.append((p_start, idx - 1, p_sec, p_kind, p_page))
                p_start = None
            continue

        if p_start is None:
            p_start = idx
            p_sec = sec_idx
            p_kind = kind
            p_page = pg
        elif sec_idx != p_sec or kind != p_kind or pg != p_page or idx in heading_events:
            paragraphs.append((p_start, idx - 1, p_sec, p_kind, p_page))
            p_start = idx
            p_sec = sec_idx
            p_kind = kind
            p_page = pg

    if p_start is not None:
        paragraphs.append((p_start, total_lines - 1, p_sec, p_kind, p_page))

    # Unheaded index: in the last quarter of a long document, the first index-like paragraph
    # outside the notes starts an index that runs to the end of its section.
    if total_lines > 400:
        index_from: int | None = None
        index_until = total_lines - 1
        for ps, pe, psec, pk, _ in paragraphs:
            if ps / total_lines < 0.75 or pk not in ("body", "bibliography"):
                continue
            if looks_like_index("\n".join(lines[ps : pe + 1])):
                index_from = ps
                if psec is not None:
                    index_until = sections[psec].line_end - 1
                break
        if index_from is not None:
            paragraphs = [
                (ps, pe, psec, "index" if index_from <= ps <= index_until and pk != "footnote" else pk, ppg)
                for ps, pe, psec, pk, ppg in paragraphs
            ]

    # Pack paragraphs into size-bounded chunks with soft overlap within the same (sec_idx, kind, page)
    cur_paras: list[tuple[int, int, int | None, str, int | None, int]] = []
    cur_len = 0

    def flush_cur() -> None:
        nonlocal cur_paras, cur_len
        if not cur_paras:
            return
        emit_chunk(cur_paras[0][0], cur_paras[-1][1], cur_paras[0][2], cur_paras[0][3])
        cur_paras = []
        cur_len = 0

    for ps, pe, psec, pk, ppg in paragraphs:
        plen = sum(len(lines[k]) + 1 for k in range(ps, pe + 1))

        # Split single oversized paragraph by line windows
        if plen > MAX_CHUNK_CHARS:
            flush_cur()
            win_start = ps
            win_len = 0
            for k in range(ps, pe + 1):
                ll = len(lines[k]) + 1
                if ll - 1 > MAX_CHUNK_CHARS:
                    # A single line longer than a chunk (e.g. a whole reference list on one line):
                    # close the current window, then split the line itself without dropping text.
                    if k > win_start:
                        emit_chunk(win_start, k - 1, psec, pk)
                    for lo, hi in split_long_line(lines[k], MAX_CHUNK_CHARS, OVERLAP_CHARS):
                        emit_chunk(k, k, psec, pk, line_slice=(lo, hi))
                    win_start = k + 1
                    win_len = 0
                    continue
                if win_len + ll > MAX_CHUNK_CHARS and k > win_start:
                    emit_chunk(win_start, k - 1, psec, pk)
                    # Backtrack whole lines for overlap, only while the next window still fits
                    ov = 0
                    new_start = k
                    while new_start > win_start and ov < OVERLAP_CHARS:
                        cand = len(lines[new_start - 1]) + 1
                        if ov + cand + ll > MAX_CHUNK_CHARS:
                            break
                        new_start -= 1
                        ov += cand
                    win_start = new_start
                    win_len = ov
                win_len += ll
            if win_start <= pe:
                emit_chunk(win_start, pe, psec, pk)
            continue

        if cur_paras and (cur_paras[0][2] != psec or cur_paras[0][3] != pk or cur_paras[0][4] != ppg):
            flush_cur()

        if cur_paras and span_len(cur_paras[0][0], pe) > TARGET_CHUNK_CHARS:
            emit_chunk(cur_paras[0][0], cur_paras[-1][1], cur_paras[0][2], cur_paras[0][3])
            # Keep tail paragraph(s) up to OVERLAP_CHARS for continuity
            overlap_paras: list[tuple[int, int, int | None, str, int | None, int]] = []
            ov_len = 0
            for item in reversed(cur_paras):
                if ov_len + item[5] <= OVERLAP_CHARS or not overlap_paras:
                    if item[5] <= OVERLAP_CHARS * 2:
                        overlap_paras.append(item)
                        ov_len += item[5]
                    else:
                        break
                else:
                    break
            overlap_paras.reverse()
            # Drop the overlap when carrying it would push the next chunk past MAX_CHUNK_CHARS
            if overlap_paras and span_len(overlap_paras[0][0], pe) > MAX_CHUNK_CHARS:
                overlap_paras = []
                ov_len = 0
            cur_paras = overlap_paras
            cur_len = ov_len

        cur_paras.append((ps, pe, psec, pk, ppg, plen))
        cur_len += plen

    flush_cur()

    return ParsedDocument(
        title=title,
        authors=authors,
        year=year,
        citekey=citekey,
        source_type=source_type,
        raw_text=text,
        line_count=total_lines,
        page_count=max_page,
        sections=sections,
        chunks=chunks,
    )


def parse_pdf_file(pdf_path: Path) -> ParsedDocument:
    """Extract text page-by-page from a PDF via PyMuPDF and parse with exact page markers."""
    import fitz  # PyMuPDF

    doc = fitz.open(str(pdf_path))
    meta = doc.metadata or {}
    parts: list[str] = []

    fm_fields = {}
    if meta.get("title"):
        fm_fields["title"] = meta["title"].strip()
    if meta.get("author"):
        fm_fields["author"] = meta["author"].strip()
    if meta.get("creationDate"):
        ym = re.search(r"(1[89]\d{2}|20\d{2})", str(meta["creationDate"]))
        if ym:
            fm_fields["year"] = ym.group(1)

    if fm_fields:
        parts.append("---\n" + yaml.safe_dump(fm_fields, sort_keys=False, allow_unicode=True).strip() + "\n---")

    page_count = len(doc)
    for page_idx in range(page_count):
        page_text = doc[page_idx].get_text("text") or ""
        parts.append(f"<!-- page {page_idx + 1} -->\n{page_text.strip()}")
    doc.close()

    combined = "\n\n".join(parts)
    parsed = parse_markdown_text(combined, fallback_title=pdf_path.stem, source_type="pdf")
    parsed.page_count = page_count
    return parsed


def parse_bib_file(bib_path: Path) -> list[BibEntry]:
    """Parse a BibTeX `.bib` file cleanly, handling nested braces and LaTeX accents."""
    if not bib_path.is_file():
        return []
    text = bib_path.read_text(encoding="utf-8", errors="replace")
    entries: list[BibEntry] = []

    # Locate `@type{key,` headers and balance braces
    n = len(text)
    for m in re.finditer(r"@(\w+)\s*\{\s*([^,\s]+)\s*,", text):
        etype = m.group(1).lower()
        if etype in ("comment", "preamble", "string"):
            continue
        citekey = m.group(2).strip()
        pos = m.end()
        depth = 1
        while pos < n and depth > 0:
            ch = text[pos]
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
            pos += 1
        body = text[m.end() : pos - 1]
        fields = _parse_bib_fields(body)
        title = clean_latex_str(fields.get("title", ""))
        authors = clean_latex_str(fields.get("author", "") or fields.get("editor", ""))
        year = clean_latex_str(fields.get("year", "") or fields.get("date", ""))
        ym = re.search(r"\b(1[89]\d{2}|20\d{2})\b", year)
        if ym:
            year = ym.group(1)
        if title:
            entries.append(
                BibEntry(
                    citekey=citekey,
                    entry_type=etype,
                    title=title,
                    authors=authors,
                    year=year,
                )
            )
    return entries


def _parse_bib_fields(body: str) -> dict[str, str]:
    fields: dict[str, str] = {}
    i = 0
    n = len(body)
    while i < n:
        # Skip whitespace and commas
        while i < n and body[i] in " \t\r\n,":
            i += 1
        if i >= n:
            break
        key_start = i
        while i < n and (body[i].isalnum() or body[i] in "_-"):
            i += 1
        key = body[key_start:i].lower()
        while i < n and body[i] in " \t\r\n":
            i += 1
        if i >= n or body[i] != "=":
            while i < n and body[i] != "\n":
                i += 1
            continue
        i += 1
        while i < n and body[i] in " \t\r\n":
            i += 1
        if i >= n:
            break
        if body[i] == "{":
            depth = 1
            val_start = i + 1
            i += 1
            while i < n and depth > 0:
                if body[i] == "{":
                    depth += 1
                elif body[i] == "}":
                    depth -= 1
                i += 1
            val = body[val_start : i - 1]
        elif body[i] == '"':
            val_start = i + 1
            i += 1
            while i < n and not (body[i] == '"' and body[i - 1] != "\\"):
                i += 1
            val = body[val_start:i]
            i += 1
        else:
            val_start = i
            while i < n and body[i] not in ",\n}":
                i += 1
            val = body[val_start:i].strip()
        if key:
            fields[key] = val.strip()
    return fields


def _title_tokens(text: str) -> set[str]:
    norm = strip_diacritics(text).lower()
    stop = {"the", "and", "for", "with", "from", "that", "this", "dans", "pour", "avec", "des", "les", "une"}
    return {w for w in re.findall(r"[a-z0-9]{3,}", norm) if w not in stop}


def match_bib_entry(title: str, rel_path: str, authors: str | None, entries: list[BibEntry]) -> BibEntry | None:
    """Match a parsed document to its BibTeX entry using title/filename token overlap + author check."""
    if not entries:
        return None
    doc_tokens = _title_tokens(title + " " + rel_path.replace("-", " ").replace("_", " "))
    if not doc_tokens:
        return None
    author_tokens = _title_tokens(authors or "")

    best_entry: BibEntry | None = None
    best_score = 0.0
    for entry in entries:
        bib_tokens = _title_tokens(entry.title)
        if not bib_tokens:
            continue
        overlap = len(doc_tokens & bib_tokens)
        recall = overlap / len(bib_tokens)
        precision = overlap / max(1, len(_title_tokens(title)))
        score = 0.75 * recall + 0.25 * min(1.0, precision)
        if author_tokens:
            bib_auth = _title_tokens(entry.authors)
            if bib_auth & author_tokens:
                score += 0.1
        if score > best_score:
            best_score = score
            best_entry = entry

    return best_entry if best_score >= 0.62 else None
