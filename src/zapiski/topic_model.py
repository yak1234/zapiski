"""Corpus Presse topic_exploration_full.py and topic_exploration_vichy.py, without the NMF comparison."""
from __future__ import annotations

from collections import Counter
import warnings

import numpy as np
from sklearn.feature_extraction.text import CountVectorizer, ENGLISH_STOP_WORDS
from sklearn.preprocessing import normalize

from .nlp import AR_STOP, FR_STOP, norm_ar, norm_fr

FR_PATTERN = r"(?u)\b[a-zàâçéèêëîïôûùüÿœ]{3,}\b"
AR_PATTERN = r"[\u0621-\u063a\u0641-\u064a]{3,}"
def log_odds_bigrams(
    docs: list[str],
    classes: list[str],
    pattern: str,
    stop: list[str],
    top_n: int = 12,
    alpha: float = 0.05,
) -> dict[str, list[dict]]:
    """Monroe et al. (2008) informative Dirichlet-smoothed log-odds z-scores for bigrams per newspaper."""
    vec = CountVectorizer(
        ngram_range=(2, 2),
        token_pattern=pattern,
        stop_words=stop,
        min_df=5,
        max_df=0.6,
    )
    X = vec.fit_transform(docs)
    vocab = np.array(vec.get_feature_names_out())
    total_counts = np.asarray(X.sum(axis=0)).ravel().astype(np.float64)
    prior = alpha * (total_counts / max(total_counts.sum(), 1.0)) * len(vocab)
    prior = np.maximum(prior, 1e-6)
    prior_sum = prior.sum()

    results = {}
    unique_classes = sorted(set(classes))
    class_arr = np.array(classes)
    for cls in unique_classes:
        mask = class_arr == cls
        c_in = np.asarray(X[mask].sum(axis=0)).ravel().astype(np.float64)
        c_out = total_counts - c_in
        n_in, n_out = c_in.sum(), c_out.sum()

        num_in = c_in + prior
        den_in = (n_in + prior_sum) - num_in
        num_out = c_out + prior
        den_out = (n_out + prior_sum) - num_out

        delta = np.log(num_in / np.maximum(den_in, 1e-9)) - np.log(num_out / np.maximum(den_out, 1e-9))
        var = (1.0 / num_in) + (1.0 / num_out)
        z = delta / np.sqrt(var)

        # Require at least 5 occurrences in the target newspaper
        z = np.where(c_in >= 5, z, -np.inf)
        top_idx = np.argsort(-z)[:top_n]
        results[cls] = [
            {"bigram": str(vocab[i]), "z": round(float(z[i]), 2), "count": int(c_in[i]), "other_count": int(c_out[i])}
            for i in top_idx if np.isfinite(z[i])
        ]
    return results


def topic_diversity(word_lists: list[list[str]], top_k: int = 10) -> float:
    """Share of unique terms across the top-k keywords of all topics."""
    terms = [w for wl in word_lists for w in wl[:top_k]]
    return len(set(terms)) / len(terms) if terms else 0.0


def centroid_separation(E_norm: np.ndarray, labels: np.ndarray) -> float:
    """Mean pairwise cosine distance (1 - cos) between topic embedding centroids (excluding -1)."""
    uniq = sorted(t for t in set(labels) if t != -1)
    if len(uniq) < 2:
        return 0.0
    cents = np.vstack([E_norm[labels == t].mean(axis=0) for t in uniq])
    cents = normalize(cents)
    sim = cents @ cents.T
    tri = sim[np.triu_indices(len(uniq), k=1)]
    return float(1.0 - tri.mean())


def within_topic_cohesion(E_norm: np.ndarray, labels: np.ndarray) -> float:
    """Mean cosine similarity of each assigned document to its topic's centroid."""
    uniq = sorted(t for t in set(labels) if t != -1)
    sims = []
    for t in uniq:
        sub = E_norm[labels == t]
        c = sub.mean(axis=0)
        c = c / max(np.linalg.norm(c), 1e-12)
        sims.extend((sub @ c).tolist())
    return float(np.mean(sims)) if sims else 0.0


