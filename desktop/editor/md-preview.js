// Live preview of a Markdown tab. Rendering follows the Zapiski reader (src/zapiski/ui/reader.js): raw HTML off,
// footnotes, linkify, `dir="auto"` on every block, `data-ls` / `data-le` (1-based first and last source line) on
// every mapped block, front matter shown as written, web links open outside the window, other links never navigate.
// Pipeline choice (Task 15): the editor bundle's npm markdown-it (15.0.3, from the agent panel) plus
// markdown-it-footnote 4.0.0 pinned in package.json, not the reader's vendored UMD files, which are built for a
// <script> tag. The rules above are the reader's; markdown-it 14 -> 15 does not change them. The whole document is
// rendered on every update; nothing is cut.
import MarkdownIt from 'markdown-it';
import footnote from 'markdown-it-footnote';

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

// What a link is, as in the reader: "anchor" (#...), "external" (web), or "block" (anything else, e.g. a relative path).
function classifyHref(href) {
  const h = String(href || '').trim();
  if (h.startsWith('#')) return { kind: 'anchor', href: h };
  if (/^https?:\/\//i.test(h)) return { kind: 'external', href: h };
  if (/^www\./i.test(h)) return { kind: 'external', href: `https://${h}` };
  return { kind: 'block', href: h };
}

function createMarkdown() {
  const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
  md.use(footnote);
  const r = md.renderer.rules;

  const linkOpen = r.link_open || ((tokens, idx, opts, env, slf) => slf.renderToken(tokens, idx, opts));
  r.link_open = (tokens, idx, opts, env, slf) => {
    const t = tokens[idx];
    const c = classifyHref(t.attrGet('href'));
    if (c.kind === 'external') {
      t.attrSet('href', c.href);
      t.attrSet('target', '_blank');
      t.attrSet('rel', 'noopener noreferrer');
    } else if (c.kind === 'block') t.attrSet('data-blocked', '');
    return linkOpen(tokens, idx, opts, env, slf);
  };

  const image = r.image;
  r.image = (tokens, idx, opts, env, slf) => {
    tokens[idx].attrSet('loading', 'lazy');
    return image(tokens, idx, opts, env, slf);
  };

  // The default fence rule puts attributes on <code>; the line attributes belong on <pre>.
  const fence = r.fence;
  r.fence = (tokens, idx, opts, env, slf) => {
    const t = tokens[idx];
    const keep = t.attrs;
    const own = (t.attrs || []).filter(([k]) => k.startsWith('data-') || k === 'dir');
    t.attrs = (t.attrs || []).filter(([k]) => !(k.startsWith('data-') || k === 'dir'));
    if (!t.attrs.length) t.attrs = null;
    const html = fence(tokens, idx, opts, env, slf);
    t.attrs = keep;
    return html.replace(/^<pre/, `<pre${own.map(([k, v]) => ` ${k}="${escHtml(v)}"`).join('')}`);
  };

  const fnOpen = r.footnote_open;
  r.footnote_open = (tokens, idx, opts, env, slf) => fnOpen(tokens, idx, opts, env, slf).replace(/>$/, `${slf.renderAttrs(tokens[idx])}>`);
  const blockOpen = r.footnote_block_open;
  r.footnote_block_open = (tokens, idx, opts, env, slf) =>
    blockOpen(tokens, idx, opts, env, slf).replace('<section class="footnotes"', `<section class="footnotes"${slf.renderAttrs(tokens[idx])}`);
  return md;
}

const md = createMarkdown();

function frontMatterEnd(lines) {
  if (lines[0] !== '---') return -1;
  for (let i = 1; i < lines.length; i++) if (lines[i] === '---' || lines[i] === '...') return i;
  return -1;
}

function setLines(t, ls, le) {
  t.attrSet('data-ls', String(ls));
  t.attrSet('data-le', String(le));
  t.attrSet('dir', 'auto');
}

/**
 * Markdown text -> { html, blocks }. blocks are the top-level blocks: { kind, ls, le, ranges, index }.
 * Line numbers are 1-based, as in the editor.
 */
export function renderPreview(text) {
  const src = String(text ?? '');
  const lines = src.split('\n');
  const fmEnd = frontMatterEnd(lines);
  // Front matter lines become blank for markdown-it, so its line map still matches the file.
  const source = fmEnd >= 0 ? lines.map((l, i) => (i <= fmEnd ? '' : l)).join('\n') : src;
  const srcLines = source.split('\n');
  const env = {};
  const tokens = md.parse(source, env);
  // markdown-it's map [start, end) can include trailing blank lines (lists do); the last line is the last non-blank one.
  const lastLine = (start, end) => {
    let e = end - 1;
    while (e > start && !(srcLines[e] || '').trim()) e--;
    return e + 1;
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.nesting === -1) continue;
    if (t.type === 'footnote_open') {
      let lo = Infinity, hi = -Infinity;
      for (let j = i + 1, d = 1; j < tokens.length && d > 0; j++) {
        const u = tokens[j];
        if (u.type === 'footnote_open') d++;
        else if (u.type === 'footnote_close') d--;
        if (d > 0 && u.map) { lo = Math.min(lo, u.map[0]); hi = Math.max(hi, u.map[1]); }
      }
      if (lo !== Infinity) setLines(t, lo + 1, lastLine(lo, hi));
    } else if (t.map && t.type !== 'inline') setLines(t, t.map[0] + 1, lastLine(t.map[0], t.map[1]));
  }

  const blocks = [];
  let html = '';
  if (fmEnd >= 0) {
    blocks.push({ kind: 'frontmatter', ls: 1, le: fmEnd + 1, ranges: [[1, fmEnd + 1]] });
    html += `<pre class="frontmatter" data-ls="1" data-le="${fmEnd + 1}" dir="auto">${escHtml(lines.slice(0, fmEnd + 1).join('\n'))}</pre>\n`;
  }
  for (let i = 0; i < tokens.length;) {
    const first = tokens[i];
    let j = i, depth = 0;
    do { depth += tokens[j].nesting; j++; } while (depth > 0 && j < tokens.length);
    const b = { kind: first.type.replace(/_open$/, ''), ls: null, le: null, ranges: [] };
    if (first.type === 'footnote_block_open') {
      for (let k = i; k < j; k++) {
        const t = tokens[k];
        if (t.type === 'footnote_open' && t.attrGet('data-ls')) b.ranges.push([Number(t.attrGet('data-ls')), Number(t.attrGet('data-le'))]);
      }
      if (b.ranges.length) {
        b.ls = Math.min(...b.ranges.map((x) => x[0]));
        b.le = Math.max(...b.ranges.map((x) => x[1]));
        first.attrSet('data-ls', String(b.ls));
        first.attrSet('data-le', String(b.le));
      }
    } else if (first.map) {
      b.ls = first.map[0] + 1;
      b.le = lastLine(first.map[0], first.map[1]);
      b.ranges = [[b.ls, b.le]];
    }
    blocks.push(b);
    html += md.renderer.render(tokens.slice(i, j), md.options, env);
    i = j;
  }
  blocks.forEach((b, i) => { b.index = i; });
  return { html, blocks };
}

