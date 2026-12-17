"""Selections and preprocessing for the isolated BERTopic worker."""
import pytest
from starlette.testclient import TestClient

from zapiski import nlp
from zapiski.config import load_config
from zapiski.server import build_app


def test_markdown_prose():
    text = """---
author: ignored
---
# Heading
**Paris** and [Alger](https://example.test) with $x+y$ math.[^1]

![caption](figure.png)

```python
secret()
```

| column | more |
| --- | --- |
| data | data |

[^1]: Footnote

## References
More citations
"""
    assert nlp.prose(text) == "Paris and Alger with math."
    assert nlp.norm_ar("أَلْجَزَائِر") == "الجزائر"
    assert nlp.norm_fr("algé-\nrie") == "algérie"


def test_selection_is_explicit():
    for body in ({}, {"source": "press", "ids": []}, {"source": "press", "all": True, "ids": ["x"]},
                 {"source": "table1", "all": True, "filters": {"language": "ar"}},
                 {"source": "literature", "all": True}, {"source": "press", "saved": True, "all": True}):
        with pytest.raises(ValueError):
            nlp.prepare(body, None)


def test_only_selected_docs_are_sent_to_worker(cli_env):
    with TestClient(build_app(load_config())) as client:
        docs = client.get("/api/collections/lit/documents").json()
        short = next(d["docid"] for d in docs if d["rel_path"] == "short.md")
        body = {"source": "literature", "collection": "lit", "ids": [short], "preview": True}
        result = client.post("/api/nlp", json=body)
        assert result.status_code == 200, result.text
        assert result.json()["clean"] == "Al-Umma was founded in 1930."
        assert client.post("/api/nlp", json={**body, "collection": "different"}).status_code == 400
        assert client.post("/api/nlp", json={**body, "ids": []}).status_code == 400


def test_corpus_filters_intersect_selected_ids(monkeypatch):
    monkeypatch.setattr(nlp.newspapers, "command", lambda sql, path: sql)
    spec = nlp.prepare({"source": "press", "filters": {"newspaper": "alam", "from": 1947},
                        "ids": ["record1", "record2"]}, None)
    query = spec["command"]
    for term in ("record1", "record2", "alam"):
        assert nlp.newspapers.literal(term) in query
    assert "status = 'retained'" in query and "issue_year >= 1947 AND id IN" in query
    assert "sample_articles" not in query and "stance_predictions" not in query


def test_paper_populations_are_separate():
    sql = nlp.paper_query("table1")
    assert "1954-10-31" in sql and "ORDER BY p.position" in sql
    assert "1938,1946" in sql
    assert "1940 AND 1944" in nlp.paper_query("vichy")
    assert sum(nlp.PAPER_COUNTS["table1"].values()) == 11581
