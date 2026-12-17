"""Shared selection, file publication and indexing for remote literature imports."""
import asyncio
import os
import tempfile
from pathlib import Path, PurePath

import yaml


class ImportFailure(Exception):
    pass


def publish(col, name, meta, text):
    target = col.path / name
    if not col.path.is_dir() or not PurePath(name).match(col.pattern.removeprefix("**/")):
        raise ImportFailure("Choose an existing literature folder that indexes Markdown files at its root.")
    # Publish only complete files. A second import cannot overwrite notes added by the author.
    header = yaml.safe_dump(meta, allow_unicode=True, default_flow_style=True, width=10**8)
    if target.with_suffix(".pdf").exists():
        raise ImportFailure("A PDF already uses this filename. No files changed.")
    with tempfile.NamedTemporaryFile(dir=col.path, prefix=".import-", delete=False, mode="w", encoding="utf8") as f:
        try:
            f.write("---\n" + header + "---\n\n" + text + "\n")
            f.close()
            os.link(f.name, target)
        except FileExistsError:
            return False
        finally:
            Path(f.name).unlink(missing_ok=True)
    return True


def make_endpoint(current_cfg, stores, runner, *, provider, actions, credential, discover, retrieve, filename, parse_doi=None):
    from starlette.responses import JSONResponse

    # Only IDs actually returned by this server can carry search metadata into a file.
    catalog = {}
    importing = asyncio.Lock()

    async def endpoint(request):
        def error(message, status=400):
            return JSONResponse({"error": message}, status_code=status)

        if request.headers.get("content-type", "").split(";")[0] != "application/json":
            return error("Expected JSON.")
        origin = request.headers.get("origin")
        if origin and origin != str(request.base_url).rstrip("/"):
            return error(f"Open {provider} from inside Zapiski.", 403)
        try:
            body = await request.json()
            action = body.get("action")
            if action not in actions:
                return error(f"Unknown {provider} operation.")
            key = await asyncio.to_thread(credential)
            if action != "import":
                result = await discover(key, action, body)
                for row in result.get("papers", []):
                    catalog[row["id"]] = row
                while len(catalog) > 500:
                    catalog.pop(next(iter(catalog)))
                return JSONResponse(result)
            cfg = current_cfg()
            col = cfg.collections.get(body.get("collection"))
            if not col or not col.path.is_dir():
                return error("Choose an available literature folder.")
            if not PurePath(filename("example")).match(col.pattern.removeprefix("**/")):
                return error("Choose a literature folder that indexes Markdown files at its root.")
            if parse_doi and (doi := body.get("doi")):
                doi = parse_doi(doi)
                items = [{"doi": doi}]
            else:
                ids = body.get("ids")
                if not isinstance(ids, list) or not 1 <= len(ids) <= 3:
                    return error("Select one to three items.")
                if any(pid not in catalog for pid in ids):
                    return error("Refresh the results and select the items again.")
                items = [catalog[pid] for pid in dict.fromkeys(ids)]
            if importing.locked() or runner.busy():
                return error("Wait for the current import or indexing job to finish.", 409)
            async with importing:
                outcomes = await retrieve(key, col, items, stores.get(cfg))
                response = {"outcomes": outcomes}
                if any(r.get("status") in ("Saved", "Already saved") for r in outcomes):
                    try:
                        job = runner.start(current_cfg, stores.get, "add", col.name, False)
                        response["job"] = job.id
                    except RuntimeError:
                        response["warning"] = "Files saved. Run Update in Collections after the current job."
                return JSONResponse(response)
        except ImportFailure as exc:
            return error(str(exc))
        except (TypeError, AttributeError, ValueError, KeyError):
            return error(f"Check your selection. {provider} returned no usable results.")
        except Exception:
            # Transport errors can include request headers. Never send them to the renderer.
            return error(f"Could not reach {provider}. Check your connection and credentials.", 502)

    return endpoint
