"use strict";

function importDialogs() {
  const dialog = $("#consensus").cloneNode(true);
  dialog.id = "readwise";
  dialog.setAttribute("aria-labelledby", "rw-title");
  $$("[id]", dialog).forEach(el => el.id = el.id.replace(/^con-/, "rw-"));
  $("label", dialog).htmlFor = "rw-target";
  $("h2", dialog).textContent = "Import from Readwise";
  $("footer p", dialog).textContent = "Select up to three items. Reader saves available document text. Highlights saves excerpts and notes separately.";
  document.body.append(dialog);
  const mode = $("#rw-mode");
  mode.setAttribute("aria-label", "Readwise source");
  mode.replaceChildren();
  for (const [id, title] of Object.entries({reader:"All Reader documents", search:"Search content", highlights:"Highlights & notes",
      new:"Inbox", later:"Later", shortlist:"Shortlist", archive:"Archive", feed:"Feed"})) mode.add(new Option(title, id));
  importDialog("readwise", "rw-");
  importDialog("consensus", "con-");
}

function importDialog(provider, prefix) {
  const rw = provider === "readwise";
  const dialog = $("#" + provider);
  const field = key => $("#" + prefix + key);
  let cursors = {};
  const mode = field("mode"), query = field("query"), folder = field("folder");
  const results = field("results"), target = field("target"), save = field("import");
  const post = body => api("/api/" + provider, { method: "POST", body });
  const selected = () => $$("input:checked", results).map(box => box.value);
  let busy = false, page = 1, last, more = false;
  function status(text, error = false) {
    field("status").textContent = text;
    field("status").className = error ? "err" : "muted";
  }
  function update() {
    const ids = selected();
    const doi = mode.value === "doi";
    for (const control of [mode, target, query, folder]) control.disabled = busy;
    field("go").disabled = busy || (mode.value === "saved" && !folder.value);
    field("prev").disabled = busy || page === 1;
    field("next").disabled = busy || !more;
    field("path").textContent = state.collections.find(c => c.name === target.value)?.path || "Add a literature folder first.";
    field("add").hidden = !!target.value || busy;
    save.disabled = busy || !target.value || (doi ? !query.value.trim() : !ids.length);
    save.textContent = (rw ? (mode.value === "highlights" ? "Import highlights" : "Import text") : "Import full text") + (ids.length ? " (" + ids.length + ")" : "");
    $$("input", results).forEach(box => box.disabled = busy || box.dataset.blocked === "true" || (!box.checked && ids.length >= 3));
  }
  function reset() {
    results.replaceChildren();
    field("pages").hidden = true;
    status("");
    update();
  }
  function card(p) {
    const el = document.createElement("article");
    const meta = [p.authors.slice(0, 3).join(", ") + (p.authors.length > 3 ? " et al." : ""), p.year,
      p.journal, p.doi, p.citations != null && fmt(p.citations) + " citations"].filter(Boolean).join(" · ");
    el.innerHTML = `<label><input type="checkbox" value="${esc(p.id)}" data-blocked="${p.available === false}">
      <span><strong dir="auto">${esc(p.title || p.id)}</strong><span class="small muted">${esc(meta)}</span>
      <span class="small ${p.available ? 'ok' : 'muted'}">${rw ? (p.available === false ? "No highlights" : "") : p.available === false ? "Full text unavailable" : p.available ? "Full text available" : "Access checked on import"}</span></span></label>
      ${p.abstract ? '<details><summary>' + (rw ? 'Preview' : 'Abstract') + '</summary><p dir="auto">' + esc(p.abstract) + '</p></details>' : ''}`;
    results.append(el);
  }
  async function run(fn) {
    if (busy) return;
    busy = true;
    update();
    try { await fn(); }
    catch (e) { status(e.message, true); }
    finally { busy = false; update(); }
  }
  function search(n) {
    const args = n === 1 ? { action: mode.value, query: query.value.trim(), folder: folder.value } : last;
    return run(async () => {
      reset();
      status(rw ? "Loading Readwise…" : "Finding papers…");
      if (n === 1) cursors = {};
      const data = await post({ ...args, page: n, cursor: cursors[n] });
      cursors[n + 1] = data.cursor;
      last = args;
      page = n;
      more = data.more;
      data.papers.forEach(card);
      field("pages").hidden = !more && n === 1;
      field("page").textContent = "Page " + n;
      status(rw ? (data.papers.length ? "Select items to save in Literature." : more ? "No documents here. Try the next page." : "No items found.") : data.papers.length ? "Select papers to add to your literature." : "No papers found.");
      results.scrollTop = 0;
    });
  }
  mode.onchange = () => {
    if (rw) {
      const searching = mode.value === "search";
      query.value = "";
      query.hidden = mode.value === "highlights";
      query.required = searching;
      query.placeholder = searching ? "Search Reader with the Readwise CLI" : "Filter by exact tag (optional)";
      query.setAttribute("aria-label", query.placeholder);
      field("go").textContent = searching ? "Search" : "Browse";
      reset();
      if (searching) query.focus();
      else search(1);
      return;
    }
    const saved = mode.value === "saved", doi = mode.value === "doi";
    query.value = "";
    query.hidden = saved;
    query.required = !saved;
    query.placeholder = doi ? "10.… or https://doi.org/…" : "Title or research question";
    folder.hidden = !saved;
    field("go").hidden = doi;
    field("go").textContent = saved ? "Browse" : "Search";
    reset();
    if (!saved) { query.focus(); return; }
    run(async () => {
      status("Loading saved collections…");
      folder.replaceChildren();
      const data = await post({ action: "collections" });
      for (const c of data.collections) folder.add(new Option(c.name + " (" + fmt(c.count) + ")", c.id));
      status(folder.value ? "Choose a collection and click Browse." : "No saved collections found.");
    });
  };
  field("form").onsubmit = e => { e.preventDefault(); if (mode.value !== "doi") search(1); };
  folder.onchange = reset;
  query.oninput = reset;
  results.onchange = target.onchange = update;
  field("prev").onclick = () => search(page - 1);
  field("next").onclick = () => search(page + 1);
  save.onclick = () => run(async () => {
    status(rw ? "Retrieving selected items from Readwise…" : "Retrieving complete papers from Consensus…");
    const collection = target.value;
    const data = await post({ action: "import", collection,
      ...(mode.value === "doi" ? { doi: query.value.trim() } : { ids: selected() }) });
    results.replaceChildren();
    results.scrollTop = 0;
    field("pages").hidden = true;
    const rows = data.outcomes.map(item => {
      const el = document.createElement("article");
      el.innerHTML = `<strong>${esc(item.title)}</strong><div class="${item.error ? 'err' : 'muted'}">${esc(item.error || item.status)}</div>`;
      results.append(el);
      return { el, item };
    });
    if (mode.value === "doi") query.value = "";
    let warning = data.warning;
    if (data.job) {
      let job;
      do {
        job = await api("/api/jobs/" + data.job);
        status("Saved locally. " + job.message + (job.total ? " · " + job.done + "/" + job.total : ""));
        if (job.state === "running") await new Promise(resolve => setTimeout(resolve, 750));
      } while (job.state === "running");
      if (job.state === "error") warning = "Saved locally. " + job.message;
      else if (job.result.sync?.[0]?.errors?.length) warning = "Some files could not be indexed. Check Collections.";
      if (state.jobId === data.job) state.jobId = null;
    }
    await refreshStatus();
    await loadCollections();
    const docs = await api("/api/collections/" + encodeURIComponent(collection) + "/documents");
    let count = 0;
    for (const { el, item } of rows) {
      if (!docs.some(d => d.docid === item.docid)) continue;
      count++;
      const open = document.createElement("button");
      open.className = "linkish";
      open.textContent = "Open in Reader";
      open.onclick = async () => {
        dialog.close();
        state.activeCol = collection;
        state.corpus = null;
        $("#scope").value = "literature";
        updateScope();
        $("#doc-filter").value = "";
        await loadCollections();
        openDoc(item.docid);
      };
      el.append(open);
    }
    status(warning || (count ? count + " ready to read." : "No items added."), !!warning || !count);
  });
  field("add").onclick = () => { dialog.close(); $("#side-add").click(); };
  field("close").onclick = () => dialog.close();
  $$("[data-" + provider + "]").forEach(b => b.onclick = () => {
    if (!busy) {
      target.replaceChildren(...state.collections.filter(c => c.exists).map(c => new Option(c.name.replaceAll("_", " "), c.name)));
      if (state.activeCol && [...target.options].some(o => o.value === state.activeCol)) target.value = state.activeCol;
      update();
    }
    dialog.showModal();
    if (rw && !busy && !results.children.length && !query.value) mode.onchange();
    else if (!query.hidden) query.focus();
  });
  update();
}
