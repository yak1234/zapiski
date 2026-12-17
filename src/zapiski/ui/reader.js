"use strict";
// Zapiski reader: renders a document's Markdown with markdown-it and keeps the source line numbers.
// Every rendered block carries data-ls / data-le (1-based first and last source line, the API's numbering),
// so a line number can be turned into the block that holds it. Works in the page (window.ZapiskiReader)
// and in node (module.exports), where the tests run it.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ZapiskiReader = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);
  // Table parts get line attributes (for jumping) but no gutter number of their own.
  const NO_GUTTER = new Set(["thead_open", "tbody_open", "tr_open"]);

  // What a click on a link in the rendered text should do: "anchor" (#…, handled in the page),
  // "external" (web link, `www.…` made https), or "block" (anything else, e.g. a relative path: it must
  // never navigate the app window).
  function classifyHref(href) {
    const h = String(href || "").trim();
    if (h.startsWith("#")) return { kind: "anchor", href: h };
    if (/^https?:\/\//i.test(h)) return { kind: "external", href: h };
    if (/^www\./i.test(h)) return { kind: "external", href: "https://" + h };
    return { kind: "block", href: h };
  }

  // Readwise sometimes puts each cell separator on its own line. Only accept
  // complete rows with a Markdown divider, retaining their original line map.
  function stackedTable(state, start, end, silent) {
    const line = i => state.src.slice(state.bMarks[i], state.eMarks[i]).trim();
    if (line(start) !== "|" || state.level !== 0) return false;
    let divider = start + 1;
    while (divider < end && line(divider) && !/^\|(?:\s*:?-+:?\s*\|){2,}$/.test(line(divider))) divider++;
    if (divider >= end || !line(divider)) return false;
    const width = line(divider).split("|").length - 2;
    let i = start;
    const rows = [];
    while (i < end && line(i) === "|") {
      const begin = i++;
      const cells = [];
      for (let c = 0; c < width; c++) {
        const parts = [];
        while (i < end && line(i) !== "|") {
          if (i === divider || i - begin > 200) return false;
          parts.push(line(i++));
        }
        if (i >= end) return false;
        cells.push(parts.join(" ").trim());
        i++;
      }
      rows.push({ cells, map: [begin, i] });
      if (rows.length === 1) {
        if (i !== divider) return false;
        i++;
      }
    }
    if (rows.length < 2) return false;
    if (silent) return true;
    state.push("table_open", "table", 1).map = [start, i];
    state.push("tbody_open", "tbody", 1);
    for (const row of rows) {
      state.push("tr_open", "tr", 1).map = row.map;
      for (const cell of row.cells) {
        state.push("td_open", "td", 1).attrSet("dir", "auto");
        const token = state.push("inline", "", 0);
        token.content = cell;
        token.children = [];
        state.push("td_close", "td", -1);
      }
      state.push("tr_close", "tr", -1);
    }
    state.push("tbody_close", "tbody", -1);
    state.push("table_close", "table", -1);
    state.line = i;
    return true;
  }

  function createMarkdown(markdownit, footnote) {
    const md = markdownit({ html: false, linkify: true, typographer: false });
    md.block.ruler.before("paragraph", "stacked_table", stackedTable);
    if (footnote) md.use(footnote);
    const r = md.renderer.rules;

    // Links to the web open in the system browser (the desktop app routes target=_blank there).
    const linkOpen = r.link_open || ((tokens, idx, opts, env, slf) => slf.renderToken(tokens, idx, opts));
    r.link_open = (tokens, idx, opts, env, slf) => {
      const t = tokens[idx];
      const c = classifyHref(t.attrGet("href"));
      if (c.kind === "external") {
        t.attrSet("href", c.href);
        t.attrSet("target", "_blank");
        t.attrSet("rel", "noopener noreferrer");
      }
      return linkOpen(tokens, idx, opts, env, slf);
    };

    const image = r.image;
    r.image = (tokens, idx, opts, env, slf) => {
      tokens[idx].attrSet("loading", "lazy");
      return image(tokens, idx, opts, env, slf);
    };

    // The default fence rule puts attributes on <code>; the line attributes belong on <pre>.
    const fence = r.fence;
    r.fence = (tokens, idx, opts, env, slf) => {
      const t = tokens[idx];
      const keep = t.attrs, own = (t.attrs || []).filter(([k]) => k.startsWith("data-") || k === "dir");
      t.attrs = (t.attrs || []).filter(([k]) => !(k.startsWith("data-") || k === "dir"));
      if (!t.attrs.length) t.attrs = null;
      const html = fence(tokens, idx, opts, env, slf);
      t.attrs = keep;
      const attrs = own.map(([k, v]) => ` ${k}="${escHtml(v)}"`).join("");
      return html.replace(/^<pre/, `<pre${attrs}`);
    };

    if (r.footnote_open) {
      const fnOpen = r.footnote_open;
      r.footnote_open = (tokens, idx, opts, env, slf) => fnOpen(tokens, idx, opts, env, slf).replace(/>$/, `${slf.renderAttrs(tokens[idx])}>`);
      const blockOpen = r.footnote_block_open;
      r.footnote_block_open = (tokens, idx, opts, env, slf) =>
        blockOpen(tokens, idx, opts, env, slf).replace('<section class="footnotes"', `<section class="footnotes"${slf.renderAttrs(tokens[idx])}`);
    }
    return md;
  }

  // YAML front matter at the top of the file: shown as written, not parsed as Markdown.
  function frontMatterEnd(lines) {
    if (lines[0] !== "---") return -1;
    for (let i = 1; i < lines.length; i++) if (lines[i] === "---" || lines[i] === "...") return i;
    return -1;
  }

  function setLines(t, ls, le) {
    t.attrSet("data-ls", String(ls));
    t.attrSet("data-le", String(le));
    t.attrSet("dir", "auto");
  }

  // Parse the whole text once; split the token stream into top-level blocks with their source line ranges.
  // `firstLine` is the source line number of the text's first line.
  function parseBlocks(md, text, firstLine = 1) {
    const lines = text.split("\n");
    const fmEnd = firstLine === 1 ? frontMatterEnd(lines) : -1;
    // Front matter lines become blank for markdown-it, so its line map still matches the file.
    const source = fmEnd >= 0 ? lines.map((l, i) => (i <= fmEnd ? "" : l)).join("\n") : text;
    const env = {};
    const tokens = md.parse(source, env);
    const off = firstLine;
    // markdown-it's map [start, end) can include trailing blank lines (lists do); the last line is the last non-blank one.
    const srcLines = fmEnd >= 0 ? source.split("\n") : lines;
    const lastLine = (start, end) => {
      let e = end - 1;
      while (e > start && !(srcLines[e] || "").trim()) e--;
      return e + off;
    };

    // Line attributes on every mapped block token; a gutter mark where a block starts a new line.
    const stack = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.nesting === -1) { stack.pop(); continue; }
      let ls = null;
      if (t.type === "footnote_open") {
        let lo = Infinity, hi = -Infinity;
        for (let j = i + 1, d = 1; j < tokens.length && d > 0; j++) {
          const u = tokens[j];
          if (u.type === "footnote_open") d++;
          else if (u.type === "footnote_close") d--;
          if (d > 0 && u.map) { lo = Math.min(lo, u.map[0]); hi = Math.max(hi, u.map[1]); }
        }
        if (lo !== Infinity) { ls = lo + off; setLines(t, ls, lastLine(lo, hi)); }
      } else if (t.map && t.type !== "inline") {
        ls = t.map[0] + off;
        setLines(t, ls, lastLine(t.map[0], t.map[1]));
      }
      if (ls !== null && !NO_GUTTER.has(t.type)) {
        const parent = [...stack].reverse().find((x) => x !== null);
        if (parent === undefined || parent !== ls) t.attrSet("data-g", "");
      }
      if (t.nesting === 1) stack.push(ls);
    }

    const blocks = [];
    if (fmEnd >= 0) blocks.push({ kind: "frontmatter", ls: off, le: off + fmEnd, ranges: [[off, off + fmEnd]], start: -1, end: -1 });
    for (let i = 0; i < tokens.length; ) {
      const first = tokens[i];
      let j = i, depth = 0;
      do { depth += tokens[j].nesting; j++; } while (depth > 0 && j < tokens.length);
      const b = { kind: first.type.replace(/_open$/, ""), start: i, end: j, ls: null, le: null, ranges: [] };
      if (first.type === "footnote_block_open") {
        for (let k = i; k < j; k++) {
          const t = tokens[k];
          if (t.type === "footnote_open" && t.attrGet("data-ls")) b.ranges.push([Number(t.attrGet("data-ls")), Number(t.attrGet("data-le"))]);
        }
        if (b.ranges.length) {
          b.ls = Math.min(...b.ranges.map((x) => x[0]));
          b.le = Math.max(...b.ranges.map((x) => x[1]));
        }
      } else if (first.map) {
        b.ls = first.map[0] + off;
        b.le = lastLine(first.map[0], first.map[1]);
        b.ranges = [[b.ls, b.le]];
      }
      blocks.push(b);
      i = j;
    }
    blocks.forEach((b, i) => {
      b.index = i;
      if (b.start >= 0) tokens[b.start].attrSet("data-b", String(i));
    });
    return { blocks, tokens, env, lines, fmEnd };
  }

  // HTML for blocks [from, to).
  function renderBlocks(md, parsed, from, to) {
    let html = "";
    for (let i = from; i < to; i++) {
      const b = parsed.blocks[i];
      if (b.kind === "frontmatter") {
        const raw = parsed.lines.slice(0, parsed.fmEnd + 1).join("\n");
        html += `<pre class="frontmatter" data-b="${i}" data-ls="${b.ls}" data-le="${b.le}" data-g="" dir="auto">${escHtml(raw)}</pre>\n`;
      } else {
        html += md.renderer.render(parsed.tokens.slice(b.start, b.end), md.options, parsed.env);
      }
    }
    return html;
  }

  // Index of the block holding source line n; a line between blocks goes to the next block, past the end to the last.
  function blockForLine(blocks, n) {
    for (const b of blocks) if (b.ranges.some(([lo, hi]) => lo <= n && n <= hi)) return b.index;
    let next = -1, nextLine = Infinity;
    for (const b of blocks) for (const [lo] of b.ranges) if (lo > n && lo < nextLine) { next = b.index; nextLine = lo; }
    return next >= 0 ? next : blocks.length - 1;
  }

  // Deepest rendered elements under `roots` whose lines overlap [lo, hi] (the target to highlight).
  function targetsIn(roots, lo, hi) {
    const cands = [];
    for (const r of roots) {
      for (const el of [r, ...r.querySelectorAll("[data-ls]")]) {
        if (!el.hasAttribute || !el.hasAttribute("data-ls")) continue;
        const ls = Number(el.getAttribute("data-ls")), le = Number(el.getAttribute("data-le"));
        if (ls <= hi && lo <= le) cands.push(el);
      }
    }
    return cands.filter((el, i) => !(cands[i + 1] && el.contains(cands[i + 1]) && el !== cands[i + 1]));
  }

  return { classifyHref, createMarkdown, parseBlocks, renderBlocks, blockForLine, targetsIn };
});
