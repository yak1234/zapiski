"use strict";
// Zapiski app: Reader, Search, Collections over the local Zapiski API (/api/*).

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmt = (n) => Number(n ?? 0).toLocaleString("en-US");
const desktop = window.zapiskiDesktop || null;

async function api(path, opts = {}) {
  const init = { headers: { "Content-Type": "application/json" }, ...opts };
  if (init.body && typeof init.body !== "string") init.body = JSON.stringify(init.body);
  const r = await fetch(path, init);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `${r.status} ${r.statusText}`);
  return data;
}

const state = { searchId: 0, sources: [], status: null, collections: [], activeCol: null, docs: [], doc: null, mode: "hybrid", jobId: null };

/* ---------- views ---------- */
function show(view) {
  const reading = view === "reader" || view === "press";
  if (reading) view = state.corpus ? "press" : "reader";
  $$(".views [data-view]").forEach(b => b.classList.toggle("on", b.dataset.view === (reading ? "reader" : view)));
  $$(".view").forEach(v => v.classList.toggle("on", v.id === "view-" + view));
  $(".archive").hidden = !state.corpus;
  $("#literature-list").hidden = !!state.corpus;
  $$("#col-list button").forEach(b => b.classList.toggle("on", !state.corpus && state.activeCol === b.dataset.col));
  $$("#corpus-list button").forEach(b => b.classList.toggle("on", state.corpus?.key === b.dataset.key));
  if (view === "nlp") analysis.sources();
  if (view === "search") $("#s-query").focus();
  if (view === "collections") renderCollections();
}
$$(".views [data-view]").forEach(b => b.onclick = () => show(b.dataset.view));
$("#find-doc").onclick = () => { $("#scope").value = "all"; updateScope(); show("search"); };
if (desktop?.openEditor) {
  async function recentProjects() {
    const host = $("#recent-projects");
    if (!host || !desktop.recentProjects) return;
    try {
      const folders = await desktop.recentProjects();
      const title = document.createElement("h3");
      title.textContent = "Recent projects";
      host.replaceChildren(title);
      host.hidden = !folders.length;
      for (const folder of folders) {
        const button = document.createElement("button");
        button.className = "btn";
        button.title = folder;
        button.textContent = folder.split(/[\\/]/).slice(-2).join(" / ");
        button.onclick = async () => {
          try { await desktop.openRecent(folder); }
          catch (err) { alert(err.message); }
        };
        host.append(button);
      }
    } catch { host.hidden = true; }
  }
  recentProjects();
  desktop.onTab?.(tab => { show(tab); recentProjects(); });
  $$("[data-desktop], [data-write]").forEach(el => el.hidden = false);
  $$("[data-write]").forEach(b => b.onclick = async () => {
    try { await desktop.openEditor(!b.closest("nav")); }
    catch (e) { alert("Could not open the editor. " + e.message); }
  });
}
$("#side-add").addEventListener("click", () => { show("collections"); $("#a-path").focus(); });

/* ---------- status ---------- */
async function refreshStatus() {
  try {
    state.status = await api("/api/status");
  } catch (e) {
    $("#health").innerHTML = `<span class="dot bad"></span>Can't reach zapiski`;
    return;
  }
  const st = state.status;
  if (st.job) {
    state.jobId = st.job.id;
    $("#health").innerHTML = `<span class="dot busy"></span>${esc(st.job.message || "Indexing")}`;
  } else if (!st.integrity_ok) {
    $("#health").innerHTML = `<span class="dot bad"></span>Index needs repair`;
  } else if (st.pending > 0) {
    $("#health").innerHTML = `<span class="dot busy"></span>${fmt(st.pending)} chunks not embedded`;
  } else {
    $("#health").innerHTML = `<span class="dot ok"></span>${fmt(st.documents)} literature documents · index OK`;
  }
  renderModels();
}

