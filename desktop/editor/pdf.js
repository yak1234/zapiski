// PDF pane of the editor window: every page of the compiled PDF with pdf.js (canvas + text layer), pages
// rendered as they come into view (all of them laid out, none dropped). A recompile swaps the document in
// place and keeps the scroll position; the newest PDF wins when two load at once. ⌘-click asks SyncTeX for the
// source line (onInverse); reveal() scrolls to a SyncTeX box and flashes it.
// pdf.js is passed in (pdfjs.js sets up its worker; tests pass a fake).

const PAD = 16; // px around the pages
const FLASH_MS = 1600;

export function createPdfView({ container, pdfjs, onInverse = () => {}, onBrowse = () => {}, onFile }) {
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const el = (tag, cls) => { const n = doc.createElement(tag); if (cls) n.className = cls; return n; };

  const toolbar = el('div', 'pdf-toolbar');
  const badge = el('span', 'pdf-badge');
  badge.hidden = true;
  const tools = el('span', 'pdf-tools');
  toolbar.append(badge, el('span', 'grow'), tools);
  const scroller = el('div', 'pdf-scroll');
  const empty = el('div', 'pdf-empty');
  empty.textContent = 'No PDF yet. Save a .tex file, or press Compile.';
  const pagesHost = el('div', 'pdf-pages');
  scroller.append(empty, pagesHost);
  const controls = el('div', 'pdf-controls');
  controls.hidden = true;
  controls.innerHTML = `
    <button data-action="prev" title="Previous page" aria-label="Previous page">‹</button>
    <input class="pdf-number" aria-label="PDF page" inputmode="numeric">
    <span class="pdf-total"></span>
    <button data-action="next" title="Next page" aria-label="Next page">›</button>
    <span class="grow"></span>
    <button data-action="out" title="Zoom out" aria-label="Zoom out">−</button>
    <select aria-label="PDF zoom"><option value="width">Fit width</option><option value="page">Fit page</option>
      <option value="0.5">50%</option><option value="0.75">75%</option><option value="1">100%</option>
      <option value="1.25">125%</option><option value="1.5">150%</option><option value="2">200%</option>
      <option value="3">300%</option><option value="4">400%</option><option value="custom" hidden></option>
    </select>
    <button data-action="in" title="Zoom in" aria-label="Zoom in">+</button>
    <span class="grow"></span>
    <button data-action="find" title="Find text in this PDF">Find</button>
    <button data-action="read" title="Expand PDF. Escape returns to the editor">Read</button>
    <select class="pdf-actions" aria-label="PDF file actions"><option value="">File</option><option value="save">Save PDF as…</option><option value="open">Open for printing…</option></select>`;
  const search = el('div', 'pdf-controls pdf-find');
  search.hidden = true;
  search.innerHTML = '<input type="search" aria-label="Find in PDF" placeholder="Find in PDF"><span role="status"></span><button title="Previous matching page">↑</button><button title="Next matching page">↓</button><button title="Close search">×</button>';
  container.replaceChildren(toolbar, controls, search, scroller);
  const button = key => controls.querySelector('[data-action="' + key + '"]');
  const number = controls.querySelector('input'), zoom = controls.querySelector('select');
  const actions = controls.querySelector('.pdf-actions');
  actions.hidden = !onFile;
  actions.onchange = () => { if (actions.value) onFile(actions.value); actions.value = ''; };
  let sizing = 'width';
  function currentPage() {
    const middle = scroller.scrollTop + Math.min(scroller.clientHeight / 2, (current?.pages[0]?.viewport.height || 0) / 2);
    return current?.pages.find(p => p.div.offsetTop + p.viewport.height >= middle) || current?.pages.at(-1);
  }
  function refresh() {
    if (!current) return;
    controls.hidden = false;
    const page = currentPage()?.n || 1;
    if (doc.activeElement !== number) number.value = page;
    button('prev').disabled = page === 1;
    button('next').disabled = page === current.pages.length;
    button('out').disabled = current.scale <= .25;
    button('in').disabled = current.scale >= 4;
    controls.querySelector('.pdf-total').textContent = '/ ' + current.pages.length;
    const percent = Math.round(current.scale * 100) + '%';
    zoom.title = 'Zoom ' + percent;
    zoom.value = String(sizing);
    if (!zoom.value) { zoom.querySelector('[value=custom]').textContent = percent; zoom.value = 'custom'; }
  }
  function jump(n) {
    if (!current) return;
    const page = current.pages[Math.max(1, Math.min(current.pages.length, n)) - 1];
    if (!page) return refresh();
    browsing = true;
    scroller.scrollTop = Math.max(0, page.div.offsetTop - PAD);
    renderPage(current, page);
    refresh();
  }
  button('prev').onclick = () => jump(currentPage().n - 1);
  button('next').onclick = () => jump(currentPage().n + 1);
  number.onfocus = () => number.select();
  number.onchange = () => jump(Number(number.value));
  number.onblur = refresh;
  number.onkeydown = e => { if (e.key === 'Enter') number.blur(); };
  function resize(value) {
    sizing = value;
    view.relayout();
  }
  const step = factor => resize(Math.max(.25, Math.min(4, Math.round(current.scale * factor * 100) / 100)));
  button('in').onclick = () => step(1.2);
  button('out').onclick = () => step(1 / 1.2);
  zoom.onchange = () => resize(Number(zoom.value) || zoom.value);
  const read = button('read');
  read.onclick = () => {
    const full = container.classList.toggle('reading');
    read.textContent = full ? 'Exit' : 'Read';
    read.setAttribute('aria-pressed', String(full));
    view.relayout();
  };
  scroller.addEventListener('wheel', e => {
    if (!(e.ctrlKey || e.metaKey) || !current) return;
    e.preventDefault();
    step(e.deltaY < 0 ? 1.1 : 1 / 1.1);
  }, { passive: false });
  scroller.addEventListener('scroll', refresh);
  const query = search.querySelector('input'), result = search.querySelector('span');
  const [prevMatch, nextMatch, closeFind] = search.querySelectorAll('button');
  let matches = [], index = 0, findVersion = 0, timer;
  const normalize = s => s.toLowerCase().replace(/\s/g, '');
  function clearFind() {
    findVersion++;
    win.clearTimeout(timer);
    win.CSS?.highlights?.delete('pdf-match');
    matches = [];
    result.textContent = '';
  }
  async function showMatch(i) {
    if (!matches.length || !current) return;
    index = (i + matches.length) % matches.length;
    result.textContent = (index + 1) + '/' + matches.length + ' pages';
    const n = matches[index], state = current, page = state.pages[n - 1];
    jump(n);
    await renderPage(state, page);
    if (state !== current || matches[index] !== n || !win.Highlight) return;
    const layer = page.div.querySelector('.textLayer');
    if (!layer) return;
    const walker = doc.createTreeWalker(layer, 4);
    const offsets = [];
    let flat = '', node;
    while ((node = walker.nextNode())) {
      for (let j = 0; j < node.length; j++) {
        const c = normalize(node.data[j]);
        if (c) { flat += c; for (let k = 0; k < c.length; k++) offsets.push([node,j]); }
      }
    }
    const term = normalize(query.value);
    if (!term) return;
    const marks = new win.Highlight();
    for (let at = flat.indexOf(term); at >= 0; at = flat.indexOf(term, at + term.length)) {
      const range = doc.createRange();
      range.setStart(...offsets[at]);
      const [end, pos] = offsets[at + term.length - 1];
      range.setEnd(end, pos + 1);
      marks.add(range);
    }
    win.CSS.highlights.set('pdf-match', marks);
  }
  function find() {
    clearFind();
    const term = normalize(query.value), version = findVersion;
    if (!term || !current || search.hidden) return;
    result.textContent = 'Searching…';
    timer = win.setTimeout(async () => {
      const found = [];
      try {
        for (const p of current.pages) {
          if (version !== findVersion) return;
          p.searchText ??= normalize((await p.page.getTextContent()).items.map(item => item.str || '').join(''));
          if (p.searchText.includes(term)) found.push(p.n);
        }
        if (version !== findVersion) return;
        matches = found;
        if (matches.length) await showMatch(0);
        else result.textContent = 'No matches';
      } catch { if (version === findVersion) result.textContent = 'Search unavailable'; }
    }, 200);
  }
  query.oninput = find;
  query.onkeydown = e => { if (e.key === 'Enter') showMatch(index + (e.shiftKey ? -1 : 1)); };
  nextMatch.onclick = () => showMatch(index + 1);
  prevMatch.onclick = () => showMatch(index - 1);
  closeFind.onclick = () => { clearFind(); search.hidden = true; };
  button('find').onclick = () => { search.hidden = false; query.focus(); query.select(); find(); };
  doc.addEventListener('keydown', e => {
    if (!current || doc.querySelector('dialog[open]')) return;
    const full = container.classList.contains('reading');
    if (e.key === 'Escape' && !search.hidden) closeFind.click();
    else if (e.key === 'Escape' && full) read.click();
    else if ((full || container.contains(e.target)) && (e.ctrlKey || e.metaKey) && e.key === 'f') {
      e.preventDefault(); button('find').click();
    }
  });

  let token = 0; // newest show()
  let current = null; // { loadingTask, pages: [{div, page, viewport, rendered}], scale, width }
  let observer = null;

  function fitScale(viewport1) {
    const w = scroller.clientWidth;
    if (!w) return 1; // not laid out (hidden pane): natural size
    if (typeof sizing === 'number') return sizing;
    const width = (w - 2 * PAD) / viewport1.width;
    const height = (scroller.clientHeight - 2 * PAD) / viewport1.height;
    return Math.max(0.25, sizing === 'page' && height > 0 ? Math.min(width, height) : width);
  }

  function pageDiv(n, viewport, scale) {
    const div = el('div', 'pdf-page');
    div.dataset.page = String(n);
    div.style.width = `${viewport.width}px`;
    div.style.height = `${viewport.height}px`;
    div.style.setProperty('--scale-factor', String(scale));
    div.style.setProperty('--total-scale-factor', String(scale));
    div.style.setProperty('--scale-round-x', '1px');
    div.style.setProperty('--scale-round-y', '1px');
    return div;
  }

  async function renderPage(state, entry) {
    if (entry.rendered) return entry.rendered;
    entry.rendered = (async () => {
      const { page, viewport, div } = entry;
      const ratio = Math.min(win.devicePixelRatio || 1, Math.sqrt(8000000 / (viewport.width * viewport.height)));
      const canvas = el('canvas');
      canvas.width = Math.floor(viewport.width * ratio);
      canvas.height = Math.floor(viewport.height * ratio);
      canvas.style.width = `${viewport.width}px`;
      canvas.style.height = `${viewport.height}px`;
      const ctx = canvas.getContext('2d');
      const task = page.render({
        canvasContext: ctx, canvas, viewport,
        transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : null,
      });
      state.tasks.add(task);
      try { await task.promise; } finally { state.tasks.delete(task); }
      const text = el('div', 'textLayer');
      div.prepend(canvas, text); // a flash added meanwhile stays on top
      await new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport }).render();
    })().catch((e) => {
      if (e && e.name === 'RenderingCancelledException') return;
      if (state.dead) return; // document replaced meanwhile
      const err = el('div', 'pdf-page-error');
      err.textContent = `Page ${entry.n} could not be drawn: ${(e && e.message) || e}`;
      entry.div.append(err);
    });
    return entry.rendered;
  }

  function observe(state) {
    observer?.disconnect();
    observer = null;
    if (typeof win.IntersectionObserver !== 'function') {
      for (const entry of state.pages) renderPage(state, entry);
      return;
    }
    observer = new win.IntersectionObserver((items) => {
      for (const it of items) {
        if (!it.isIntersecting) continue;
        const entry = state.pages[Number(it.target.dataset.page) - 1];
        if (entry) { renderPage(state, entry); observer?.unobserve(it.target); }
      }
    }, { root: scroller, rootMargin: '100% 0px' });
    for (const entry of state.pages) observer.observe(entry.div);
  }

  // Page numbers (1-based) visible in the current layout at the current scroll position.
  function visiblePages() {
    if (!current) return [1];
    const top = scroller.scrollTop;
    const bottom = top + (scroller.clientHeight || 0);
    const out = current.pages.filter((p) => p.div.offsetTop + p.div.offsetHeight >= top && p.div.offsetTop <= bottom).map((p) => p.n);
    return out.length ? out : [1];
  }

  // Only gestures in the PDF should drive the source. Refits and forward searches scroll too.
  let browsing = false;
  scroller.addEventListener('wheel', () => { browsing = true; }, { passive: true });
  scroller.addEventListener('pointerdown', () => { browsing = true; });
  scroller.addEventListener('scroll', () => {
    if (!browsing || !current || !scroller.clientHeight) return;
    const y = scroller.scrollTop + scroller.clientHeight / 3;
    const p = current.pages.find(p => p.div.offsetTop + p.div.offsetHeight >= y);
    if (p) onBrowse(p.n, p.viewport.width / (2 * current.scale), Math.max(0, y - p.div.offsetTop) / current.scale);
  });

  // PDF.js 6 owns the worker on the loading task, not the document proxy.
  // Cleanup must never turn a successful preview swap into a display error.
  async function release(loadingTask, state) {
    if (state) {
      state.dead = true;
      for (const task of state.tasks) task.cancel?.();
    }
    try { await loadingTask.destroy(); }
    catch (err) { console.warn('Could not release PDF resources', err); }
  }

  const view = {
    toolbar: tools,
    get hasPdf() { return !!current; },
    get scale() { return current ? current.scale : 1; },
    get numPages() { return current ? current.pages.length : 0; },

    // Show these PDF bytes. Resolves true when shown, false when a newer show() replaced it; rejects (and
    // keeps what is shown) when pdf.js cannot read the PDF.
    async show(bytes) {
      const mine = ++token;
      const task = pdfjs.getDocument({ data: bytes.slice() }); // pdf.js takes the buffer over; keep the caller's
      let pdf;
      try {
        pdf = await task.promise;
      } catch (e) {
        void release(task);
        if (mine !== token) return false;
        throw e;
      }
      if (mine !== token) { void release(task); return false; }
      let state;
      try {
        const first = await pdf.getPage(1);
        const scale = fitScale(first.getViewport({ scale: 1 }));
        state = { loadingTask: task, pages: [], scale, width: scroller.clientWidth, height: scroller.clientHeight, tasks: new Set() };
        for (let n = 1; n <= pdf.numPages; n++) {
          const page = n === 1 ? first : await pdf.getPage(n);
          if (mine !== token) { void release(task, state); return false; }
          const viewport = page.getViewport({ scale });
          state.pages.push({ n, page, viewport, div: pageDiv(n, viewport, scale), rendered: null });
        }
      } catch (e) {
        // A page pdf.js cannot read: close this document, keep what is shown.
        void release(task, state);
        if (mine !== token) return false;
        throw e;
      }
      // Draw the pages that will be in view before swapping, so the pane does not flash blank.
      const wanted = visiblePages().filter((n) => n <= state.pages.length);
      const host = el('div', 'pdf-pages');
      host.append(...state.pages.map((p) => p.div));
      await Promise.all(wanted.map((n) => renderPage(state, state.pages[n - 1])));
      if (mine !== token) { void release(task, state); return false; }

      browsing = false;
      const { scrollTop, scrollLeft } = scroller;
      const old = current;
      current = state;
      pagesHost.replaceChildren(...host.childNodes);
      empty.hidden = true;
      scroller.scrollTop = scrollTop;
      scroller.scrollLeft = scrollLeft;
      observe(state);
      refresh();
      find();
      if (old) void release(old.loadingTask, old);
      // The pane width changed while this PDF loaded (its refit ran on the old one): fit this one now.
      if (scroller.clientWidth && Math.abs(scroller.clientWidth - state.width) >= 24) view.relayout();
      return true;
    },

    // Badge in the toolbar: {kind: 'busy'|'ok'|'bad'|'', text, title, onClick} or null to hide.
    setStatus(s) {
      if (!s || !s.text) { badge.hidden = true; badge.onclick = null; return; }
      badge.hidden = false;
      badge.className = `pdf-badge ${s.kind || ''}`.trim();
      badge.textContent = s.text;
      badge.title = s.title || '';
      badge.onclick = s.onClick || null;
      badge.classList.toggle('clickable', !!s.onClick);
    },

    // Text in the pane while there is no PDF (an error, or how to start).
    setEmptyText(text) {
      empty.textContent = text;
      empty.hidden = !!current;
    },

    // Scroll to a SyncTeX box {page, x, y (baseline), w, h} in PDF points from the top left, and flash it.
    async reveal(box, flashBox = true) {
      browsing = false;
      if (!current) throw new Error('No PDF shown: compile first.');
      const entry = current.pages[box.page - 1];
      if (!entry) throw new Error(`SyncTeX pointed to page ${box.page}, but the PDF has ${current.pages.length} pages.`);
      const s = current.scale;
      const h = box.h > 0 ? box.h : 12;
      const pageW = entry.viewport.width / s;
      const w = box.w > 0 ? box.w : Math.max(40, pageW - 2 * box.x);
      const top = (box.y - h) * s;
      scroller.scrollTop = Math.max(0, entry.div.offsetTop + top - (scroller.clientHeight || 0) / 3);
      if (!flashBox) { renderPage(current, entry); return; }
      const flash = el('div', 'pdf-flash');
      flash.style.left = `${box.x * s}px`;
      flash.style.top = `${top}px`;
      flash.style.width = `${w * s}px`;
      flash.style.height = `${h * s}px`;
      entry.div.append(flash);
      win.setTimeout(() => flash.remove(), FLASH_MS);
      renderPage(current, entry);
    },

    destroy() {
      token++;
      clearFind();
      observer?.disconnect();
      if (current) void release(current.loadingTask, current);
      current = null;
    },
  };

  // ⌘-click (Ctrl-click) on a page → source line.
  pagesHost.addEventListener('click', (e) => {
    if (!(e.metaKey || e.ctrlKey) || !current) return;
    const div = e.target.closest?.('.pdf-page');
    if (!div) return;
    e.preventDefault();
    const r = div.getBoundingClientRect();
    const s = current.scale;
    onInverse(Number(div.dataset.page), (e.clientX - r.left) / s, (e.clientY - r.top) / s);
  });

  scroller.title = 'Double-click or ⌘-click to jump to LaTeX';
  pagesHost.addEventListener('dblclick', e => {
    const div = e.target.closest?.('.pdf-page');
    if (!current || !div || e.metaKey || e.ctrlKey) return;
    const r = div.getBoundingClientRect();
    onInverse(Number(div.dataset.page), (e.clientX - r.left) / current.scale, (e.clientY - r.top) / current.scale);
  });

  // Refit when the pane width changes a lot (split changed, window resized): same PDF, new scale.
  if (typeof win.ResizeObserver === 'function') {
    let refit = null;
    new win.ResizeObserver(() => {
      if (!current || !scroller.clientWidth || (Math.abs(scroller.clientWidth - current.width) < 24 && (sizing !== 'page' || Math.abs(scroller.clientHeight - current.height) < 8))) return;
      win.clearTimeout(refit);
      refit = win.setTimeout(() => { if (current) view.relayout(); }, 200);
    }).observe(scroller);
  }

  // Lay the current document out again at the fitting scale, keeping the relative scroll position.
  // Synchronous, and it does not touch `token`: a show() in flight still swaps its new PDF in afterwards.
  view.relayout = async () => {
    const state = current;
    if (!state) return;
    browsing = false;
    const anchor = currentPage();
    const fraction = (scroller.scrollTop + PAD - anchor.div.offsetTop) / anchor.viewport.height;
    const x = (scroller.scrollLeft + scroller.clientWidth / 2 - anchor.div.offsetLeft) / anchor.viewport.width;
    const first = state.pages[0].page;
    const scale = fitScale(first.getViewport({ scale: 1 }));
    const next = { loadingTask: state.loadingTask, pages: [], scale, width: scroller.clientWidth, height: scroller.clientHeight, tasks: new Set() };
    for (const p of state.pages) {
      const viewport = p.page.getViewport({ scale });
      next.pages.push({ n: p.n, page: p.page, searchText: p.searchText, viewport, div: pageDiv(p.n, viewport, scale), rendered: null });
    }
    state.dead = true;
    for (const t of state.tasks) t.cancel?.();
    current = next;
    pagesHost.replaceChildren(...next.pages.map((p) => p.div));
    const target = next.pages[anchor.n - 1];
    scroller.scrollTop = Math.max(0, target.div.offsetTop + fraction * target.viewport.height - PAD);
    scroller.scrollLeft = Math.max(0, target.div.offsetLeft + x * target.viewport.width - scroller.clientWidth / 2);
    observe(next);
    refresh();
    if (!search.hidden && matches.length) await showMatch(index);
  };

  return view;
}
