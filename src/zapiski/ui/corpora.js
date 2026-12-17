"use strict";

// The archive keeps its own selection and filters while the literature reader stays open.
function corpusReader() {
  let source, url, isPress;
  const form = $("#press-form");
  const field = name => form.elements.namedItem(name);
  let papers, items = [], offset = 0, total = 0, current = -1, request = 0;
  let returnToResults;
  let filters = new URLSearchParams(new FormData(form));
  const citation = a => {
    if (!isPress) return source.name + (source.id ? " · " + a.id : "");
    const pages = a.pages?.length ? "p. " + a.pages.join(", ") : "";
    return [papers[a.newspaper] || a.newspaper, a.issue_date || a.date_label || a.issue_year || "Undated", pages].filter(Boolean).join(" · ");
  };
  const buttons = busy => {
    $("#older").disabled = busy || offset === 0;
    $("#newer").disabled = busy || offset + items.length >= total;
    $("#prev-article").disabled = busy || current < 0 || offset + current === 0;
    $("#next-article").disabled = busy || current < 0 || offset + current + 1 >= total;
  };
  async function load(start, last = false, selected = 0) {
    $("#view-press .find-bar button:last-child").click();
    const seq = ++request;
    offset = start;
    current = -1;
    items = [];
    buttons(true);
    $("#analyze-corpus").disabled = true;
    $("#press-copy").disabled = true;
    $("#press-count").textContent = "Searching…";
    $("#press-list").replaceChildren();
    $("#article").textContent = "Loading documents…";
    try {
      const result = await api(`${url}?${filters}&offset=${start}`);
      if (seq !== request) return;
      items = result.items;
      total = result.total;
      if (!items.length) {
        $("#press-count").textContent = "No results";
        $("#article").textContent = "Try another search or check the source filters.";
        buttons(false);
        return;
      }
      $("#press-count").textContent = `${fmt(start + 1)}–${fmt(start + items.length)} of ${fmt(total)} ${isPress ? "articles" : "documents"}${returnToResults ? " in issue" : ""}`;
      $("#analyze-corpus").disabled = !!returnToResults || filters.has("include_rejected");
      $("#analyze-corpus").title = $("#analyze-corpus").disabled ? "Return to retained corpus results to analyze them" : "Use these filters in NLP";
      const list = $("#press-list");
      list.innerHTML = items.map(a => `<button class="doc"><span class="s">${esc(citation(a))}</span>
        <span class="t" dir="auto">${esc(a.title || a.excerpt || "Untitled")}</span></button>`).join("");
      list.scrollTop = 0;
      $$("#press-list button").forEach((b, i) => b.onclick = () => read(i));
      await read(last ? items.length - 1 : Math.min(selected, items.length - 1));
    } catch (e) {
      if (seq !== request) return;
      $("#press-count").textContent = "Archive unavailable";
      $("#article").textContent = e.message;
    }
  }

  async function read(i) {
    $("#view-press .find-bar button:last-child").click();
    const seq = ++request;
    current = i;
    buttons(false);
    $("#press-copy").disabled = true;
    $$("#press-list button").forEach((b, j) => b.classList.toggle("on", j === i));
    if (!$("#view-press").classList.contains("focused")) $("#press-list .on").scrollIntoView({ block: "nearest" });
    const host = $("#article");
    host.textContent = "Opening…";
    try {
      const a = await api(url + "?id=" + encodeURIComponent(items[i].id));
      if (seq !== request) return;
      const text = a.text || "";
      const lines = text.split(/\r?\n/);
      if (a.title) {
        const normalized = s => s.replace(/\s+/g, " ").trim();
        const title = normalized(a.title);
        for (let n = 1; n <= Math.min(6, lines.length); n++) {
          if (normalized(lines.slice(0, n).join(" ")) === title) {
            lines.splice(0, n);
            break;
          }
        }
      }
      host.innerHTML = `<header class="source">${esc(citation(a))}
        <button id="issue" class="linkish">${returnToResults ? "Back to results" : "Browse issue"}</button>
        ${isPress && a.status !== "retained" ? "<strong> · Flagged for mixed text</strong>" : ""}</header>
        <div class="transcript" dir="${a.language === "ar" ? "rtl" : "auto"}" lang="${esc(a.language)}">
          ${a.title ? "<h1>" + esc(a.title) + "</h1>" : ""}
          ${lines.join("\n").trim().split(/\n\s*\n/).map(p => '<p dir="auto">' + esc(p) + "</p>").join("")}
        </div>
        <details><summary>${isPress ? "Original OCR" : "Original text"} and source ID</summary><code>${esc(a.id)}</code><pre dir="auto">${esc(text)}</pre></details>`;
      $("#issue").hidden = !a.issue_id && !returnToResults;
      $("#issue").onclick = () => {
        if (returnToResults) {
          const saved = returnToResults;
          returnToResults = null;
          filters = saved.filters;
          load(saved.offset, false, saved.current);
        } else {
          returnToResults = { filters, offset, current };
          filters = new URLSearchParams({ newspaper: a.newspaper, issue_id: a.issue_id });
          if (field("include_rejected").checked) filters.set("include_rejected", "on");
          load(0);
        }
      };
      $("#press-wrap").scrollTop = 0;
      $("#press-copy").disabled = false;
      $("#press-copy").textContent = "Copy reference";
      $("#press-copy").onclick = async () => {
        await navigator.clipboard.writeText([a.title, citation(a), "corpus:" + source.key + ":" + a.id].filter(Boolean).join(" — "));
        if (request === seq) $("#press-copy").textContent = "Copied";
      };
    } catch (e) { if (seq === request) host.textContent = e.message; }
  }

  function search() {
    returnToResults = null;
    filters = new URLSearchParams(new FormData(form));
    load(0);
  }
  form.onsubmit = e => { e.preventDefault(); search(); };
  field("language").onchange = field("newspaper").onchange = search;
  $("#analyze-corpus").onclick = () => {
    show("nlp");
    analysis.selectCorpus(source.key, filters);
  };
  $("#older").onclick = () => load(offset - 40);
  $("#newer").onclick = () => load(offset + 40);
  $("#prev-article").onclick = () => current ? read(current - 1) : load(offset - 40, true);
  $("#next-article").onclick = () => current + 1 < items.length ? read(current + 1) : load(offset + 40);
  return (next, query = "", index = 0) => {
    source = next;
    url = "/api/corpora/" + source.key;
    isPress = source.kind === "press";
    papers = source.papers;
    returnToResults = null;
    form.reset();
    $$("[data-paper]", form).forEach(el => el.hidden = !isPress);
    field("newspaper").replaceChildren(new Option("All publications", ""),
      ...Object.entries(papers || {}).map(([id, label]) => new Option(label + (source.counts?.[id] ? " · " + fmt(source.counts[id]) : ""), id)));
    field("q").value = query;
    filters = new URLSearchParams(new FormData(form));
    return load(0, false, index);
  };
}