/* ---------- collections + documents (sidebar) ---------- */
async function loadCollections() {
  state.collections = await api("/api/collections");
  if (!state.activeCol || !state.collections.some((c) => c.name === state.activeCol)) {
    state.activeCol = state.collections[0]?.name ?? null;
  }
  $("#col-list").innerHTML = state.collections
    .map((c) => `<button class="col-item ${!state.corpus && c.name === state.activeCol ? "on" : ""}" data-col="${esc(c.name)}"><span>${esc(c.name.replaceAll("_", " ").replace(/\b\w/g, c => c.toUpperCase()))}</span><span class="muted">${fmt(c.docs)}</span></button>`)
    .join("") || `<div class="muted small" style="padding:6px 8px">No collections yet.</div>`;
  $$("#col-list .col-item").forEach((b) => b.addEventListener("click", () => {
    if (state.corpus) { $("#scope").value = "literature"; updateScope(); }
    state.corpus = null;
    state.activeCol = b.dataset.col;
    $("#doc-filter").value = "";
    show("reader");
    loadCollections();
  }));
  $("#s-col").innerHTML = `<option value="">All collections</option>` +
    state.collections.map((c) => `<option ${c.name === state.activeCol ? "selected" : ""}>${esc(c.name)}</option>`).join("");
  await loadDocs();
  if ($("#view-collections").classList.contains("on")) renderCollections();
}

async function loadDocs() {
  state.docs = state.activeCol ? await api(`/api/collections/${encodeURIComponent(state.activeCol)}/documents`) : [];
  renderDocs();
}

// "container · source" under the label: where the paper appeared, and where its details came from.
function renderDocs() {
  const q = $("#doc-filter").value.trim().toLowerCase();
  const docs = state.docs.filter((d) => !q || `${d.label} ${d.title} ${d.authors || ""} ${d.citekey || ""} ${d.rel_path}`.toLowerCase().includes(q));
  $("#doc-list").innerHTML = docs
    .map((d) => `<button class="doc ${state.doc?.docid === d.docid ? "on" : ""}" title="${esc(d.label)}" data-docid="${esc(d.docid)}">
      <span class="s">${esc(d.label.split(" — ")[0])}</span>
      <span class="t" dir="auto">${esc(d.label.split(" — ").slice(1).join(" — ") || d.title)}</span></button>`)
    .join("") || `<p class="muted">${q ? "No matching documents. Try a shorter filter." : "Add a folder to the library to read its documents."}</p>`;
  $$("#doc-list .doc").forEach((b) => b.addEventListener("click", () => openDoc(b.dataset.docid)));
}
$("#doc-filter").addEventListener("input", renderDocs);

/* ---------- reader ---------- */
// The whole document is rendered as Markdown (reader.js). Each block keeps its source lines (data-ls/data-le),
// the gutter shows the line a block starts on, and a line number jumps to the block that holds it.
// Long documents are rendered in chunks of blocks between frames so the window stays responsive.
const R = window.ZapiskiReader;
const md = R.createMarkdown(window.markdownit, window.markdownitFootnote);
const CHUNK = 500;
let renderSeq = 0;
const positions = new Map();
let fontSize = 19;
let defaults = {};
async function setupPreferences() {
  const { settingsDialog, applySharedAppearance } = await import('./settings.js');
  function apply(prefs) {
    applySharedAppearance(prefs);
    fontSize = prefs.readingSize || 19;
    // Keep manual search choices when another view only changes appearance.
    if (defaults.searchMode !== prefs.searchMode)
      $('.seg [data-mode="' + (prefs.searchMode || 'hybrid') + '"]').click();
    if (defaults.searchLimit !== prefs.searchLimit)
      $('#s-limit').value = prefs.searchLimit || 10;
    defaults = prefs;
    updateCli();
  }
  const open = settingsDialog({
    settings: desktop.settings,
    retrievalModels: () => api('/api/editor/models'),
    setRetrievalModels: body => api('/api/editor/models', {method:'POST',body}),
    retrievalJob: id => api('/api/jobs/' + encodeURIComponent(id)),
  }, apply, (title, e) => alert(title + '. ' + e.message), applySharedAppearance);
  desktop.onSettings(apply);
  apply(await desktop.settings.get());
  const button = $('#pi-settings');
  button.hidden = false;
  button.onclick = () => open();
  window.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && event.key === ',' && !document.querySelector('dialog[open]')) {
      event.preventDefault();
      open();
    }
  });
}
// Find in the displayed text without rewriting footnote links or the source-line map.
function attachFind(tools) {
  const view = tools.closest(".view");
  const key = view.id + "-match";
  const bar = document.createElement("form");
  bar.hidden = true;
  bar.className = "find-bar";
  bar.innerHTML = `<input type="search" class="field small" dir="auto" placeholder="Find in text" aria-label="Find in text">
    <span role="status"></span><button class="btn small" type="button">Previous</button>
    <button class="btn small">Next</button><button class="btn small" type="button">Close</button>`;
  tools.closest(".toolbar").after(bar);
  const input = $("input", bar);
  const [prev, , close] = $$("button", bar);
  const find = document.createElement("button");
  find.className = "btn small";
  find.textContent = "Find";
  tools.prepend(find);
  let ranges = [], index = -1, timer;
  function clear() {
    clearTimeout(timer);
    CSS.highlights.delete(key);
    ranges = [];
    index = -1;
    $("span", bar).textContent = "";
  }
  function step(by) {
    if (!ranges.length) return;
    index = (index + by + ranges.length) % ranges.length;
    const range = ranges[index];
    CSS.highlights.set(key, new Highlight(range));
    const wrap = $(".paper-wrap", view);
    wrap.scrollTop += range.getBoundingClientRect().top - wrap.getBoundingClientRect().top - wrap.clientHeight / 3;
    $("span", bar).textContent = `${index + 1} of ${ranges.length}`;
  }
  function run() {
    clear();
    const q = input.value.trim();
    if (!q) return;
    if (view.id === "view-reader" && state.render) renderUpTo(state.render.parsed.blocks.length - 1);
    const walker = document.createTreeWalker($(".paper", view), NodeFilter.SHOW_TEXT);
    const pattern = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.parentElement.closest("details:not([open]), .frontmatter:not(.target), .repeat-title") && !node.parentElement.getClientRects().length) continue;
      for (const match of node.data.matchAll(pattern)) {
        const range = new Range();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        ranges.push(range);
      }
    }
    if (ranges.length) step(1);
    else $("span", bar).textContent = "No matches";
  }
  input.oninput = () => { clear(); timer = setTimeout(run, 160); };
  bar.onsubmit = e => { e.preventDefault(); if (ranges.length) step(1); else run(); };
  prev.onclick = () => step(-1);
  close.onclick = () => { clear(); bar.hidden = true; input.value = ""; };
  input.onkeydown = e => { if (e.key === "Escape") { e.preventDefault(); close.click(); } };
  find.onclick = () => { bar.hidden = false; input.focus(); input.select(); };
  window.addEventListener("keydown", e => {
    if (view.classList.contains("on") && (e.metaKey || e.ctrlKey) && e.key === "f" && find.getClientRects().length) {
      e.preventDefault();
      find.click();
    }
  });
}

