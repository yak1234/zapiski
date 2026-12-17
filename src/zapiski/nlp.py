"""Local text analysis. The worker receives only selected text or a scoped SELECT."""
from __future__ import annotations

import asyncio
import json
import os
import re
import signal
import subprocess
import sys
import unicodedata
from functools import lru_cache
from pathlib import Path

from . import corpora, newspapers

# Adapted from corpus-presse-nlp/scripts/analysis/topic_exploration_full.py.
FR_STOP = sorted(set((
    "les des une est pour que qui dans sur par pas plus avec son ses aux cette ont été sont mais nous vous leur leurs "
    "tout tous comme fait être avoir entre sans sous après avant dont deux elle ils elles ces notre votre même aussi "
    "bien très peut encore ainsi donc lui cet était avait ont fut ayant étant depuis pendant contre vers chez où "
    "une des les aux sur par pour avec dans mais que qui est sont été être avoir faire fait plus moins très tout tous "
    "toute toutes autre autres même mêmes cette ces cet celui celle ceux celles leur leurs notre votre nous vous ils elles "
    "elle lui leur dont lequel laquelle lesquels lesquelles auquel auxquels duquel desquels car donc mais ou où ni "
    "alors ainsi aussi bien encore toujours jamais déjà maintenant hier aujourd hui demain "
    "peut peuvent pourrait doit doivent faut faire fait font fera faisait dire dit disent voir voit "
    "trois quatre cinq six sept huit neuf dix cent mille premier première dernier dernière grand grande grands grandes "
    "petit petite nouveau nouvelle nouveaux nouvelles bon bonne seul seule seulement "
    "mois jour jours année années temps heure heures matin soir semaine place part suite côté point "
    "monsieur madame mme mm dr st"
).split()))

AR_STOP_RAW = (
    "في من على الى إلى عن أن ان إن هذا هذه التي الذي كان كانت قد لا ما مع بعد قبل بين كل ذلك هو هي أو او ثم لم لن "
    "حتى عند غير له لها لهم به بها فيه فيها منه منها عليه عليها اليه إليه وقد وهو وهي ولا وما وفي ومن وان وأن هناك "
    "هنا اذا إذا لكن بل أي اي نحن هم انه أنه انها أنها التى الذين هذا وهذا "
    "كما كان كانت يكون تكون تكونت كانت كانو كانوا ليس ليست ليكن "
    "هذه هذا ذلك تلك هؤلاء أولئك اولئك الذين اللاتي اللواتي التي الذي "
    "كل بعض جميع غير سوى نحو حول فوق تحت امام أمام خلف دون عبر خلال ضمن منذ "
    "ايضا أيضا كذلك فقط جدا جداً ربما لعل كأن كانما كأنما حيث حين عندما بينما "
    "يوم أيام سنة سنوات شهر أشهر عام أعوام وقت ساعة صباح مساء اليوم امس أمس "
    "قال قالت يقول تقول ذكر ذكرت جاء جاءت تم تمت يمكن يجب "
    "عدد عدة كثير كثيرة قليل قليلة كبير كبيرة صغير صغيرة جديد جديدة آخر اخرى أخرى "
    "بن ابو أبو عبد الله"
).split()


def norm_fr(text: str) -> str:
    """Rejoin OCR line-break hyphenations (e.g., 'algé- rie' -> 'algérie') before tokenization."""
    text = re.sub(r"([A-Za-zÀ-ÖØ-öø-ÿœŒ])-\s*\n\s*([A-Za-zÀ-ÖØ-öø-ÿœŒ])", r"\1\2", text)
    text = re.sub(r"([A-Za-zÀ-ÖØ-öø-ÿœŒ])-\s+([a-zà-öø-ÿœ]{2,})", r"\1\2", text)
    return text


def norm_ar(text: str) -> str:
    """Light Arabic normalization for tokenization only (diacritics, tatweel, alef/ya variants)."""
    text = re.sub(r"[\u0640\u064b-\u065f\u0670]", "", text)
    text = re.sub(r"[أإآٱ]", "ا", text)
    text = text.replace("ى", "ي")
    return text


AR_STOP = sorted({norm_ar(w) for w in AR_STOP_RAW})