def fit(rows, label, vichy=False, small=False):
    lang = rows[0]["language"]
    pattern, stop = {"fr": (FR_PATTERN, FR_STOP), "ar": (AR_PATTERN, AR_STOP),
                     "en": (r"(?u)\b[a-z]{3,}\b", sorted(ENGLISH_STOP_WORDS))}[lang]
    minimum, samples = (55, 12) if lang == "fr" else (35, 8)
    if vichy:
        minimum, samples = (20, 6) if lang == "fr" else (30, 8)
    if small:
        minimum, samples = max(2, min(minimum, len(rows) // 12)), 2
    if len(rows) < max(8, 2 * minimum):
        raise ValueError("Too few texts for these cluster settings. Select more or use small selection mode.")

    from bertopic import BERTopic
    from bertopic.representation import MaximalMarginalRelevance
    from bertopic.vectorizers import ClassTfidfTransformer
    from hdbscan import HDBSCAN
    from umap import UMAP

    docs = [(norm_ar if lang == "ar" else norm_fr)(r["text"]) for r in rows]
    vectors = np.stack([r.pop("embedding") for r in rows])
    vectorizer = CountVectorizer(ngram_range=(1, 2), token_pattern=pattern, stop_words=stop,
                                 min_df=1 if small else (4 if vichy else 5), max_df=1.0 if small else 0.80)
    ctfidf = ClassTfidfTransformer(bm25_weighting=True, reduce_frequent_words=True)
    mmr = MaximalMarginalRelevance(diversity=0.4)
    model = BERTopic(
        language="multilingual",
        umap_model=UMAP(n_neighbors=min(15, len(rows) - 1), n_components=5, min_dist=0.0,
                        metric="cosine", random_state=42),
        hdbscan_model=HDBSCAN(min_cluster_size=minimum, min_samples=samples, metric="euclidean",
                              cluster_selection_method="eom", prediction_data=True),
        vectorizer_model=vectorizer, ctfidf_model=ctfidf, representation_model=mmr,
        top_n_words=10, calculate_probabilities=False,
    )
    with warnings.catch_warnings(record=True) as caught:
        warnings.filterwarnings("always", message="MaximalMarginalRelevance.*")
        try:
            raw, _ = model.fit_transform(docs, vectors)
            outliers = raw.count(-1)
            if outliers == len(raw):
                raise ValueError("No clusters found. Try a larger or more varied selection.")
            topics = model.reduce_outliers(docs, raw, strategy="embeddings", embeddings=vectors,
                                           threshold=0.0) if outliers else raw
            model.update_topics(docs, topics=topics, vectorizer_model=vectorizer,
                                ctfidf_model=ctfidf, representation_model=mmr)
        except ValueError as exc:
            if "max_df" in str(exc) or "no terms remain" in str(exc):
                raise ValueError("Too few clusters for the paper’s vocabulary thresholds. Use small selection mode.") from exc
            raise
    notes = []
    if any("MaximalMarginalRelevance" in str(w.message) for w in caught):
        notes.append("BERTopic skipped MMR because the paper pipeline provides document vectors only.")
    labels = np.asarray(topics)
    normalized = normalize(vectors)
    classes = [("1940–42" if r["issue_year"] <= 1942 else "1943–44") if vichy else r.get("newspaper", "") for r in rows]
    totals = Counter(classes)
    distinctive = {}
    if len(totals) > 1:
        try:
            distinctive = log_odds_bigrams(docs, classes, pattern, stop)
        except ValueError:
            notes.append("Too few repeated phrases for log-odds comparisons.")
    clusters = []
    for topic, n in Counter(topics).most_common():
        if topic == -1:
            continue
        members = np.flatnonzero(labels == topic)
        terms = [word for word, _ in model.get_topic(topic) if word][:10]
        centroid = normalized[members].mean(axis=0)
        best = members[np.argsort(-(normalized[members] @ centroid))[:3]]
        counts = Counter(classes[i] for i in members if classes[i])
        years = Counter(rows[i]["issue_year"] for i in members if rows[i].get("issue_year"))
        clusters.append(dict(topic=int(topic), n=n, keywords=terms, paper_counts=dict(counts),
                             within_paper_pct={p: round(100 * counts[p] / totals[p], 1) for p in totals if p},
                             peak_years=[y for y, _ in years.most_common(3)],
                             examples=[dict(id=rows[i]["id"], excerpt=rows[i]["text"][:280]) for i in best]))
    metrics = dict(n_articles=len(rows), n_topics=len(clusters), raw_outliers=outliers,
                   post_outliers=topics.count(-1), topic_diversity=round(topic_diversity([c["keywords"] for c in clusters]), 3),
                   centroid_separation=round(centroid_separation(normalized, labels), 3),
                   within_cohesion=round(within_topic_cohesion(normalized, labels), 3))
    return dict(label=label, topics=clusters, metrics=metrics, bigrams=distinctive, notes=notes)