for (const tools of $$(".reading-tools")) {
  tools.innerHTML = `<button class="btn small" aria-label="Decrease text size">A−</button>
    <button class="btn small" aria-label="Increase text size">A+</button>
    <button class="btn small" aria-pressed="false">Focus</button>`;
  const [less, more, focus] = tools.children;
  attachFind(tools);
  function resize(delta) {
    fontSize = Math.max(15, Math.min(28, fontSize + delta));
    document.documentElement.style.setProperty("--reading-size", fontSize + "px");
    desktop?.settings?.set({readingSize:fontSize}).then(prefs => { defaults = prefs; })
      .catch(err => alert("Could not save reading size. " + err.message));
  }
  less.onclick = () => resize(-1);
  more.onclick = () => resize(1);
  focus.onclick = () => {
    const on = tools.closest(".view").classList.toggle("focused");
    focus.setAttribute("aria-pressed", String(on));
    focus.textContent = on ? "Show sidebar" : "Focus";
  };
}
$("#source-lines").onclick = () => {
  const on = $("#r-paper").classList.toggle("with-source");
  $("#source-lines").setAttribute("aria-pressed", String(on));
};
function outline(parsed) {
  const select = $("#contents");
  select.replaceChildren(new Option("Contents", ""), new Option("Beginning", "top"));
  for (const block of parsed.blocks) {
    if (block.kind !== "heading") continue;
    const title = parsed.tokens[block.start + 1].content.trim();
    if (title && parsed.tokens[block.start].attrGet("class") !== "repeat-title") select.add(new Option(title.slice(0, 130), String(block.ls)));
  }
  select.onchange = () => {
    if (select.value === "top") { $("#r-wrap").scrollTop = 0; setLoc(1); }
    else if (select.value) jumpTo(Number(select.value));
    select.value = "";
  };
}

