import asyncio
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from zapiski import readwise as rw
from zapiski.config import load_config
from zapiski.server import build_app


def test_selected_import_and_distinct_notebook(cli_env, monkeypatch):
    calls = []

    async def get(key, path, **params):
        calls.append((path, params))
        if path == "v2/books/":
            return {"results": [{"id": 12, "title": "Title", "num_highlights": 1}]}
        if path == "v2/export/":
            assert params == {"ids": "12"}
            return {"results": [{"user_book_id": 12, "title": "Title", "highlights": [
                {"text": "Excerpt", "note": "Annotation"}, {"text": "Removed", "is_deleted": True}]}]}
        if "id" in params:
            assert params == {"id": "12", "withHtmlContent": "true"}
            return {"results": [{"id": "12", "title": "Title", "html_content": "<p>Body</p>"}]}
        return {"results": [{"id": "12", "title": "Title"}, {"id": "13", "title": "Second"},
                            {"id": "14", "parent_id": "12"}], "nextPageCursor": "next"}

    monkeypatch.setattr(rw, "get", get)
    monkeypatch.setattr(rw, "credential", lambda: "private-token")
    monkeypatch.setattr(rw, "markdown", lambda html: "Body")
    monkeypatch.setattr("zapiski.server.JobRunner.start", lambda *args: SimpleNamespace(id="index"))
    cfg = load_config()
    folder = cfg.collections["lit"].path
    with TestClient(build_app(cfg)) as client:
        url = "/api/readwise"
        body = dict(action="import", collection="lit", ids=["reader-12"])
        assert client.post(url, json=body).status_code == 400
        assert client.post(url, json=body, headers={"origin": "https://example.com"}).status_code == 403
        page = client.post(url, json=dict(action="later", query="tag", cursor="prev"))
        assert "private-token" not in page.text
        assert len(page.json()["papers"]) == 2 and page.json()["cursor"] == "next"
        assert calls[-1][1] == dict(location="later", tag="tag", pageCursor="prev", limit=20)
        assert client.post(url, json=body).json()["job"] == "index"
        path = folder / rw.filename("reader-12")
        assert path.read_text().endswith("Body\n")
        assert not (folder / rw.filename("reader-13")).exists()
        path.write_text("My notes")
        count = len(calls)
        assert client.post(url, json=body).json()["outcomes"][0]["status"] == "Already saved"
        assert len(calls) == count and path.read_text() == "My notes"
        client.post(url, json={"action": "highlights"})
        body["ids"] = ["highlights-12"]
        assert client.post(url, json=body).json()["job"] == "index"
        notebook = (folder / rw.filename("highlights-12")).read_text()
        assert "Excerpt" in notebook and "Annotation" in notebook and "Removed" not in notebook


@pytest.mark.parametrize("doc", [{"id": "other", "html_content": "wrong"}, {"id": "12", "summary": "Summary"}])
def test_refuse_missing_or_wrong_text(monkeypatch, doc):
    async def get(*args, **kwargs):
        return {"results": [doc]}
    monkeypatch.setattr(rw, "get", get)
    with pytest.raises(rw.ImportFailure):
        asyncio.run(rw.content("key", {"id": "reader-12"}))
