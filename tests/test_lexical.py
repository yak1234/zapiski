"""Keyword, phrase and typo search on LanceDB full-text indexes (lexical.py)."""

from __future__ import annotations

import hashlib

import pytest

from zapiski import lexical
from zapiski.filters import SearchFilters
from zapiski.store import Store, docid_for, stable_doc_key

# Twelve long words that occur nowhere in the corpus, longest first (relaxed / fuzzy cap tests).
_NONSENSE = [
    "qqqqqqqqqqqqqqqq", "wwwwwwwwwwwwwww", "zzzzzzzzzzzzzz", "xxxxxxxxxxxxx", "vvvvvvvvvvvv",
    "kkkkkkkkkkk", "jjjjjjjjjj", "yyyyyyyyy", "pppppppp", "fffffff", "hhhhhh", "ggggg",
]


def _doc(collection: str, rel_path: str, title: str) -> dict:
    return {
        "doc_key": stable_doc_key(collection, rel_path),
        "docid": docid_for(collection, rel_path),
        "collection": collection,
        "rel_path": rel_path,
        "abs_path": f"/abs/{collection}/{rel_path}",
        "source_type": "md",
        "sha256": hashlib.sha256(rel_path.encode()).hexdigest(),
        "mtime_ns": 1,
        "size_bytes": 10,
        "title": title,
        "citekey": None,
        "authors": None,
        "year": None,
        "page_count": None,
        "line_count": 1,
        "raw_text": "",
        "updated_at": 1.0,
    }


def _chunk(seq: int, text: str, *, title: str, kind: str = "body", heading: str = "Intro") -> dict:
    return {
        "seq": seq,
        "kind": kind,
        "title": title,
        "heading_path": heading,
        "text": text,
        "line_start": seq + 1,
        "line_end": seq + 1,
        "page_num": None,
        "char_start": 0,
        "char_end": len(text),
    }


DOCS: list[tuple[str, str, str, list[tuple[str, str]]]] = [
    # (collection, rel_path, title, [(kind, text), ...])
    ("press", "echo.md", "Le quotidien colonial", [("body", "Le journal L'Écho d'Alger paraît chaque matin.")]),
    (
        "press",
        "radio.md",
        "Broadcasting",
        [
            ("body", "Radio Bari broadcast Arabic programmes from Italy."),
            ("body", "The radio station in Algiers read the news daily."),
            ("footnote", "A radio licence cost ten francs."),
            ("body", "The war of the waves was fought over the air."),
            ("body", "Waves of the war reached every café."),
        ],
    ),
    ("press", "umma.md", "Al-Umma newspaper", [("body", "A reformist weekly printed in Paris.")]),
    (
        "press",
        "reviews.md",
        "Reviews",
        [("body", "One article cited Al-Umma once among many other newspapers, journals and reviews.")],
    ),
    ("press", "arabic.md", "Arabic press", [("body", "تاريخ الصّحافة الجزائرية في القرن العشرين")]),
    (
        "press",
        "badis.md",
        "Reformists",
        [("body", "Ben Badis founded the Shihab review."), ("body", "The kif market was busy.")],
    ),
    ("other", "elsewhere.md", "Elsewhere", [("body", "A radio set in every village.")]),
]


@pytest.fixture(scope="module")
def store(tmp_path_factory) -> Store:
    st = Store.open(tmp_path_factory.mktemp("lex") / "zapiski.lancedb")
    for collection, rel_path, title, chunks in DOCS:
        st.replace_document(
            _doc(collection, rel_path, title),
            [],
            [_chunk(i, text, title=title, kind=kind) for i, (kind, text) in enumerate(chunks)],
        )
    lexical.ensure_indexes(st)
    return st


def _texts(store: Store, ranked: list[tuple[int, float]]) -> list[str]:
    rows = store.chunks_by_ids([cid for cid, _ in ranked])
    return [rows[cid]["text"] for cid, _ in ranked]


def _bm25(store: Store, q: str, filters: SearchFilters | None = None, limit: int = 80):
    return lexical.bm25_candidates(store, q, filters or SearchFilters(), limit=limit)


def test_indexes_created(store):
    names = {i.name for i in store._table("chunks").list_indices()}
    assert {"text_idx", "text_ng_idx", "title_idx", "heading_path_idx"} <= names


def test_folding_ecrit_equals_ecrit(store):
    a, _ = _bm25(store, "Écho d'Alger")
    b, _ = _bm25(store, "Echo d Alger")
    assert a and b
    assert a[0][0] == b[0][0]
    assert "Écho d'Alger" in _texts(store, a[:1])[0]