async function openDoc(docid, line = null, lineEnd = null) {
  state.corpus = null;
  show("reader");
  if (state.doc) positions.set(state.doc.docid, $("#r-wrap").scrollTop);
  $("#view-reader .find-bar button:last-child").click();
  const seq = ++renderSeq;
  state.doc = state.render = null;
  $("#r-copy").disabled = true;
  $("#contents").replaceChildren();
  $("#r-loc").textContent = "";
  $("#r-paper").innerHTML = `<p class="muted">Opening…</p>`;
  let doc;
  try {
    doc = await api(`/api/document?ref=${encodeURIComponent(docid)}&full=1`);
  } catch (e) {
    if (seq !== renderSeq) return;
    $("#r-paper").innerHTML = `<div class="err">${esc(e.message)}</div>`;
    return;
  }
  if (seq !== renderSeq) return;
  state.doc = doc;
  renderDocs();
  const t0 = performance.now();
  const parsed = R.parseBlocks(md, doc.text, doc.line_start);
  const r = { seq, parsed, next: 0, t0, parseMs: performance.now() - t0, firstMs: null, totalMs: null, done: false };
  state.render = r;
  window.zapiskiRender = r; // timings, read by the desktop screenshot check
  const [author, ...title] = doc.label.split(" — ");
  $("#r-paper").innerHTML = `<header class="source">${esc(author)}
    ${doc.citekey ? " · @" + esc(doc.citekey) : ""}<span class="mono">${esc(doc.docid)}</span></header>
    <h1 class="book-title" dir="auto">${esc(title.join(" — "))}</h1><div class="md" id="r-md"></div>`;
  const firstHeading = parsed.blocks.find(b => b.kind === "heading");
  if (firstHeading && firstHeading.index <= 2 &&
      parsed.tokens[firstHeading.start + 1].content.trim().toLowerCase() === title.join(" — ").toLowerCase()) {
    parsed.tokens[firstHeading.start].attrSet("class", "repeat-title");
  }
  outline(parsed);
  $("#r-copy").disabled = false;
  const saved = positions.get(doc.docid);
  if (line) jumpTo(line, lineEnd ?? line);
  else {
    renderUpTo(saved ? parsed.blocks.length - 1 : CHUNK - 1);
    $("#r-wrap").scrollTop = saved || 0;
    setLoc(1);
  }
  r.firstMs = performance.now() - t0;
  scheduleRest(r);
}

function renderChunk(r) {
  const to = Math.min(r.next + CHUNK, r.parsed.blocks.length);
  if (r.next < to) $("#r-md").insertAdjacentHTML("beforeend", R.renderBlocks(md, r.parsed, r.next, to));
  r.next = to;
  if (r.next >= r.parsed.blocks.length && !r.done) { r.done = true; r.totalMs = performance.now() - r.t0; }
}

// Render (synchronously) every block up to and including block i.
function renderUpTo(i) {
  const r = state.render;
  while (r && r.next <= i && r.next < r.parsed.blocks.length) renderChunk(r);
}

function scheduleRest(r) {
  const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 0));
  const step = () => {
    if (r.seq !== renderSeq || r.done) return;
    renderChunk(r);
    if (!r.done) idle(step, { timeout: 100 });
  };
  if (!r.done) idle(step, { timeout: 100 });
}

// Scroll to the block holding line `lo` and highlight the blocks covering lo..hi.
function jumpTo(lo, hi = lo) {
  const r = state.render;
  if (!r || !r.parsed.blocks.length) return;
  const first = R.blockForLine(r.parsed.blocks, lo);
  const last = Math.max(first, R.blockForLine(r.parsed.blocks, hi));
  renderUpTo(last);
  $$("#r-md .target").forEach((el) => el.classList.remove("target"));
  const roots = [];
  for (let i = first; i <= last; i++) {
    const el = $(`#r-md [data-b="${i}"]`);
    if (el) roots.push(el);
  }
  let targets = R.targetsIn(roots, lo, hi);
  if (!targets.length) targets = roots.slice(0, 1); // the line is blank: the next block
  targets.forEach((el) => el.classList.add("target"));
  targets[0]?.scrollIntoView({ block: "center" });
  r.jumpScroll = $("#r-wrap").scrollTop;
  setLoc(lo);
}

function setLoc(line) {
  if (!state.doc) return;
  $("#r-loc").textContent = `Line ${fmt(line)} of ${fmt(state.doc.total_lines)}`;
  $("#r-loc").title = state.doc.label;
  state.docLine = line;
}

$("#r-wrap").addEventListener("scroll", () => {
  if (!state.doc) return;
  if (state.render?.jumpScroll === $("#r-wrap").scrollTop) return;
  if (state.render) state.render.jumpScroll = null;
  const wrap = $("#r-wrap").getBoundingClientRect();
  const el = document.elementFromPoint(wrap.left + wrap.width / 2, wrap.top + 40)?.closest("[data-ls]");
  if ($("#r-wrap").scrollTop === 0) setLoc(1);
  else if (el) setLoc(Number(el.dataset.ls));
});

