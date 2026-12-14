"""BibTeX entries: identifiers (doi, eprint) are written as they are; other fields are escaped."""

from __future__ import annotations

from zapiski.bibtex import bibtex_for


def test_doi_and_eprint_are_not_escaped():
    row = {
        "meta_title": "R&D_studies",
        "meta_creators": ["Ahmed Boucherf"],
        "meta_year": 1999,
        "meta_container": None,
        "meta_doi": "10.1002/(SICI)1097-4571_199903%2950:3",
        "meta_arxiv": "math_GT/9901001#v2",
        "citekey": "boucherf1999",
        "rel_path": "a.md",
        "docid": "#abc",
    }
    _key, bib = bibtex_for(row)
    assert "doi = {10.1002/(SICI)1097-4571_199903%2950:3}" in bib
    assert "eprint = {math_GT/9901001#v2}" in bib
    assert r"title = {R\&D\_studies}" in bib