/** Index of the block holding source line n; a line between blocks goes to the next block, past the end to the last. */
export function blockForLine(blocks, n) {
  for (const b of blocks) if (b.ranges.some(([lo, hi]) => lo <= n && n <= hi)) return b.index;
  let next = -1, nextLine = Infinity;
  for (const b of blocks) for (const [lo] of b.ranges) if (lo > n && lo < nextLine) { next = b.index; nextLine = lo; }
  return next >= 0 ? next : blocks.length - 1;
}

/**
 * The preview pane. createMdPreview({container, onScrollLine(line)}) -> { update(text), scrollToLine(n), topLine() }.
 * onScrollLine is called with the source line at the top of the pane when the USER scrolls it.
 */
export function createMdPreview({ container, onScrollLine }) {
  let blocks = [];
  let setTop = null; // scrollTop the program last set: the scroll event it causes is not the user's

  const topLevel = () => [...container.children].filter((c) => c.hasAttribute?.('data-ls'));

  function topLine() {
    const els = topLevel();
    if (!els.length) return 1;
    const top = container.scrollTop;
    let pick = els[0];
    for (const e of els) { if (e.offsetTop <= top) pick = e; else break; }
    const ls = Number(pick.getAttribute('data-ls')), le = Number(pick.getAttribute('data-le'));
    const h = pick.offsetHeight || 1;
    const frac = Math.min(1, Math.max(0, (top - pick.offsetTop) / h));
    return Math.round(ls + frac * (le - ls));
  }

  function scrollToLine(line) {
    const els = topLevel();
    if (!els.length) return;
    // the block starting at or before the line; within it, the line's share of its height
    let pick = els[0];
    for (const e of els) { if (Number(e.getAttribute('data-ls')) <= line) pick = e; else break; }
    const ls = Number(pick.getAttribute('data-ls')), le = Number(pick.getAttribute('data-le'));
    const frac = le > ls ? Math.min(1, Math.max(0, (line - ls) / (le - ls + 1))) : 0;
    container.scrollTop = Math.round(pick.offsetTop + frac * (pick.offsetHeight || 0));
    setTop = container.scrollTop;
  }

  container.addEventListener('scroll', () => {
    if (setTop !== null && Math.abs(container.scrollTop - setTop) <= 1) return;
    setTop = null;
    onScrollLine?.(topLine());
  });

  // A link in the preview never navigates the editor window: #anchors scroll the pane, web links open outside
  // (target=_blank, the window's open handler), anything else does nothing.
  container.addEventListener('click', (e) => {
    const a = e.target.closest?.('a');
    if (!a || !container.contains(a)) return;
    const c = classifyHref(a.getAttribute('href'));
    if (c.kind === 'external') return;
    e.preventDefault();
    if (c.kind === 'anchor') {
      const id = decodeURIComponent(c.href.slice(1));
      const t = id && [...container.querySelectorAll('[id]')].find((x) => x.id === id);
      if (t) t.scrollIntoView({ block: 'start' });
    }
  });

  return {
    update(text) {
      const keep = container.scrollTop;
      const r = renderPreview(text);
      blocks = r.blocks;
      container.innerHTML = r.html; // markdown-it with html:false escapes raw HTML; the only markup is its own
      container.scrollTop = keep;
      setTop = container.scrollTop;
    },
    scrollToLine,
    topLine,
    get blocks() { return blocks; },
  };
}