def test_all_terms_rank_above_any_term(store):
    ranked, _ = _bm25(store, "radio Bari")
    texts = _texts(store, ranked)
    both = next(i for i, t in enumerate(texts) if "Bari" in t)
    only = next(i for i, t in enumerate(texts) if "radio station" in t)
    assert both < only
    assert ranked[both][1] > ranked[only][1]


def test_title_match_boosted(store):
    ranked, _ = _bm25(store, "Al-Umma")
    texts = _texts(store, ranked)
    assert texts[0] == "A reformist weekly printed in Paris."
    assert any("cited Al-Umma" in t for t in texts[1:])


def test_phrase(store):
    ranked, hl = _bm25(store, '"war of the waves"')
    assert _texts(store, ranked) == ["The war of the waves was fought over the air."]
    assert hl == ["war", "of", "the", "waves"]


def test_negation_excludes(store):
    ranked, _ = _bm25(store, "radio -Bari")
    texts = _texts(store, ranked)
    assert texts
    assert all("bari" not in t.lower() for t in texts)


def test_prefix(store):
    ranked, _ = _bm25(store, "programm*")
    assert _texts(store, ranked) == ["Radio Bari broadcast Arabic programmes from Italy."]
    # a prefix that also hits the chunk title ("Broadcasting") matches every chunk of that doc
    ranked, _ = _bm25(store, "broad*")
    texts = _texts(store, ranked)
    assert len(texts) == 5 and texts[0] == "Radio Bari broadcast Arabic programmes from Italy."


def test_relaxed_pass_finds_partial_match_with_discount(store):
    ranked, _ = _bm25(store, "Shihab nonexistentword")
    texts = _texts(store, ranked)
    assert texts == ["Ben Badis founded the Shihab review."]
    assert ranked[0][1] < 0.72


def test_relaxed_pass_uses_all_terms_not_12_longest(store):
    # 13 terms: the only one that occurs is the 13th and shortest ("kif").
    query = " ".join([*_NONSENSE, "kif"])
    ranked, _ = _bm25(store, query)
    assert _texts(store, ranked) == ["The kif market was busy."]


def test_typo_found_by_fuzzy(store):
    ranked = lexical.fuzzy_candidates(store, "Badls", SearchFilters())
    texts = _texts(store, ranked)
    assert texts and texts[0] == "Ben Badis founded the Shihab review."


def test_fuzzy_ocr_substring_via_ngram(store, tmp_path):
    st = Store.open(tmp_path / "ocr.lancedb")
    st.replace_document(
        _doc("press", "ocr.md", "OCR"),
        [],
        [_chunk(0, "Readers began buying *UEcho d'Alger* after 1945.", title="OCR"), _chunk(1, "Nothing here.", title="OCR")],
    )
    lexical.ensure_indexes(st)
    ranked = lexical.fuzzy_candidates(st, "L'Echo d'Alger", SearchFilters())
    assert _texts(st, ranked) == ["Readers began buying *UEcho d'Alger* after 1945."]


def test_fuzzy_uses_all_terms_not_6(store):
    # 7 typo-eligible terms: only the 7th ("Shihob", a typo of "Shihab") matches anything.
    query = " ".join([*_NONSENSE[:6], "Shihob"])
    ranked = lexical.fuzzy_candidates(store, query, SearchFilters())
    assert _texts(store, ranked)[:1] == ["Ben Badis founded the Shihab review."]


def test_arabic_without_shadda_matches(store):
    ranked, _ = _bm25(store, "الصحافة")
    texts = _texts(store, ranked)
    assert texts == ["تاريخ الصّحافة الجزائرية في القرن العشرين"]
    # and the other way round: a query written with shadda finds it too
    ranked2, _ = _bm25(store, "الصّحافة")
    assert [c for c, _ in ranked2] == [c for c, _ in ranked]


@pytest.mark.parametrize("q", ['"', "-press", "the", "", "   ", "AND OR", "?!", "-the -press"])
def test_junk_queries_return_empty(store, q):
    ranked, _ = _bm25(store, q)
    assert ranked == []
    assert lexical.fuzzy_candidates(store, q, SearchFilters()) == []


def test_kind_filter_and_collection_filter(store):
    ranked, _ = _bm25(store, "radio", SearchFilters(include_kinds={"footnote"}))
    assert _texts(store, ranked) == ["A radio licence cost ten francs."]

    ranked, _ = _bm25(store, "radio", SearchFilters(exclude_kinds={"footnote"}, collections=["press"]))
    texts = _texts(store, ranked)
    assert "A radio licence cost ten francs." not in texts
    assert "A radio set in every village." not in texts
    assert texts

    ranked, _ = _bm25(store, "radio", SearchFilters(collections=["other"]))
    assert _texts(store, ranked) == ["A radio set in every village."]

    fz = lexical.fuzzy_candidates(store, "rabio", SearchFilters(collections=["other"]))
    assert _texts(store, fz) == ["A radio set in every village."]