PAPER_COUNTS = {
    "table1": {"figaro": 4536, "lhumanite": 802, "echo_alger": 2134, "al_umma": 705, "alam": 1614, "al_saada": 1790},
    "vichy": {"echo_alger": 930, "al_saada": 2486},
}
LANGUAGES = {"fr": "French", "ar": "Arabic", "en": "English"}


def paper_query(source):
    # The later Al-Saada supplement (1940–44) is a separate experiment in the paper.
    columns = "id, title, text, newspaper, language, issue_date, issue_year, vector"
    common = "status='retained' AND length(trim(text)) >= 300"
    if source == "vichy":
        return " UNION ALL ".join(
            f"SELECT {columns} FROM press.main.{table} WHERE {common} AND newspaper='{paper}' "
            "AND issue_year BETWEEN 1940 AND 1944"
            for table, paper in (("articles", "echo_alger"), ("sample_articles", "al_saada")))
    return f"""
        WITH src AS (
            SELECT {columns} FROM press.main.articles WHERE {common}
            UNION ALL
            SELECT {columns} FROM press.main.sample_articles WHERE {common} AND newspaper='al_saada'
        )
        SELECT src.* FROM src JOIN (
            SELECT id, stance, any_topic, row_number() OVER () AS position
            FROM press.main.stance_predictions_gemma_decision
        ) p USING (id)
        WHERE (p.stance > 0 OR p.any_topic)
          AND (src.newspaper != 'figaro' OR src.issue_date IS NULL OR src.issue_date <= '1954-10-31')
          AND (src.newspaper != 'al_saada' OR src.issue_year IN (1933,1934,1935,1936,1937,1938,1946,1947,1948,1949,1950,1952))
        ORDER BY p.position
    """


def prepare(body, store):
    from .metadata import display_label

    source = body.get("source", "")
    ids = body.get("ids", [])
    whole = body.get("all") is True
    if not source or not isinstance(ids, list) or whole == bool(ids):
        raise ValueError("Choose documents or explicitly select the corpus.")
    if any(not isinstance(i, str) or not i for i in ids):
        raise ValueError("Invalid document ID.")
    ids = list(dict.fromkeys(ids))
    press = source in ("press", *PAPER_COUNTS)
    plan = dict(source=source, preview=body.get("preview") is True, ids=ids, markdown=not press,
                language=body.get("language", "en"), small=body.get("small") is True)
    if plan["language"] not in LANGUAGES:
        raise ValueError("Choose a language.")
    if body.get("saved"):
        if source not in PAPER_COUNTS or not whole or body.get("filters"):
            raise ValueError("Saved results are only available for the complete paper selections.")
        plan["saved"] = True
        return plan
    if source == "literature":
        collection = body.get("collection")
        if not collection or whole:
            raise ValueError("Select documents in one literature collection.")
        rows = []
        for uid in ids:
            doc = store.find_document(uid, [collection]) if uid.startswith("#") else None
            if not doc or doc["docid"] != uid or doc["collection"] != collection:
                raise ValueError("A document has changed. Refresh the selection.")
            rows.append(dict(id=uid, title=display_label(doc), text=doc["raw_text"]))
            if plan["preview"]:
                break
        plan["rows"] = rows
    else:
        filters = body.get("filters", {})
        allowed = {"newspaper", "language", "from", "to", "q"} if source == "press" else {"q"}
        if not isinstance(filters, dict) or set(filters) - allowed:
            raise ValueError("Filters do not match this corpus.")
        if source in PAPER_COUNTS:
            if filters or ids or plan["small"]:
                raise ValueError("Use the complete selection for this paper analysis.")
            table, path, condition = f"({paper_query(source)})", None, "true"
        elif source == "press":
            table, path = newspapers.TABLE, None
            condition = newspapers.condition(filters)
        else:
            base, path = corpora.table_query(source)
            table = f"({base})"
            term = newspapers.literal(filters.get("q", "").strip())
            condition = f"contains(strip_accents(lower(title || ' ' || text)), strip_accents(lower({term})))"
        if ids:
            condition += " AND id IN (" + ",".join(map(newspapers.literal, ids)) + ")"
        fields = "id, title, text"
        if press and not plan["preview"]:
            fields += ", newspaper, language, issue_year, vector"
        sql = f"SELECT {fields} FROM {table} WHERE {condition}"
        if plan["preview"]:
            sql += " LIMIT 1"
        plan["command"] = newspapers.command(sql, path)
    return plan


