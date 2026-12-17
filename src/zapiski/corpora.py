"""Read-only LanceDB sources. Only the connection settings live in Zapiski."""
from __future__ import annotations

import hashlib
import json
import subprocess
import threading
from pathlib import Path

from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse

from . import newspapers
from .config import config_dir

_lock = threading.Lock()


def registry() -> Path:
    return config_dir() / "corpora.json"


def saved() -> dict:
    path = registry()
    return json.loads(path.read_text(encoding="utf8")) if path.exists() else {}


def identifier(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def inspect_folder(folder: str) -> tuple[Path, dict]:
    path = Path(folder).expanduser().resolve()
    if not folder.strip() or not any(path.glob("*.lance/_versions")):
        raise ValueError("Select a LanceDB folder containing one or more .lance tables.")
    rows = newspapers.select(
        "SELECT table_name, column_name, data_type FROM information_schema.columns "
        "WHERE table_catalog='press' AND table_schema='main' ORDER BY table_name, ordinal_position", path)
    tables = {}
    for row in rows:
        tables.setdefault(row["table_name"], {})[row["column_name"]] = row["data_type"]
    return path, tables


def sources() -> list[dict]:
    items = []
    if (archive := newspapers.press_path()) and (archive / "articles.lance").is_dir():
        item = dict(key="press", name="Corpus Presse", kind="press", table="articles", papers=newspapers.PAPERS)
        try:
            counts = newspapers.select("SELECT newspaper, count(*) AS n FROM press.main.articles GROUP BY newspaper")
            item["counts"] = {row["newspaper"]: row["n"] for row in counts}
            item["count"] = sum(item["counts"].values())
        except (OSError, RuntimeError, subprocess.SubprocessError, ValueError):
            item["count"] = None
        items.append(item)
    for key, spec in saved().items():
        items.append(dict(key=key, kind="text", **spec))
    return items


def connect(body: dict) -> dict:
    if body.get("remove"):
        key = body["remove"]
        spec = None
    else:
        path, tables = inspect_folder(body.get("path", ""))
        if body.get("inspect"):
            return {"name": path.stem, "tables": tables}
        table = body.get("table", "")
        columns = tables.get(table, {})
        text = body.get("text", "")
        title = body.get("title", "")
        uid = body.get("id", "")
        if columns.get(text) != "VARCHAR" or (title and title not in columns) or (uid and uid not in columns):
            raise ValueError("Select a text column and valid optional columns.")
        if (archive := newspapers.press_path()) and path == archive.resolve() and table == "articles":
            return {"key": "press"}
        key = hashlib.sha256(f"{path}\0{table}".encode()).hexdigest()[:20]
        counts = "count(*) AS n"
        if uid:
            counts += f", count(DISTINCT CAST({identifier(uid)} AS VARCHAR)) AS ids"
        info = newspapers.select(f"SELECT {counts} FROM press.main.{identifier(table)}", path)[0]
        if uid and info["ids"] != info["n"]:
            raise ValueError("The ID column must be unique and non-null. Choose another column or automatic IDs.")
        spec = dict(name=body.get("name", "").strip() or table, path=str(path), table=table,
                    text=text, title=title, id=uid, count=info["n"])
    with _lock:
        data = saved()
        if spec is None:
            data.pop(key, None)
        else:
            data[key] = spec
        dest = registry()
        dest.parent.mkdir(parents=True, exist_ok=True)
        temp = dest.with_suffix(".tmp")
        temp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf8")
        temp.replace(dest)
    return {"key": key}


def table_query(key: str) -> tuple[str, Path]:
    spec = saved().get(key)
    if not spec:
        raise LookupError("This corpus is no longer connected.")
    table = identifier(spec["table"])
    text = identifier(spec["text"])
    title = identifier(spec["title"]) if spec["title"] else "''"
    # Content IDs keep the same text addressable if a Lance scan changes row order.
    uid = (f"CAST({identifier(spec['id'])} AS VARCHAR)" if spec["id"]
           else f"md5(to_json([{text}, CAST({title} AS VARCHAR)]))")
    base = (f"SELECT {uid} AS id, coalesce(CAST({title} AS VARCHAR), '') AS title, "
            f"coalesce({text}, '') AS text FROM press.main.{table}")
    path = Path(spec["path"])
    return base, path


def records(key: str, params) -> dict:
    if key == "press":
        return newspapers.query(params)
    base, path = table_query(key)
    if params.get("id") is not None:
        rows = newspapers.select(f"SELECT * FROM ({base}) WHERE id={newspapers.literal(params['id'])} LIMIT 1", path)
        if not rows:
            raise LookupError("Record unavailable.")
        return rows[0]
    term = newspapers.literal(params.get("q", "").strip())
    match = f"contains(strip_accents(lower(title || ' ' || text)), strip_accents(lower({term})))"
    if params.get("summary"):
        if any(params.get(k) for k in ("newspaper", "language", "from", "to", "start", "end", "group", "issue_id")):
            raise ValueError("This table supports keyword counts only.")
        return newspapers.select(
            f"SELECT count(*) AS records, count(*) FILTER (WHERE {match}) AS matches FROM ({base})", path)[0]
    offset = max(0, int(params.get("offset", 0)))
    rows = newspapers.select(f"""
        SELECT id, title, left(text, 180) AS excerpt, count(*) OVER () AS total
        FROM ({base}) WHERE {match}
        ORDER BY title, id LIMIT 40 OFFSET {offset}
    """, path)
    return {"total": rows[0]["total"] if rows else 0, "items": rows}


async def endpoint(request: Request) -> JSONResponse:
    try:
        if request.method == "POST":
            if request.headers.get("content-type", "").split(";")[0] != "application/json":
                raise ValueError("Expected a JSON connection request.")
            data = await run_in_threadpool(connect, await request.json())
        elif key := request.path_params.get("key"):
            data = await run_in_threadpool(records, key, request.query_params)
        else:
            data = await run_in_threadpool(sources)
        return JSONResponse(data)
    except LookupError as exc:
        return JSONResponse({"error": str(exc)}, status_code=404)
    except (ValueError, TypeError, AttributeError) as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    except (OSError, subprocess.SubprocessError):
        return JSONResponse({"error": "Could not access this corpus. Check the folder and DuckDB Lance extension."}, status_code=503)