// In-page links (footnotes and their back links): render everything, then scroll there.
$("#r-paper").addEventListener("click", (ev) => {
  const link = ev.target.closest("a[href]");
  if (!link) return;
  const c = ZapiskiReader.classifyHref(link.getAttribute("href"));
  if (c.kind !== "anchor") {
    // Never let a link navigate the app window; web links open outside (target=_blank).
    ev.preventDefault();
    if (c.kind === "external") window.open(c.href, "_blank", "noopener,noreferrer");
    return;
  }
  const a = link;
  if (!state.render) return;
  ev.preventDefault();
  renderUpTo(state.render.parsed.blocks.length - 1);
  const el = document.getElementById(decodeURIComponent(a.getAttribute("href").slice(1)));
  if (!el) return;
  $$("#r-md .target").forEach((x) => x.classList.remove("target"));
  const block = el.closest("[data-ls]") || el;
  block.classList.add("target");
  block.scrollIntoView({ block: "center" });
  state.render.jumpScroll = $("#r-wrap").scrollTop;
  if (block.dataset.ls) setLoc(Number(block.dataset.ls));
});

// Light Markdown for search snippets: *italic* and **bold** only; everything else stays as written.
function inline(t) {
  return esc(t).replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\w)/g, "$1<i>$2</i>");
}

// #docid:line (or #docid:from-to) in the address opens that document at that line.
function openFromHash() {
  const m = location.hash.match(/^#(#?[0-9a-f]{6,}):(\d+)(?:-(\d+))?$/i);
  if (!m) return false;
  const docid = m[1].startsWith("#") ? m[1] : `#${m[1]}`;
  if (state.doc?.docid === docid && state.render) jumpTo(Number(m[2]), Number(m[3] || m[2]));
  else openDoc(docid, Number(m[2]), Number(m[3] || m[2]));
  return true;
}
window.addEventListener("hashchange", openFromHash);

$("#r-copy").addEventListener("click", async () => {
  if (!state.doc) return;
  const selection = window.getSelection();
  const start = selection.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0).startContainer : null;
  const selectedLine = start && $("#r-md").contains(start) && (start.parentElement?.closest("[data-ls]")?.dataset.ls);
  await navigator.clipboard.writeText(`${state.doc.label}, ${state.doc.docid}:${selectedLine || state.docLine || 1}`);
  $("#r-copy").textContent = "Copied";
  setTimeout(() => ($("#r-copy").textContent = "Copy reference"), 1200);
});

/* ---------- search ---------- */
$$(".seg button").forEach((b) => b.addEventListener("click", () => {
  state.mode = b.dataset.mode;
  $$(".seg button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-selected", x === b); });
  updateCli();
}));

function searchBody() {
  const kinds = $$(".kinds input:checked").map((i) => i.value);
  return {
    mode: state.mode,
    rerank: defaults.rerank !== false,
    query: $("#s-query").value.trim(),
    intent: $("#s-intent").value,
    lex: $("#s-lex").value,
    vec: $("#s-vec").value,
    hyde: $("#s-hyde").value,
    kinds,
    collections: $("#s-col").value ? [$("#s-col").value] : null,
    limit: Number($("#s-limit").value) || 10,
    per_doc: Number($("#s-perdoc").value) || null,
    min_score: Number($("#s-min").value) || 0,
  };
}

function shq(s) { return `'${s.replace(/'/g, "'\\''")}'`; }
function updateCli() {
  const b = searchBody();
  const parts = [];
  if (b.mode === "keyword") parts.push(`zapiski search ${shq(b.query || b.lex || b.vec || "")}`);
  else if (b.mode === "meaning") parts.push(`zapiski vsearch ${shq(b.query || b.vec || b.lex || "")}`);
  else {
    parts.push("zapiski query");
    if (!b.rerank) parts.push("--no-rerank");
    if (b.query) parts.push(shq(b.query));
    if (b.intent) parts.push(`--intent ${shq(b.intent)}`);
    if (b.lex) parts.push(`--lex ${shq(b.lex)}`);
    if (b.vec) parts.push(`--vec ${shq(b.vec)}`);
    if (b.hyde) parts.push(`--hyde ${shq(b.hyde)}`);
  }
  if (b.collections) parts.push(`-c ${b.collections[0]}`);
  parts.push(`-n ${b.limit}`);
  if (b.per_doc) parts.push(`--per-doc ${b.per_doc}`);
  if (b.min_score) parts.push(`--min-score ${b.min_score}`);
  if (!b.kinds.includes("bibliography") && !b.kinds.includes("index")) parts.push("--no-bib");
  parts.push("--explain");
  $("#s-cli").textContent = parts.join(" ");
}
$("#s-form").addEventListener("input", updateCli);
$("#s-copy-cli").addEventListener("click", () => navigator.clipboard.writeText($("#s-cli").textContent));