def saved_results(source):
    name = "topic_exploration_" + ("full" if source == "table1" else "vichy")
    archive = newspapers.press_path()
    if not archive:
        raise ValueError("Connect the press archive first.")
    path = archive.parent / "outputs/stance/decision-models" / name / (name + ".json")
    if not path.is_file():
        raise ValueError("The saved paper results are unavailable. Run a new model instead.")
    data = json.loads(path.read_text())
    groups = []
    for key in (("fr", "ar") if source == "table1" else ("echo_alger", "al_saada")):
        group = data[key]
        groups.append(dict(label=LANGUAGES.get(key, key), metrics=group["bertopic_metrics"],
                           topics=group["clusters"], bigrams=group.get("distinctive_bigrams", group.get("phase_bigrams"))))
    return dict(groups=groups, saved=True, source=source, embedding="Qwen3 Embedding 8B")


async def run(request, plan):
    """Keep large fits out of the UI server, and stop the worker if the tab cancels."""
    if plan.get("saved"):
        return saved_results(plan["source"])
    from .config import config_dir
    worker_path = config_dir() / "topic-python.txt"
    python = os.getenv("ZAPISKI_TOPIC_PYTHON")
    if not python and worker_path.is_file():
        python = worker_path.read_text(encoding="utf8").strip()
    runtime = Path(python or sys.executable).expanduser()
    env = dict(os.environ, HF_HUB_OFFLINE="1", TOKENIZERS_PARALLELISM="false", OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1", VECLIB_MAXIMUM_THREADS="1",
               PYTHONPATH=str(Path(__file__).resolve().parents[1]))
    worker = await asyncio.create_subprocess_exec(
        str(runtime) if runtime.exists() else sys.executable, "-m", "zapiski.nlp", stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=env, start_new_session=True)
    task = asyncio.create_task(worker.communicate(json.dumps(plan, ensure_ascii=False).encode()))
    try:
        while not task.done():
            await asyncio.wait({task}, timeout=0.4)
            if not task.done() and await request.is_disconnected():
                raise ValueError("Analysis cancelled.")
        output, errors = task.result()
        if worker.returncode:
            print(errors.decode(errors="replace")[-1200:], file=sys.stderr)
            raise ValueError("Analysis failed. Check the source and installed NLP dependencies.")
        return json.loads(output)
    finally:
        if worker.returncode is None:
            try:
                os.killpg(worker.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass
            await worker.wait()


def documents(plan):
    if "rows" in plan:
        yield from plan["rows"]
        return
    with subprocess.Popen(plan["command"], stdout=subprocess.PIPE, text=True) as query:
        for line in query.stdout:
            row = line.strip().removeprefix("[").removesuffix(",").removesuffix("]")
            if row:
                yield json.loads(row)
        if query.wait():
            raise ValueError("Could not read the selected records.")


def prose(text, markdown=True):
    """Keep visible prose once, without using overlapping search chunks."""
    text = unicodedata.normalize("NFC", text or "")
    if markdown:
        text = re.sub(r"\A---[ \t]*\r?\n.*?^(?:---|\.\.\.)[ \t]*\r?$", "", text, count=1, flags=re.M | re.S)
        text = re.sub(r"(?im)^\s*arxiv:\s*\d{4}\.\d+[^\n]*$", "", text)
        text = re.sub(r"(?ms)^\[\^[^\]]+\]:[^\n]*(?:\n(?:\t|    )[^\n]*)*", "", text)
        text = re.sub(r"(?ms)^\s*\|\s*\n.*?^\s*\|\s*(?=\n\s*\n|\Z)", "", text)
    text = re.sub(r"(?is)<!--.*?-->|<(script|style|table|pre|code)\b[^>]*>.*?</\1>", " ", text)
    text = re.sub(r"<[/!]?[a-zA-Z][^>\n]*>", " ", text)
    text = re.sub(r"(?s)\$\$.*?\$\$|\\\[.*?\\\]|\\\(.*?\\\)|\$[^$\n]+\$", " ", text)
    text = re.sub(r"\\(?:cite\w*|ref|label|url|includegraphics|begin|end|bibliography)\*?(?:\[[^\]]*\])?\{[^}]*\}", " ", text)
    text = re.sub(r"\\[a-zA-Z]+\*?(?=\{)|\[\^[^\]]+\]|\[@[^\]]+\]", "", text)
    if markdown:
        text = markdown_prose(text)
    text = re.sub(r"(?:https?://|www\.)[^\s<>]+|\S+@\S+\.\S+", " ", text, flags=re.I)
    return re.sub(r"\s+", " ", norm_fr(text)).strip()


def markdown_prose(text):
    from .parser import _BIB_TITLE_RE, _INDEX_TITLE_RE, _NOTES_TITLE_RE
    tokens = markdown_parser().parse(text)
    parts = []
    skip_level = 0
    table = False
    for i, token in enumerate(tokens):
        if token.type == "heading_open":
            level = int(token.tag[1:])
            heading = tokens[i + 1].content.strip(" *_")
            if skip_level and level <= skip_level:
                skip_level = 0
            if not skip_level and any(p.fullmatch(heading) for p in (_BIB_TITLE_RE, _INDEX_TITLE_RE, _NOTES_TITLE_RE)):
                skip_level = level
        if token.type in ("table_open", "table_close"):
            table = token.type == "table_open"
        if skip_level or table or token.type != "inline" or tokens[i - 1].type == "heading_open":
            continue
        parts.append("".join(t.content if t.type == "text" else " " if t.type in
                             ("softbreak", "hardbreak", "code_inline", "image") else "" for t in token.children))
    return "\n".join(parts)




@lru_cache(maxsize=1)
def markdown_parser():
    from markdown_it import MarkdownIt
    return MarkdownIt("commonmark").enable("table")


def analyze(plan):
    from collections import Counter, defaultdict
    import numpy as np

    groups = defaultdict(list)
    counts, seen = Counter(), set()
    source = plan["source"]
    for doc in documents(plan):
        raw = doc["text"] or ""
        # Stored OCR is already plain text. Preserve it for the paper's tokenizers.
        clean = prose(raw) if plan["markdown"] else raw.strip()
        label = doc["title"] or clean[:95] or doc["id"]
        if plan["preview"]:
            return {"title": label, "raw": raw[:1200], "clean": clean[:1200]}
        seen.add(doc["id"])
        if not clean:
            continue
        if not plan["markdown"]:
            counts[doc["newspaper"]] += 1
            v = np.asarray(doc.pop("vector"), dtype=np.float32)
            if v.shape != (4096,) or not np.isfinite(v).all() or not v.any():
                raise ValueError("Missing or invalid Qwen3 vector in " + doc["id"])
            doc["embedding"] = v
            key = doc["newspaper"] if source == "vichy" else doc["language"]
            doc["text"] = clean
            groups[key].append(doc)
        else:
            words = clean.split()
            for i in range(0, len(words), 180):
                groups[plan["language"]].append(dict(id=doc["id"], title=label, language=plan["language"],
                    text=" ".join(words[i:i + 180]), position=i + 1))
    if plan["ids"] and set(plan["ids"]) != seen:
        raise ValueError("Some records are no longer in this selection. Refresh and retry.")
    if not groups:
        raise ValueError("No readable text in the selection.")
    if source in PAPER_COUNTS and (counts != PAPER_COUNTS[source] or sum(counts.values()) != len(seen)):
        raise ValueError(f"Current records differ from the paper sample. Found {dict(counts)}.")
    if plan["markdown"]:
        from .config import load_config
        from .daemon import LlamaDaemonManager
        daemon = LlamaDaemonManager(load_config())
        embedding = daemon.cfg.embed_model.split("/")[-1]
        for rows in groups.values():
            if len(rows) < 8:
                raise ValueError("BERTopic needs at least eight passages. Select more text.")
            vectors = daemon.embed_texts([daemon.format_document(r["text"]) for r in rows])
            for row, vec in zip(rows, vectors):
                row["embedding"] = vec
    else:
        embedding = "Qwen3 Embedding 8B"
    from .topic_model import fit
    results = []
    for key, rows in groups.items():
        label = LANGUAGES.get(key, key)
        try:
            results.append(fit(rows, label, source == "vichy", plan["small"]))
        except ValueError as exc:
            results.append({"label": label, "error": str(exc), "count": len(rows)})
    return dict(source=source, groups=results, embedding=embedding, documents=len(seen), saved=False)


if __name__ == "__main__":
    try:
        print(json.dumps(analyze(json.load(sys.stdin)), ensure_ascii=False, allow_nan=False))
    except (ValueError, OSError, RuntimeError, ImportError) as exc:
        print(json.dumps({"error": str(exc)}))