def test_kind_weight_applied(store):
    ranked, _ = _bm25(store, "radio")
    by_text = dict(zip(_texts(store, ranked), (s for _, s in ranked)))
    ranked_nopen, _ = _bm25(store, "radio", SearchFilters(no_kind_penalty=True))
    by_text_nopen = dict(zip(_texts(store, ranked_nopen), (s for _, s in ranked_nopen)))
    foot = "A radio licence cost ten francs."
    assert by_text[foot] == pytest.approx(by_text_nopen[foot] * 0.72)


def test_rows_added_after_indexing_are_found(tmp_path):
    st = Store.open(tmp_path / "late.lancedb")
    st.replace_document(_doc("press", "a.md", "A"), [], [_chunk(0, "first text", title="A")])
    lexical.ensure_indexes(st)
    st.replace_document(_doc("press", "b.md", "B"), [], [_chunk(0, "second zanzibar text", title="B")])
    ranked, _ = _bm25(st, "zanzibar")
    assert _texts(st, ranked) == ["second zanzibar text"]


def test_lancedb_errors_propagate(store, monkeypatch):
    # A query on a column that does not exist is a real LanceDB error; lexical must not swallow it.
    monkeypatch.setattr(lexical, "WORD_COLUMNS", ("title_folded", "heading_path_folded", "no_such_column"))
    with pytest.raises(RuntimeError, match="no_such_column"):
        _bm25(store, "radio")


# ---------------------------------------------------------------------- ligatures (œ, æ, ß)


@pytest.fixture(scope="module")
def lig_store(tmp_path_factory) -> Store:
    st = Store.open(tmp_path_factory.mktemp("lig") / "zapiski.lancedb")
    texts = [
        "Une œuvre majeure du roman algérien.",
        "Cette oeuvre fut publiée à Paris.",
        "Il avait le cœur gros.",
        "Le coeur de la ville battait.",
        "ŒUVRES COMPLÈTES en deux tomes.",
        "Ein Haus an der Straße.",
        "The æther carried the signal.",
        "Nothing relevant here.",
    ]
    st.replace_document(_doc("press", "lig.md", "Ligatures"), [], [_chunk(i, t, title="Ligatures") for i, t in enumerate(texts)])
    lexical.ensure_indexes(st)
    return st


def test_fold_text_expands_ligatures_like_ascii_folding():
    from zapiski.query_parser import fold_for_index, fold_text

    assert fold_text("œuvre Œuvre æther Æther Straße STRAẞE") == "oeuvre OEuvre aether AEther Strasse STRASSE"
    assert fold_for_index("Cœur") == "coeur"


def test_prefix_with_and_without_ligature_matches_the_same_chunks(lig_store):
    a, _ = _bm25(lig_store, "oeuv*")
    b, _ = _bm25(lig_store, "œuv*")
    assert sorted(cid for cid, _ in a) == sorted(cid for cid, _ in b)
    assert set(_texts(lig_store, a)) == {
        "Une œuvre majeure du roman algérien.",
        "Cette oeuvre fut publiée à Paris.",
        "ŒUVRES COMPLÈTES en deux tomes.",
    }


def test_word_with_and_without_ligature_matches_both_spellings(lig_store):
    both = {"Il avait le cœur gros.", "Le coeur de la ville battait."}
    a, _ = _bm25(lig_store, "coeur")
    b, _ = _bm25(lig_store, "cœur")
    assert set(_texts(lig_store, a)) == both
    assert set(_texts(lig_store, b)) == both
    s, _ = _bm25(lig_store, "strasse")
    assert _texts(lig_store, s) == ["Ein Haus an der Straße."]
    e, _ = _bm25(lig_store, "aether")
    assert _texts(lig_store, e) == ["The æther carried the signal."]


def test_typo_pass_with_and_without_ligature_matches_both_spellings(lig_store):
    both = {"Il avait le cœur gros.", "Le coeur de la ville battait."}
    a = lexical.fuzzy_candidates(lig_store, "coeur", SearchFilters())
    b = lexical.fuzzy_candidates(lig_store, "cœur", SearchFilters())
    assert set(_texts(lig_store, a)) == both
    assert set(_texts(lig_store, b)) == both