let openCorpus;
function selectCorpus(source, query = "", index = 0) {
  const same = state.corpus?.key === source.key;
  state.corpus = source;
  if ($("#scope").value !== source.key) {
    $("#scope").value = source.key;
    updateScope();
  }
  show("reader");
  openCorpus ??= corpusReader();
  if (!same || query) openCorpus(source, query, index);
}

async function loadSources() {
  const scope = $("#scope");
  const previous = scope.value;
  try {
    state.sources = await api("/api/corpora");
  } catch (e) {
    $("#corpus-list").textContent = e.message;
    return;
  }
  const list = $("#corpus-list");
  list.replaceChildren();
  $("#connected").replaceChildren();
  scope.replaceChildren(new Option("All sources", "all"), new Option("Literature", "literature"));
  for (const source of state.sources) {
    const button = document.createElement("button");
    button.className = "col-item";
    button.dataset.key = source.key;
    button.title = source.name + " · " + source.table;
    button.innerHTML = `<span>${esc(source.name)}</span><span class="muted">${source.count == null ? "" : fmt(source.count)}</span>`;
    button.onclick = () => selectCorpus(source);
    list.append(button);
    scope.add(new Option(source.name, source.key));
    const row = document.createElement("div");
    row.innerHTML = `<strong>${esc(source.name)}</strong> · ${esc(source.table)}
      <div class="small muted">${esc(source.path || "Local Corpus Presse archive")}</div>`;
    if (source.kind !== "press") {
      const remove = document.createElement("button");
      remove.className = "linkish";
      remove.textContent = "Disconnect";
      remove.onclick = async () => {
        if (!confirm("Disconnect " + source.name + "? The original files will stay in place.")) return;
        try {
          await api("/api/corpora", { method: "POST", body: { remove: source.key } });
          if (state.corpus?.key === source.key) state.corpus = null;
          await loadSources();
          updateScope();
          show("collections");
        } catch (e) { alert(e.message); }
      };
      row.append(remove);
    }
    $("#connected").append(row);
  }
  if (state.sources.some(s => s.key === previous) || previous === "literature") scope.value = previous;
}

