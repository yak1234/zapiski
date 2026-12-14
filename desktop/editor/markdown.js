// Markdown of an agent reply to safe HTML. The reply is untrusted (a passage from the library can inject text into
// it), so: math is pulled out first, markdown-it renders with raw HTML off, DOMPurify sanitises with an allow list,
// and KaTeX output is put back into text nodes only (KaTeX runs last because its markup carries style attributes
// the sanitiser would strip; it is made by KaTeX from the TeX, never from the reply's HTML). Behaviour follows the
// ayakaleaf-pi panel (pi-panel/markdown.tsx). KaTeX's CSS and fonts are local files (build.mjs copies them).
import DOMPurify from 'dompurify';
import katex from 'katex';
import MarkdownIt from 'markdown-it';

const md = new MarkdownIt({ html: false, linkify: true, breaks: false });

const ALLOWED_TAGS = [
  'a', 'p', 'br', 'hr', 'strong', 'em', 'b', 'i', 'u', 's', 'del', 'sub', 'sup', 'code', 'pre', 'kbd',
  'blockquote', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'span', 'div',
];
const ALLOWED_ATTR = ['href', 'title', 'align', 'start'];
const ALLOWED_URI = /^(?:https?:|mailto:|#)/i; // no javascript:, data:, file: or relative links

let purifier = null;
function getPurifier() {
  if (!purifier) purifier = DOMPurify(window);
  return purifier;
}

// Math outside code becomes placeholders markdown-it leaves alone (letters and digits only).
function extractMath(source, nonce) {
  const spans = [];
  const put = (tex, display) => { spans.push({ tex, display }); return `zkmath${nonce}x${spans.length - 1}z`; };
  // odd pieces are code: fenced blocks (an unclosed one too, while streaming) and inline code
  const pieces = source.split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g);
  const text = pieces.map((piece, i) => {
    if (i % 2 === 1) return piece;
    return piece
      .replace(/\$\$([\s\S]+?)\$\$/g, (_m, tex) => put(tex, true))
      .replace(/\\\[([\s\S]+?)\\\]/g, (_m, tex) => put(tex, true))
      .replace(/\\\(([^\n]+?)\\\)/g, (_m, tex) => put(tex, false))
      // $5 and $10 is money: the opening $ needs a non-space after it, the closing one a non-space before it and
      // no digit after it
      .replace(/(?<![\\$])\$(?![\s$])([^$\n]+?)(?<![\s\\])\$(?![\d$])/g, (_m, tex) => put(tex, false));
  }).join('');
  return { text, spans };
}

function renderMath({ tex, display }) {
  // throwOnError false: bad TeX is shown in red by KaTeX itself, with the source, rather than dropped.
  return katex.renderToString(tex, { displayMode: display, throwOnError: false, trust: false, strict: 'ignore', output: 'htmlAndMathml' });
}

function restoreMath(root, spans, nonce) {
  if (!spans.length) return;
  const placeholder = new RegExp(`zkmath${nonce}x(\\d+)z`, 'g');
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  const texts = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) texts.push(n);
  for (const node of texts) {
    const value = node.nodeValue ?? '';
    if (!value.includes(`zkmath${nonce}`)) continue;
    const out = doc.createDocumentFragment();
    let last = 0;
    for (const m of value.matchAll(placeholder)) {
      const span = spans[Number(m[1])];
      out.append(value.slice(last, m.index));
      if (span) {
        const holder = doc.createElement('template');
        holder.innerHTML = renderMath(span);
        out.append(holder.content);
      } else out.append(m[0]);
      last = m.index + m[0].length;
    }
    out.append(value.slice(last));
    node.replaceWith(out);
  }
}

/** Markdown → a DocumentFragment of sanitised HTML with KaTeX math. */
export function renderMarkdown(source) {
  const nonce = Math.random().toString(36).slice(2, 8).replace(/[^a-z0-9]/g, 'q');
  const { text, spans } = extractMath(String(source ?? ''), nonce);
  const html = md.render(text);
  const fragment = getPurifier().sanitize(html, {
    ALLOWED_TAGS, ALLOWED_ATTR, ALLOWED_URI_REGEXP: ALLOWED_URI,
    ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true,
  });
  restoreMath(fragment, spans, nonce);
  return fragment;
}