const STOP = new Set("the and for with from that this into over under were was are not but its their his her of in on to a an by as at or".split(" "));

// Mark whole-word matches of the keyword terms only.
function highlight(html, terms) {
  const words = terms.filter((t) => t.length >= 3 && !STOP.has(t.toLowerCase()));
  if (!words.length) return html;
  const re = new RegExp(`(^|[^\\p{L}\\p{N}])(${words.map((t) => esc(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?=$|[^\\p{L}\\p{N}])`, "giu");
  return html.replace(re, "$1<mark>$2</mark>");
}

// search snippets come as "N: text" lines; show them with quiet line numbers and skip empty lines.
function snippetHtml(snippet, terms) {
  return snippet.split("\n").map((l) => {
    const m = l.match(/^(\d+):\s?(.*)$/);
    const n = m ? m[1] : "", t = m ? m[2] : l;
    if (!t.trim()) return "";
    return `<div class="sl"><i>${n}</i><span>${highlight(inline(t), terms)}</span></div>`;
  }).join("");
}

const SCORE_LABELS = { bm25: ["Keyword", "#C2570C"], vec: ["Meaning", "#8FA9E8"], rrf: ["Fused", "#6F6E69"], rerank: ["Rerank", "#2C56C9"] };

$("#s-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const body = searchBody();
  const ticket = ++state.searchId;
  if ($("#scope").value !== "literature") {
    await searchSources(body.query, $("#scope").value, ticket);
    return;
  }
  if (![body.query, body.lex, body.vec, body.hyde].some(v => v.trim())) {
    $("#s-query").focus();
    $("#s-meta").textContent = "Enter words or a question to search.";
    $("#s-results").replaceChildren();
    return;
  }
  if (!body.kinds.length) { $("#s-results").innerHTML = `<div class="err">Pick at least one chunk kind.</div>`; return; }
  $("#s-meta").textContent = state.mode === "keyword" ? "Searching…" : "Searching… (the first search loads the models)";
  $("#s-results").innerHTML = "";
  let res;
  try {
    res = await api("/api/search", { method: "POST", body });
  } catch (e) {
    if (ticket !== state.searchId) return;
    $("#s-meta").textContent = "";
    $("#s-results").innerHTML = `<div class="err">${esc(e.message)}</div>`;
    return;
  }
  if (ticket !== state.searchId) return;
  const terms = (body.query || body.lex || (body.mode === "keyword" ? body.vec : "")).replace(/["()]/g, " ").split(/\s+/).filter((t) => t && !t.startsWith("-"));
  $("#s-meta").textContent = `${res.results.length} results · ${res.elapsed_sec} s`;
  $("#s-results").innerHTML = res.results.map((h, i) => {
    const bars = Object.entries(SCORE_LABELS)
      .filter(([k]) => k in h.scores)
      .map(([k, [label, color]]) => `<div><span>${label} ${h.scores[k].toFixed(3)}</span><div class="bar"><b style="width:${Math.max(0, Math.min(1, h.scores[k])) * 100}%;background:${color}"></b></div></div>`)
      .join("");
    return `<article class="hit">
      <div class="head"><span class="score">${h.score.toFixed(2)}</span><span class="strong">${esc(h.label)}</span>
        <span class="mono muted">${esc(h.docid)}:${h.line}</span><span class="grow"></span><span class="kind">${esc(h.kind)}</span></div>
      ${h.section ? `<div class="sec">${esc(h.section)}</div>` : ""}
      <div class="snip">${snippetHtml(h.snippet, terms)}</div>
      ${bars ? `<div class="bars">${bars}</div>` : ""}
      <div class="acts"><button class="btn small" data-open="${i}">Open at L${h.line}</button></div>
    </article>`;
  }).join("") || `<div class="muted">Nothing found. Try other keywords, or switch to Meaning.</div>`;
  $$("[data-open]").forEach((b) => b.addEventListener("click", () => {
    const h = res.results[Number(b.dataset.open)];
    openDoc(h.docid, h.line_start, h.line_end);
  }));
});

/* ---------- collections view ---------- */
const KIND_COLORS = { body: "#2C56C9", bibliography: "#C2570C", footnote: "#8FA9E8", index: "#6F6E69", frontmatter: "#D6D3CA" };
const KIND_NAMES = { body: "Body", bibliography: "Bibliography", footnote: "Footnote", index: "Index", frontmatter: "Front matter" };

function renderCollections() {
  const st = state.status;
  $("#c-cards").innerHTML = state.collections.map((c) => {
    const pending = c.chunks - c.embedded;
    const pct = c.chunks ? Math.floor((100 * c.embedded) / c.chunks) : 0;
    return `<section class="card" style="margin-bottom:20px">
      <div class="chead">
        <div class="who"><h2>${esc(c.name)}</h2><span class="mono muted" style="overflow-wrap:anywhere">${esc(c.path)}</span>
          ${c.exists ? "" : `<span class="warn">This folder no longer exists.</span>`}</div>
        <div class="acts">
          <button class="btn" data-job="update" data-col="${esc(c.name)}">Update</button>
          <button class="btn" data-job="embed" data-col="${esc(c.name)}" ${pending ? "" : "disabled"}>Embed missing · ${fmt(pending)}</button>
          <button class="btn" data-job="reembed" data-col="${esc(c.name)}">Re-embed all…</button>
        </div>
      </div>
      <div class="stats">
        <div class="stat"><b>${fmt(c.docs)}</b><span>documents</span></div>
        <div class="stat"><b>${fmt(c.chunks)}</b><span>chunks</span></div>
        <div class="stat"><b>${pct}%</b><span>embedded</span></div>
        <div class="stat"><b>${fmt(c.with_citekey)} / ${fmt(c.docs)}</b><span>${c.bib ? "linked to " + esc(c.bib.split("/").pop()) : "no BibTeX file"}</span></div>
      </div>
      <div class="muted small">Pattern <span class="mono">${esc(c.pattern)}</span> · ${fmt(c.files.md)} matching files · ${fmt(c.files.pdf)} PDFs in the folder</div>
      ${c.context ? `<div class="small"><span class="strong">Context</span> · <span class="muted">${esc(c.context)}</span></div>` : ""}
    </section>`;
  }).join("") || `<section class="card"><h2>No collections yet</h2><p class="muted">Add a folder of Markdown files to start.</p></section>`;

  if (st && st.by_kind) {
    const total = Object.values(st.by_kind).reduce((a, b) => a + b, 0) || 1;
    const order = ["body", "bibliography", "footnote", "index", "frontmatter"].filter((k) => st.by_kind[k]);
    $("#c-cards").insertAdjacentHTML("beforeend", `<section class="card" style="margin-bottom:20px"><h2>Chunk kinds, all collections</h2>
      <div class="kbar" role="img" aria-label="${order.map((k) => `${KIND_NAMES[k]} ${st.by_kind[k]}`).join(", ")}">${order.map((k) => `<span style="flex:${st.by_kind[k]};background:${KIND_COLORS[k]}"></span>`).join("")}</div>
      <div class="legend">${order.map((k) => `<span><i style="background:${KIND_COLORS[k]}"></i>${KIND_NAMES[k]} ${fmt(st.by_kind[k])}</span>`).join("")}</div>
      <div class="muted small">Index ${esc(st.db_path)} · ${st.db_size_mb} MB · ${st.integrity_ok ? "health OK" : "needs repair"} · ${fmt(st.orphans.chunks)} orphan chunks</div></section>`);
    void total;
  }
  $$("[data-job]").forEach((b) => b.addEventListener("click", () => startJob(b.dataset.job, b.dataset.col)));
}

function renderModels() {
  const st = state.status;
  if (!st) return;
  const name = (m) => (m || "").split("/").pop().replace(/\.gguf$/, "");
  const d = Object.fromEntries((st.daemons || []).map((x) => [x.role, x]));
  const stateTxt = (x) => (x?.healthy ? `<span style="color:var(--ok)">Warm</span>` : `<span class="muted">Starts on first use</span>`);
  $("#c-models").innerHTML = `
    <div class="model"><span>Embed</span><span class="grow">${esc(name(st.embed_model))}</span>${stateTxt(d.embed)}</div>
    <div class="model"><span>Rerank</span><span class="grow">${esc(name(st.rerank_model))}</span>${stateTxt(d.rerank)}</div>`;
}

async function startJob(kind, col) {
  let body;
  if (kind === "reembed") {
    const c = state.collections.find((x) => x.name === col);
    if (!confirm(`Re-embed all ${fmt(c?.chunks)} chunks in ${col}? Search keeps working on the old vectors until it finishes.`)) return;
    body = { action: "embed", collection: col, force: true };
  } else {
    body = { action: kind, collection: col };
  }
  try {
    const job = await api("/api/jobs", { method: "POST", body });
    state.jobId = job.id;
    pollJob();
  } catch (e) {
    $("#c-job").innerHTML = `<div class="err">${esc(e.message)}</div>`;
  }
}

async function pollJob() {
  if (!state.jobId) return;
  let job;
  try { job = await api(`/api/jobs/${state.jobId}`); } catch { return; }
  const pct = job.total ? Math.floor((100 * job.done) / job.total) : null;
  const steps = job.action === "update" ? "Scan and parse" : job.action === "embed" ? "Embed" : "Scan, parse and embed";
  let html = `<div><span class="strong">${esc(job.collection || "All collections")}</span> · ${steps}</div>`;
  if (job.state === "running") {
    html += `<div class="muted">${esc(job.message)}${pct !== null ? ` · ${fmt(job.done)} of ${fmt(job.total)} chunks (${pct}%)` : ""}</div>
      <div class="progress"><b style="width:${pct ?? 15}%"></b></div>`;
  } else if (job.state === "done") {
    const s = job.result.sync?.[0];
    const e = job.result.embed;
    html += `<div class="msg ok">Done${s ? ` · ${s.added} added, ${s.updated} updated, ${s.removed} removed` : ""}${e ? ` · ${fmt(e.embedded)} chunks embedded in ${e.elapsed_sec} s` : ""}</div>`;
    if (s?.errors?.length) html += `<div class="warn">${s.errors.length} files could not be read: ${esc(s.errors.slice(0, 3).join("; "))}</div>`;
  } else {
    html += `<div class="err">${esc(job.message)}</div>`;
  }
  $("#c-job").innerHTML = html;
  if (job.state === "running") setTimeout(pollJob, 700);
  else { state.jobId = null; await refreshStatus(); await loadCollections(); }
}

/* ---------- add folder ---------- */
function setFolder(p) {
  $("#a-path").value = p;
  if (!$("#a-name").value) $("#a-name").value = p.replace(/\/+$/, "").split("/").pop().replace(/[^A-Za-z0-9_-]+/g, "_");
}

$("#a-pick").addEventListener("click", async () => {
  if (!desktop) { $("#a-msg").textContent = "Paste the folder path; the folder picker works in the desktop app."; return; }
  const p = await desktop.pickFolder();
  if (p) setFolder(p);
});
if (!desktop) $("#a-pick").title = "Available in the desktop app";

$("#a-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const msg = $("#a-msg");
  msg.className = "msg"; msg.textContent = "Adding…";
  try {
    const added = await api("/api/collections", { method: "POST", body: {
      path: $("#a-path").value, name: $("#a-name").value, pattern: $("#a-pattern").value,
      context: $("#a-ctx").value, bib: $("#a-bib").value,
    } });
    msg.className = "msg ok"; msg.textContent = `Added ${added.name}. Indexing…`;
    state.activeCol = added.name;
    await loadCollections();
    await startJob($("#a-embed").checked ? "add" : "update", added.name);
    $("#a-form").reset(); $("#a-pattern").value = "**/*.md";
  } catch (e) {
    msg.className = "msg bad"; msg.textContent = e.message;
  }
});

// Drag a folder onto the window (desktop app gives us its path).
let dragDepth = 0;
window.addEventListener("dragenter", (e) => { e.preventDefault(); dragDepth++; $("#drop").hidden = false; });
window.addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("#drop").hidden = true; } });
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault(); dragDepth = 0; $("#drop").hidden = true;
  const f = e.dataTransfer.files[0];
  const p = f && desktop ? desktop.pathForFile(f) : "";
  show("collections");
  if (p) setFolder(p);
  else $("#a-msg").textContent = "Paste the folder path here; dropping folders works in the desktop app.";
});

/* ---------- boot ---------- */
(async function boot() {
  if (desktop?.settings) setupPreferences().catch(err => console.error("Settings unavailable", err));
  analysis.init();
  connectionDialog();
  importDialogs();
  $("#scope").onchange = updateScope;
  await refreshStatus();
  await loadCollections();
  updateScope();
  updateCli();
  loadSources().then(analysis.sources);
  if (state.jobId) pollJob();
  openFromHash();
  setInterval(() => { if (!state.jobId) refreshStatus(); }, 8000);
})();
