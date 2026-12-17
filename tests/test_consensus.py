import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest
from starlette.testclient import TestClient

from zapiski import consensus as c
from zapiski.config import load_config
from zapiski.server import build_app


class Fake:
    def __init__(self, *pages):
        self.pages = list(pages)
        self.calls = []

    async def call_tool(self, name, args):
        assert name == "get_full_text"
        self.calls.append(args)
        return SimpleNamespace(is_error=False, content=[SimpleNamespace(type="text", text=self.pages.pop(0))])


def test_exact_continuation_and_footer():
    fake = Fake('w:1 (DOI 10.1234/test) · 2 words · chars 0 to 4 of 7\nAbc\n\nContinue: get_full_text(cursor="page2")',
                'w:1 · chars 4 to 7 of 7\ndef\n\nCharged 1 credit.')
    assert asyncio.run(c.full_text(fake, {"doi": "10.1234/test"})) == ("w:1", "Abc\ndef")
    assert fake.calls == [{"dois": ["10.1234/test"]}, {"cursor": "page2"}]


@pytest.mark.parametrize("response", [
    "w:1 · blocked: unavailable", "w:1 · chars 0 to 4 of 4\nabc", "w:2 · chars 0 to 3 of 3\nabc",
    "w:1 · chars 1 to 4 of 4\nabc", "w:1 · chars 0 to 3 of 4\nabc",
    'w:1 · chars 0 to 3 of 4\nabc\nContinue: get_full_text(cursor="x") · may cost 1 credit',
])
def test_refuse_incomplete_changed_or_chargeable(response):
    with pytest.raises(c.ConsensusError):
        asyncio.run(c.full_text(Fake(response), {"id": "w:1"}))


def test_selected_only_and_no_overwrites(cli_env, monkeypatch):
    cfg = load_config()
    col = cfg.collections["lit"]
    text = "## Title\n\nA complete example body."
    fake = Fake(f"w:1 · chars 0 to {len(text)} of {len(text)}\n{text}", "w:2 · blocked: unavailable")

    @asynccontextmanager
    async def session(key):
        yield fake

    async def discover(key, action, body):
        return {"papers": [{"title": f"Paper {i}", "id": f"w:{i}"} for i in [1, 2, 3]]}

    monkeypatch.setattr(c, "session", session)
    monkeypatch.setattr(c, "discover", discover)
    monkeypatch.setattr(c, "credential", lambda: "secret")
    jobs = []
    def start(self, loader, stores, action, name, force):
        jobs.append((action, name))
        return SimpleNamespace(id="job1")
    monkeypatch.setattr("zapiski.server.JobRunner.start", start)
    with TestClient(build_app(cfg)) as client:
        url = "/api/consensus"
        body = dict(action="import", collection="lit", ids=["w:1", "w:1", "w:2"])
        assert client.post(url, json=body).status_code == 400
        assert client.post(url, json={"action": "search"}).status_code == 200
        assert client.post(url, json=body, headers={"Origin": "https://example.org"}).status_code == 403
        assert client.post(url, json={**body, "collection": "not-found"}).status_code == 400
        r = client.post(url, json=body)
        assert "secret" not in r.text
        assert r.json()["job"] == "job1"
        assert r.json()["outcomes"][1]["error"]
        assert jobs == [("add", "lit")]
        assert fake.calls == [{"paper_ids": ["w:1"]}, {"paper_ids": ["w:2"]}]
        path = col.path / c.filename("w:1")
        assert path.read_text().endswith(text + "\n")
        assert len(list(col.path.glob("consensus-*.md"))) == 1
        path.write_text("User notes")
        assert not c.save(col, {}, "w:1", "other")
        assert path.read_text() == "User notes"
