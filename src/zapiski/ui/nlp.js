"use strict";

const analysis = (() => {
  const presets = {
    table1: ["Table 1 · Algerian question", 11581, "7,472 French and 4,109 Arabic articles from six publications. Excludes the separate Al-Saada wartime supplement."],
    vichy: ["Vichy period · 1940–44", 3416, "2,486 Al-Saada articles and 930 from L’Écho d’Alger, modeled separately."],
  };
  const names = { fr: "French", ar: "Arabic", al_saada: "Al-Saada", echo_alger: "L’Écho d’Alger" };
  let key, lit, preset, offset, total, filters, page, controller, manualSize, version = 0;
  const chosen = new Set();
  const source = () => $("#n-source").value;
  const form = () => $("#n-filters");
  const status = text => { $("#n-status").textContent = text; };
  function intro() {
    $("#n-results").innerHTML = `<div class="n-intro"><h1>Explore topics with BERTopic</h1>
      <p>Choose the paper’s sample, a collection of documents or a connected corpus. Only the selection you confirm will be analyzed.</p>
      <h3>Revisit the paper</h3>
      <p>Open the saved results or fit a new model on the selected sample. Each language has its own topics.</p>
      <h3>Explore your sources</h3>
      <p>Preview the text, then run the model. UMAP and HDBSCAN discover clusters. BM25-weighted class TF-IDF identifies words and phrases that distinguish them.</p>
      <p class="muted">Topics describe shared subject matter. They do not measure political stance.</p></div>`;
  }
  function sources() {
    const select = $("#n-source");
    const before = select.value;
    select.replaceChildren(new Option("Choose a source…", ""));
    function group(title, options) {
      if (!options.length) return;
      const g = document.createElement("optgroup");
      g.label = title;
      for (const [id, label] of options) g.append(new Option(label, id));
      select.append(g);
    }
    if (state.sources.some(s => s.key === "press"))
      group("Paper samples", Object.entries(presets).map(([id, v]) => [id, v[0]]));
    group("Literature", state.collections.map(c => ["lit:" + c.name, c.name.replaceAll("_", " ")]));
    group("Corpora", state.sources.map(s => [s.key, s.name]));
    select.value = before;
    if (before && !select.value) change();
  }
  function clearRun() {
    controller?.abort();
    controller = null;
    $("#n-cancel").hidden = true;
    status("");
    intro();
  }
  function count() {
    return $("#n-all").checked ? total : chosen.size;
  }
  function update() {
    const n = count();
    if (!manualSize && key === "press") $("#n-small").checked = n > 0 && n < 1000;
    $("#n-run").textContent = "Run BERTopic" + (n ? " · " + fmt(n) + " selected" : "");
    $("#n-run").disabled = $("#n-preview").disabled = $("#n-saved").disabled = !n || !!controller;
    $("#n-all-label").textContent = "Select all " + fmt(total) + " matches";
    $$("#n-list input").forEach(input => {
      input.checked = $("#n-all").checked || chosen.has(input.value);
      input.disabled = $("#n-all").checked;
    });
  }
  function reset() {
    ++version;
    clearRun();
    chosen.clear();
    $("#n-all").checked = false;
    $("#n-all").disabled = true;
    total = 0;
    $("#n-list").replaceChildren();
    $("#n-pages").hidden = true;
    update();
  }
  function change(initial = {}) {
    reset();
    key = source();
    manualSize = false;
    lit = key.startsWith("lit:");
    preset = presets[key];
    $("#n-options").hidden = !key;
    if (!key) return;
    filters = {};
    form().reset();
    $("#n-selection").hidden = !!preset;
    $("#n-saved").hidden = !preset;
    $("#n-small-label").hidden = !!preset;
    $("#n-small").checked = !preset && key !== "press";
    $("#n-press").hidden = key !== "press";
    $("#n-lang").hidden = !!preset || key === "press";
    form().elements.q.placeholder = lit ? "Filter titles" : "Keyword";
    $("#n-info").textContent = preset ? preset[2] : key === "press" ?
      "Retained articles only. Uses stored Qwen3 Embedding 8B vectors." :
      "Select one language at a time. Cleaned text is split into 180-word passages and embedded with Zapiski’s local model.";
    if (preset) {
      total = preset[1];
      $("#n-all").checked = true;
      update();
    } else {
      const papers = state.sources.find(s => s.key === key)?.papers || {};
      form().elements.newspaper.replaceChildren(new Option("All publications", ""),
        ...Object.entries(papers).map(([k, v]) => new Option(v, k)));
      for (const k of ["q", "newspaper", "language", "from", "to"]) {
        if (initial[k] && (key === "press" || k === "q")) {
          filters[k] = initial[k];
          form().elements.namedItem(k).value = initial[k];
        }
      }
      load(0);
    }
  }
  async function load(start) {
    const ticket = ++version;
    status("Loading selection…");
    $("#n-pages").hidden = true;
    try {
      const result = lit ? await api("/api/collections/" + encodeURIComponent(key.slice(4)) + "/documents")
        : await api("/api/corpora/" + key + "?" + new URLSearchParams({ ...filters, offset: start }));
      if (ticket !== version) return;
      page = lit ? result.filter(d => d.label.toLowerCase().includes((filters.q || "").toLowerCase())) : result.items;
      offset = start;
      total = lit ? page.length : result.total;
      $("#n-all").disabled = !total;
      $("#n-pages").hidden = lit || total <= 40;
      $("#n-prev").disabled = !start;
      $("#n-next").disabled = start + page.length >= total;
      const list = $("#n-list");
      list.innerHTML = page.map(d => `<label><input type="checkbox" value="${esc(lit ? d.docid : d.id)}">
        <span dir="auto">${esc(d.label || d.title || d.excerpt || d.id)}</span></label>`).join("");
      list.scrollTop = 0;
      status(total ? "" : "No matching documents.");
      update();
    } catch (e) { if (ticket === version) status(e.message); }
  }
  async function run(action) {
    if (!count() || controller) return;
    const all = $("#n-all").checked && !lit;
    const body = {
      source: lit ? "literature" : key, collection: lit ? key.slice(4) : undefined,
      all, ids: all ? [] : lit && $("#n-all").checked ? page.map(d => d.docid) : [...chosen],
      filters: lit ? {} : filters, language: $("#n-lang select").value, small: $("#n-small").checked,
      preview: action === "preview", saved: action === "saved",
    };
    const task = controller = new AbortController();
    update();
    $("#n-cancel").hidden = false;
    $("#n-results").replaceChildren();
    status(action === "run" ? "Fitting BERTopic locally. Large selections can take several minutes…" : "Loading…");
    try {
      const r = await api("/api/nlp", { method: "POST", body, signal: task.signal });
      if (task !== controller) return;
      status("");
      if (body.preview) {
        $("#n-results").innerHTML = `<h2 dir="auto">${esc(r.title)}</h2>
          <p class="muted">First 1,200 characters before language normalization</p>
          <h3>Text for analysis</h3><pre dir="auto">${esc(r.clean || "No readable prose")}</pre>
          <h3>Source</h3><pre dir="auto">${esc(r.raw)}</pre>`;
      } else render(r, body);
    } catch (e) { if (task === controller) status(e.message); }
    finally {
      if (task === controller) { controller = null; $("#n-cancel").hidden = true; update(); }
    }
  }
  function render(result, body) {
    const host = $("#n-results");
    if (result.groups.every(g => g.error)) {
      status(result.groups.map(g => g.label + " · " + g.error).join(" "));
      return;
    }
    const papers = state.sources.find(s => s.key === "press")?.papers || {};
    const label = s => esc(papers[s] || names[s] || s);
    const sourceName = $("#n-source").selectedOptions[0].text;
    const mode = result.saved ? "Saved paper results" : body.small ? "New fit · small selection settings" : "New fit";
    host.innerHTML = `<div class="n-title"><div><span>${mode}</span><h1>${esc(sourceName)}</h1></div>
      <button class="btn small" id="n-export">Export JSON</button></div>
      <p class="muted">${esc(result.embedding)} · UMAP · HDBSCAN · BM25-weighted c-TF-IDF</p>
      <div id="n-groups"></div><div id="n-panel"></div>`;
    $("#n-export").onclick = () => {
      const url = URL.createObjectURL(new Blob([JSON.stringify({ selection: body, ...result }, null, 2)], { type: "application/json" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = "zapiski-bertopic.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    };
    function panel(group, index) {
      $$("#n-groups button").forEach((b, i) => b.setAttribute("aria-pressed", String(index === i)));
      const target = $("#n-panel");
      if (group.error) { target.textContent = group.error; return; }
      const m = group.metrics;
      const units = body.source === "press" || presets[body.source] ? "Articles" : "Passages";
      const metrics = [[units, fmt(m.n_articles)], ["Topics", m.n_topics], ["Initial outliers", fmt(m.raw_outliers)],
        ["Cohesion", m.within_cohesion], ["Separation", m.centroid_separation], ["Diversity", m.topic_diversity]];
      target.innerHTML = `<div class="n-metrics">${metrics.map(([k,v]) => `<div><span>${k}</span><strong>${v}</strong></div>`).join("")}</div>
        ${(group.notes || []).map(n => `<p class="muted small">${esc(n)}</p>`).join("")}
        <h2>Topics by size</h2><p class="muted">Expand a topic to inspect its distribution and available examples.</p>
        ${group.topics.map(t => {
          const counts = t.paper_counts || t.phase_counts || {};
          const shares = t.within_paper_pct || t.within_phase_pct || {};
          return `<details class="n-topic"><summary><span class="mono">#${t.topic}</span>
            <strong dir="auto">${esc(t.keywords.filter(Boolean).slice(0,5).join(" · "))}</strong>
            <span class="n-bar"><i style="width:${100*t.n/group.topics[0].n}%"></i></span>
            <span>${fmt(t.n)} · ${(100*t.n/m.n_articles).toFixed(1)}%</span></summary>
            <p dir="auto">${esc(t.keywords.filter(Boolean).join(" · "))}</p>
            ${Object.keys(counts).map(k => `<div class="n-count">${label(k)} <b>${fmt(counts[k])}</b>
              ${shares[k] != null ? " · " + shares[k] + "% of group" : ""}</div>`).join("")}
            ${t.peak_years?.length ? "<p>Peak years · " + esc(t.peak_years.join(", ")) + "</p>" : ""}
            ${(t.examples || []).map(e => `<blockquote dir="auto">${esc(e.excerpt)}<br><small class="mono">${esc(e.id)}</small></blockquote>`).join("")}
          </details>`;
        }).join("")}
        ${Object.entries(group.bigrams || {}).map(([name, pairs]) => `<details class="n-phrases">
          <summary>Distinctive phrases · ${label(name)}</summary>
          <table><thead><tr><th>Phrase</th><th>Count</th><th>Other groups</th><th>Log-odds z</th></tr></thead>
          <tbody>${pairs.map(p => `<tr><td dir="auto">${esc(p.bigram)}</td><td>${p.count}</td><td>${p.other_count}</td><td>${p.z}</td></tr>`).join("")}</tbody></table></details>`).join("")}`;
    }
    result.groups.forEach((g, i) => {
      const b = document.createElement("button");
      b.textContent = names[g.label] || g.label;
      b.className = "btn";
      b.onclick = () => panel(g, i);
      $("#n-groups").append(b);
    });
    $("#n-groups").children[result.groups.findIndex(g => !g.error)].click();
    $(".analysis-main").scrollTop = 0;
  }

  function init() {
    intro();
    $("#n-source").onchange = () => change();
    form().oninput = () => {
      reset();
      status("Apply the filters to choose from the new matches.");
    };
    form().onsubmit = e => {
      e.preventDefault();
      reset();
      filters = Object.fromEntries([...new FormData(form())].filter(([, v]) => v.trim()));
      load(0);
    };
    $("#n-prev").onclick = () => load(offset - 40);
    $("#n-next").onclick = () => load(offset + 40);
    $("#n-list").onchange = e => {
      clearRun();
      if (e.target.checked) chosen.add(e.target.value);
      else chosen.delete(e.target.value);
      update();
    };
    $("#n-all").onchange = () => { clearRun(); chosen.clear(); update(); };
    $("#n-small").onchange = () => { manualSize = true; clearRun(); update(); };
    $("#n-lang select").onchange = () => { clearRun(); update(); };
    for (const action of ["preview", "saved", "run"]) $("#n-" + action).onclick = () => run(action);
    $("#n-cancel").onclick = () => { clearRun(); update(); status("Cancelled."); };
  }
  function selectCorpus(key, params) {
    $("#n-source").value = key;
    change(Object.fromEntries(params));
  }
  return { init, sources, selectCorpus };
})();
