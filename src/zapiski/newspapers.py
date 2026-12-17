"""Read the local Corpus Presse archive in place using DuckDB's Lance extension."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from datetime import date
from pathlib import Path

from .config import config_dir
from starlette.requests import Request
from starlette.responses import JSONResponse

PAPERS = {
    "echo_alger": "L’Écho d’Alger", "al_umma": "Al-Umma · الأمة", "alam": "Al-Alam · العلم",
    "lhumanite": "L’Humanité", "figaro": "Le Figaro",
}
TABLE = "press.main.articles"
FIELDS = "id, issue_id, title, newspaper, language, issue_date, date_label, issue_year, pages, status"


def literal(value: str) -> str:
    # Only hex digits enter the CLI command, even for quotes, newlines or CLI meta-commands.
    return "decode(unhex('" + value.encode().hex() + "'))"


def press_path() -> Path | None:
    setting = config_dir() / "press-path.txt"
    raw = os.getenv("ZAPISKI_PRESS_PATH")
    if raw is None and setting.is_file():
        raw = setting.read_text(encoding="utf8").strip()
    return Path(raw).expanduser() if raw else None


def command(sql: str, path: Path | None = None) -> list[str]:
    if path is None:
        path = press_path()
        if path is None or not (path / "articles.lance").is_dir():
            raise RuntimeError("Corpus Presse is unavailable. Check the archive location in ZAPISKI_PRESS_PATH.")
    if not path.is_dir():
        raise RuntimeError("The connected LanceDB folder is unavailable.")
    cli = shutil.which("duckdb")
    if not cli:
        raise RuntimeError("Reading LanceDB requires DuckDB with the Lance extension.")
    source = str(path.resolve()).replace("'", "''")
    return [cli, ":memory:", "-init", os.devnull, "-no-stdin", "-bail", "-json", "-c",
            f"LOAD lance; ATTACH '{source}' AS press (TYPE LANCE); {sql}"]


def select(sql: str, path: Path | None = None) -> list[dict]:
    result = subprocess.run(command(sql, path), capture_output=True, text=True, timeout=30, check=True)
    return json.loads(result.stdout.strip() or "[]")


def condition(params) -> str:
    filters = []
    for column in ("newspaper", "language", "issue_id"):
        if value := params.get(column):
            filters.append(f"{column} = {literal(value)}")
    if not params.get("include_rejected"):
        filters.append("status = 'retained'")
    for key, op in (("from", ">="), ("to", "<=")):
        if year := params.get(key):
            filters.append(f"issue_year {op} {int(year)}")
    for key, op in (("start", ">="), ("end", "<=")):
        if day := params.get(key):
            filters.append(f"issue_date {op} DATE '{date.fromisoformat(day).isoformat()}'")
    if term := params.get("q", "").strip():
        needle = f"strip_accents(lower({literal(term)}))"
        filters.append(f"contains(strip_accents(lower(concat_ws(' ', title, text))), {needle})")
    return " AND ".join(filters) or "true"


def summary(params) -> dict:
    # The denominator includes the same dates, publications and language, before the keyword.
    group = params.get("group", "")
    columns = {"": "", "publication": "newspaper", "year": "issue_year", "language": "language"}
    if group not in columns:
        raise ValueError("Group by publication, year or language.")
    col = columns[group]
    scope = dict(params)
    term = scope.pop("q", "")
    match = condition({"q": term, "include_rejected": True})
    rows = select(f"""
        SELECT {col + ' AS bucket,' if col else ''}
               count(*) AS records, count(*) FILTER (WHERE {match}) AS matches
        FROM {TABLE} WHERE {condition(scope)}
        {"GROUP BY 1 ORDER BY 1" if col else ""}
    """)
    return {"records": sum(r["records"] for r in rows), "matches": sum(r["matches"] for r in rows),
            "groups": rows if col else []}


def query(params) -> dict:
    if article := params.get("id"):
        rows = select(f"SELECT {FIELDS}, text FROM {TABLE} WHERE id = {literal(article)} LIMIT 1")
        if not rows:
            raise LookupError("Article no longer available.")
        return rows[0]

    if params.get("summary"):
        return summary(params)
    where = condition(params)
    offset = max(0, int(params.get("offset", 0)))
    rows = select(f"""
        SELECT {FIELDS}, left(text, 180) AS excerpt, count(*) OVER () AS total
        FROM {TABLE} WHERE {where}
        ORDER BY issue_year, issue_date, issue_id, pages[1], id
        LIMIT 40 OFFSET {offset}
    """)
    return {"papers": PAPERS, "total": rows[0]["total"] if rows else 0, "items": rows}


def newspapers(request: Request) -> JSONResponse:
    try:
        return JSONResponse(query(request.query_params))
    except LookupError as exc:
        return JSONResponse({"error": str(exc)}, status_code=404)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    except (ValueError, OverflowError):
        return JSONResponse({"error": "Check the year and page number."}, status_code=400)
    except (OSError, subprocess.SubprocessError):
        return JSONResponse({"error": "Could not read Corpus Presse. Check DuckDB and its Lance extension."}, status_code=503)
