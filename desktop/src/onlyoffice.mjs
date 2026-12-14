// ONLYOFFICE in the editor window: the offline build, Zapiski's host page and plugin are served from their own
// origin, zapiski-oo://onlyoffice, never from file://. The editor page (file://) embeds the host page in an
// iframe; being another origin, that frame cannot reach window.zapiskiEditor (the preload exposes it only to the
// editor page's own frame anyway), and the two talk only by postMessage with plain data. Every response from this
// origin carries ONLYOFFICE_CSP, which allows no network: ONLYOFFICE needs eval (plugin SDK, callCommand), wasm
// (x2t, fonts), workers and blob: URLs, and gets them only here. main.js also cancels any http(s)/ws request whose
// frame is on this origin, or a blob: document of it (isBlockedRequest).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ONLYOFFICE_SCHEME = 'zapiski-oo';
export const ONLYOFFICE_HOST = 'onlyoffice';
export const ONLYOFFICE_ORIGIN = `${ONLYOFFICE_SCHEME}://${ONLYOFFICE_HOST}`;
export const HOST_PAGE_URL = `${ONLYOFFICE_ORIGIN}/host/host.html`;
export const PLUGIN_CONFIG_URL = `${ONLYOFFICE_ORIGIN}/plugin/config.json`;

const desktop = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_ROOTS = {
  vendor: path.join(desktop, 'vendor', 'onlyoffice'),
  host: path.join(desktop, 'editor', 'onlyoffice-host'),
  plugin: path.join(desktop, 'editor', 'onlyoffice-plugin'),
};

const SELF = `${ONLYOFFICE_ORIGIN}`;
export const ONLYOFFICE_CSP = [
  `default-src ${SELF} blob: data:`,
  `script-src ${SELF} blob: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'`,
  `style-src ${SELF} blob: data: 'unsafe-inline'`,
  `img-src ${SELF} blob: data:`,
  `font-src ${SELF} blob: data:`,
  `media-src ${SELF} blob: data:`,
  `connect-src ${SELF} blob: data:`,
  `worker-src ${SELF} blob:`,
  `child-src ${SELF} blob:`,
  `frame-src ${SELF} blob:`,
  "object-src 'none'",
  `base-uri ${SELF}`,
  "form-action 'none'",
  // Only the editor page (file://) may embed the host page; ONLYOFFICE's own frames nest inside it.
  `frame-ancestors file: ${SELF}`,
].join('; ');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.otf': 'font/otf', '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8', '.map': 'application/json',
  '.bin': 'application/octet-stream', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pdf': 'application/pdf', '.mp3': 'audio/mpeg', '.webp': 'image/webp',
};

export const mimeOf = (file) => MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';

/**
 * The file for a zapiski-oo:// URL, or null when it is not one of ours: /vendor/… → the offline build,
 * /host/… → editor/onlyoffice-host/, /plugin/… → editor/onlyoffice-plugin/. The editor's own sdkjs-plugins
 * lookups (…/sdkjs-plugins/…) resolve under vendor. Paths that leave their root are refused.
 */
export function resolveOnlyofficeUrl(url, roots = DEFAULT_ROOTS) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== `${ONLYOFFICE_SCHEME}:` || u.host !== ONLYOFFICE_HOST) return null;
  let parts;
  try { parts = decodeURIComponent(u.pathname).split('/').filter(Boolean); } catch { return null; }
  if (!parts.length || parts.some((p) => p === '..' || p === '.' || p.includes('\\') || p.includes('\0'))) return null;
  const root = roots[parts[0]];
  if (!root) return null;
  const file = path.join(root, ...parts.slice(1));
  const rel = path.relative(root, file);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return file;
}

/** Response for a zapiski-oo:// request: the file with its type and the CSP, 404 when missing, 403 when refused. */
export async function serveOnlyoffice(url, roots = DEFAULT_ROOTS) {
  const headers = { 'Content-Security-Policy': ONLYOFFICE_CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' };
  const file = resolveOnlyofficeUrl(url, roots);
  if (!file) return new Response(`Refused: ${url}`, { status: 403, headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' } });
  let data;
  try {
    data = await fs.promises.readFile(file);
  } catch (e) {
    const missingVendor = e.code === 'ENOENT' && file.startsWith(roots.vendor) && !fs.existsSync(path.join(roots.vendor, 'web-apps'));
    const body = missingVendor
      ? `The ONLYOFFICE offline build is missing from ${roots.vendor}. Run \`npm run build\` in desktop/ (it fetches it).`
      : `Not found: ${url} (${e.code ?? e.message})`;
    return new Response(body, { status: e.code === 'ENOENT' || e.code === 'EISDIR' ? 404 : 500, headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  return new Response(data, { status: 200, headers: { ...headers, 'Content-Type': mimeOf(file) } });
}

/**
 * True when a request must be cancelled: it leaves the machine (anything but our scheme, blob:, data:,
 * devtools:, chrome-extension:) and comes from an ONLYOFFICE frame (frameUrl or referrer on our origin).
 */
export function isBlockedRequest({ url, frameUrl = '', referrer = '' }) {
  const ours = (u) => String(u).startsWith(`${ONLYOFFICE_SCHEME}:`) || String(u).startsWith(`blob:${ONLYOFFICE_SCHEME}:`);
  const fromOO = ours(frameUrl) || ours(referrer);
  if (!fromOO) return false;
  return !/^(zapiski-oo|blob|data|devtools|chrome-extension):/i.test(String(url));
}
