import shutil

import pytest

from zapiski import citations

requires_pandoc = pytest.mark.skipif(not shutil.which("pandoc"), reason="requires Pandoc")
entry = "@book{smith2020,author={Smith, John},title={Example},year={2020},publisher={Example Press}}"


@requires_pandoc
@pytest.mark.parametrize("style", citations.STYLES)
def test_styles(style):
    result = citations.format_citation(dict(source="@smith2020", entry=entry, style=style, page="23"))
    assert result["citation"] and "Smith" in result["reference"]
    assert result["latex"].endswith("[23]{smith2020}")
    assert result["biblatex"] == entry
    if style == "chicago-notes":
        assert result["latex"].startswith(r"\footcite") and "Smith" in result["citation"]
    if style == "apa":
        assert result["citation"] == "(Smith, 2020, p. 23)"


@requires_pandoc
def test_crossref(monkeypatch):
    record = {"DOI": "10.1234/test", "title": "Example", "type": "journal-article",
              "author": [{"given": "Jane", "family": "Doe", "affiliation": []}],
              "issued": {"date-parts": [[2024]]}, "container-title": ["Test Journal"], "reference": [{}]}
    monkeypatch.setattr(citations, "_lookup", lambda url: record.copy())
    result = citations.format_citation(dict(source="https://doi.org/10.1234/test"))
    assert "Test Journal" in result["reference"]
    assert "10.1234/test" in result["biblatex"]
    with pytest.raises(ValueError, match="different DOI"):
        citations.format_citation(dict(source="10.1234/wrong"))


@pytest.mark.parametrize("args", [dict(source="9780140328722"), dict(style="file"), dict(page="]"),
                                  dict(source="https://example.com/")])
def test_validation(args):
    with pytest.raises(ValueError):
        citations.format_citation(args)
