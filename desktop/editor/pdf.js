// PDF pane of the editor window: every page of the compiled PDF with pdf.js (canvas + text layer), pages
// rendered as they come into view (all of them laid out, none dropped). A recompile swaps the document in
// place and keeps the scroll position; the newest PDF wins when two load at once. ⌘-click asks SyncTeX for the
// source line (onInverse); reveal() scrolls to a SyncTeX box and flashes it.
// pdf.js is passed in (pdfjs.js sets up its worker; tests pass a fake).

const PAD = 16; // px around the pages
const FLASH_MS = 1600;

export function createPdfView({ container, pdfjs, onInverse = () => {} }) {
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
  container.replaceChildren(toolbar, scroller);

  let token = 0; // newest show()
  let current = null; // { pdf, pages: [{div, page, viewport, rendered}], scale, width }
  let observer = null;

  function fitScale(viewport1) {
    const w = scroller.clientWidth;
    if (!w) return 1; // not laid out (hidden pane): natural size
    return Math.max(0.25, (w - 2 * PAD) / viewport1.width);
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
      const ratio = win.devicePixelRatio || 1;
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
        if (mine !== token) return false;
        throw e;
      }
      if (mine !== token) { pdf.destroy(); return false; }
      let state;
      try {
        const first = await pdf.getPage(1);
        const scale = fitScale(first.getViewport({ scale: 1 }));
        state = { pdf, pages: [], scale, width: scroller.clientWidth, tasks: new Set() };
        for (let n = 1; n <= pdf.numPages; n++) {
          const page = n === 1 ? first : await pdf.getPage(n);
          if (mine !== token) { state.dead = true; pdf.destroy(); return false; }
          const viewport = page.getViewport({ scale });
          state.pages.push({ n, page, viewport, div: pageDiv(n, viewport, scale), rendered: null });
        }
      } catch (e) {
        // A page pdf.js cannot read: close this document, keep what is shown.
        if (state) state.dead = true;
        pdf.destroy();
        if (mine !== token) return false;
        throw e;
      }
      // Draw the pages that will be in view before swapping, so the pane does not flash blank.
      const wanted = visiblePages().filter((n) => n <= state.pages.length);
      const host = el('div', 'pdf-pages');
      host.append(...state.pages.map((p) => p.div));
      await Promise.all(wanted.map((n) => renderPage(state, state.pages[n - 1])));
      if (mine !== token) { state.dead = true; pdf.destroy(); return false; }

      const { scrollTop, scrollLeft } = scroller;
      const old = current;
      current = state;
      pagesHost.replaceChildren(...host.childNodes);
      empty.hidden = true;
      scroller.scrollTop = scrollTop;
      scroller.scrollLeft = scrollLeft;
      observe(state);
      if (old) { old.dead = true; for (const t of old.tasks) t.cancel?.(); old.pdf.destroy(); }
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
    async reveal(box) {
      if (!current) throw new Error('No PDF shown: compile first.');
      const entry = current.pages[box.page - 1];
      if (!entry) throw new Error(`SyncTeX pointed to page ${box.page}, but the PDF has ${current.pages.length} pages.`);
      const s = current.scale;
      const h = box.h > 0 ? box.h : 12;
      const pageW = entry.viewport.width / s;
      const w = box.w > 0 ? box.w : Math.max(40, pageW - 2 * box.x);
      const top = (box.y - h) * s;
      scroller.scrollTop = Math.max(0, entry.div.offsetTop + top - (scroller.clientHeight || 0) / 3);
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
      observer?.disconnect();
      if (current) current.pdf.destroy();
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

  // Refit when the pane width changes a lot (split changed, window resized): same PDF, new scale.
  if (typeof win.ResizeObserver === 'function') {
    let refit = null;
    new win.ResizeObserver(() => {
      if (!current || !scroller.clientWidth || Math.abs(scroller.clientWidth - current.width) < 24) return;
      win.clearTimeout(refit);
      refit = win.setTimeout(() => { if (current) view.relayout(); }, 200);
    }).observe(scroller);
  }

  // Lay the current document out again at the fitting scale, keeping the relative scroll position.
  // Synchronous, and it does not touch `token`: a show() in flight still swaps its new PDF in afterwards.
  view.relayout = async () => {
    const state = current;
    if (!state) return;
    const ratio = scroller.scrollHeight ? scroller.scrollTop / scroller.scrollHeight : 0;
    const first = state.pages[0].page;
    const scale = fitScale(first.getViewport({ scale: 1 }));
    const next = { pdf: state.pdf, pages: [], scale, width: scroller.clientWidth, tasks: new Set() };
    for (const p of state.pages) {
      const viewport = p.page.getViewport({ scale });
      next.pages.push({ n: p.n, page: p.page, viewport, div: pageDiv(p.n, viewport, scale), rendered: null });
    }
    state.dead = true;
    for (const t of state.tasks) t.cancel?.();
    current = next;
    pagesHost.replaceChildren(...next.pages.map((p) => p.div));
    scroller.scrollTop = ratio * scroller.scrollHeight;
    observe(next);
  };

  return view;
}