function connectionDialog() {
  const dialog = $("#connection");
  const form = $("#connect-form");
  const field = name => form.elements.namedItem(name);
  const error = $(".msg", form);
  let schema;
  function reset() {
    error.textContent = "";
    $("#mapping").hidden = true;
    field("text").disabled = true;
    $("#save-connect").textContent = "Show tables";
  }
  $("#connect").onclick = $("#connect-more").onclick = () => {
    form.reset();
    reset();
    dialog.showModal();
  };
  $("#cancel-connect").onclick = () => dialog.close();
  field("path").oninput = reset;
  $("#choose-db").hidden = !desktop?.pickFolder;
  $("#choose-db").onclick = async () => {
    const path = await desktop.pickFolder();
    if (path) {
      field("path").value = path;
      reset();
      form.requestSubmit();
    }
  };
  field("table").onchange = () => {
    const table = field("table").value;
    const columns = Object.entries(schema.tables[table]);
    const strings = columns.filter(([, type]) => type === "VARCHAR").map(([name]) => name);
    const names = columns.filter(([, type]) => !/\[|STRUCT|MAP/.test(type)).map(([name]) => name);
    const name = schema.name.replaceAll("_", " ").replace(/^./, c => c.toUpperCase());
    field("name").value = Object.keys(schema.tables).length === 1 ? name : name + " · " + table;
    function options(fieldName, choices, candidates, empty) {
      const select = field(fieldName);
      select.replaceChildren(...choices.map(name => new Option(name, name)));
      if (empty) select.prepend(new Option(empty, ""));
      select.value = candidates.find(name => choices.includes(name)) || (empty ? "" : choices[0]);
    }
    options("text", strings, ["text", "body", "content", "markdown", "passage"]);
    options("title", names, ["title", "headline", "name"], "Use excerpt");
    options("id", names, ["id", "docid", "doc_id"], "Automatic");
  };
  form.onsubmit = async e => {
    e.preventDefault();
    const inspect = $("#mapping").hidden;
    const body = Object.fromEntries(new FormData(form));
    error.textContent = "";
    $("#save-connect").disabled = true;
    try {
      const result = await api("/api/corpora", { method: "POST", body: { ...body, inspect } });
      if (inspect) {
        if (!dialog.open || field("path").value !== body.path) return;
        schema = result;
        const usable = Object.keys(schema.tables).filter(t => Object.values(schema.tables[t]).includes("VARCHAR"));
        if (!usable.length) throw new Error("No tables with text columns in this folder.");
        field("table").replaceChildren(...usable.map(name => new Option(name, name)));
        field("table").onchange();
        field("text").disabled = false;
        $("#mapping").hidden = false;
        $("#save-connect").textContent = "Connect";
      } else {
        await loadSources();
        const source = state.sources.find(s => s.key === result.key);
        if (!source) throw new Error("Could not reload the source list.");
        dialog.close();
        state.corpus = null;
        selectCorpus(source);
      }
    } catch (e) { error.textContent = e.message; }
    finally { $("#save-connect").disabled = false; }
  };
}

function updateScope() {
  const literature = $("#scope").value === "literature";
  $(".seg").hidden = $(".options").hidden = !literature;
  $("#scope-note").hidden = literature;
  $("#scope-note").textContent = $("#scope").value === "all" ?
    "Keyword search across literature and connected corpora." : "Search titles and document text by keyword.";
  $("#s-query").placeholder = literature ? "Enter words or a question" : "Enter words or a phrase";
  ++state.searchId;
  $("#s-results").replaceChildren();
  $("#s-meta").textContent = "";
}

// Group hits by source so the library ranking stays separate from archive order.
async function searchSources(query, scope, ticket) {
  const host = $("#s-results");
  host.replaceChildren();
  if (!query) {
    $("#s-meta").textContent = "Enter a keyword to search.";
    $("#s-query").focus();
    return;
  }
  const sources = state.sources.filter(s => scope === "all" || scope === s.key);
  if (scope === "all") sources.unshift({ key: "literature", name: "Literature" });
  $("#s-meta").textContent = "Searching…";
  await Promise.all(sources.map(async source => {
    const group = document.createElement("section");
    group.className = "matches";
    group.innerHTML = `<h2>${esc(source.name)}</h2><div class="muted">Searching…</div>`;
    host.append(group);
    const content = group.lastElementChild;
    try {
      const lit = source.key === "literature";
      const result = lit ? await api("/api/search", { method: "POST", body: {
        mode: "keyword", query, limit: 10, per_doc: 1, collections: null, kinds: ["body", "footnote", "frontmatter"]
      } }) : await api("/api/corpora/" + source.key + "?q=" + encodeURIComponent(query));
      if (ticket !== state.searchId) return;
      const items = lit ? result.results : result.items;
      content.textContent = items.length ? "" : "No matches";
      const preview = scope === "all" ? items.slice(0, 3) : items;
      if (!lit) $("h2", group).textContent += " · " + fmt(result.total);
      preview.forEach((hit, index) => {
        const button = document.createElement("button");
        button.className = "doc";
        const label = lit ? hit.label : hit.title || hit.excerpt || hit.id;
        const detail = lit ? hit.snippet.replace(/^\d+:\s*/gm, "").replace(/[=*#]{2,}/g, "").trim()
          : [source.papers?.[hit.newspaper], hit.issue_date || hit.issue_year, hit.title ? hit.excerpt : ""].filter(Boolean).join(" · ");
        button.innerHTML = `<span class="t" dir="auto">${esc(label)}</span><span class="s" dir="auto">${esc(detail)}</span>`;
        button.onclick = () => lit ? openDoc(hit.docid, hit.line_start, hit.line_end) : selectCorpus(source, query, index);
        content.append(button);
      });
      if (lit && items.length) {
        const more = document.createElement("button");
        more.className = "linkish";
        more.textContent = "Search within literature";
        more.onclick = () => {
          $("#scope").value = "literature";
          updateScope();
          $("#s-col").value = "";
          $('[data-mode="keyword"]').click();
          $("#s-form").requestSubmit();
        };
        content.append(more);
      }
      if (!lit && result.total > preview.length) {
        const more = document.createElement("button");
        more.className = "linkish";
        more.textContent = "Browse all " + fmt(result.total) + " results";
        more.onclick = () => selectCorpus(source, query);
        content.append(more);
      }
    } catch (e) { content.textContent = e.message; }
  }));
  if (ticket === state.searchId) $("#s-meta").textContent = "";
}
