// Fetches the pinned ONLYOFFICE offline build into desktop/vendor/onlyoffice/ (pins and checksums in
// vendor/onlyoffice/VERSION). Run by `npm run build` when the files are missing or the pins changed; run it alone
// with `node scripts/fetch-onlyoffice.mjs [--force]`. ZAPISKI_ONLYOFFICE_ZIP=<path> uses an already downloaded
// html.zip instead of downloading it (its sha256 is checked all the same). Any failure stops with its message.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const VENDOR = path.join(here, '..', 'vendor', 'onlyoffice');
const STAMP = '.fetched';
// Committed files that the fetch never touches.
const KEEP = new Set(['VERSION', 'LICENSE', STAMP, '.gitignore']);

/** Pins from VERSION: {bundleUrl, bundleSha256, bundleSize, bundleSubdir, pluginBase, pluginCommit, pluginFiles[{name, sha256}]}. */
export function readPins(versionText) {
  const pins = { pluginFiles: [] };
  for (const line of versionText.split('\n')) {
    const m = line.match(/^([a-z0-9-]+):\s*(.+?)\s*$/);
    if (!m) continue;
    const [, k, v] = m;
    if (k === 'bundle-url') pins.bundleUrl = v;
    else if (k === 'bundle-sha256') pins.bundleSha256 = v;
    else if (k === 'bundle-size') pins.bundleSize = Number(v);
    else if (k === 'bundle-subdir') pins.bundleSubdir = v;
    else if (k === 'plugin-sdk-commit') pins.pluginCommit = v;
    else if (k === 'plugin-sdk-base') pins.pluginBase = v;
    else if (k === 'plugin-sdk-file') {
      const [name, sha256] = v.split(/\s+/);
      pins.pluginFiles.push({ name, sha256 });
    }
  }
  for (const k of ['bundleUrl', 'bundleSha256', 'bundleSubdir', 'pluginBase', 'pluginCommit']) {
    if (!pins[k]) throw new Error(`vendor/onlyoffice/VERSION has no ${k} pin`);
  }
  if (!pins.pluginFiles.length) throw new Error('vendor/onlyoffice/VERSION has no plugin-sdk-file pins');
  return pins;
}

const stampText = (pins) => `${pins.bundleSha256}\n${pins.pluginCommit}\n${pins.pluginFiles.map((f) => `${f.name} ${f.sha256}`).join('\n')}\n`;

/** True when the fetched files match the pins (the stamp is written last, after every check passed). */
export function isFetched(vendor = VENDOR) {
  try {
    const pins = readPins(fs.readFileSync(path.join(vendor, 'VERSION'), 'utf8'));
    return fs.readFileSync(path.join(vendor, STAMP), 'utf8') === stampText(pins)
      && fs.existsSync(path.join(vendor, 'web-apps', 'apps', 'api', 'documents', 'api.js'))
      && fs.existsSync(path.join(vendor, 'sdkjs', 'common', 'wasm', 'x2t', 'x2t.wasm'))
      && pins.pluginFiles.every((f) => fs.existsSync(path.join(vendor, 'sdkjs-plugins', 'v1', f.name)));
  } catch {
    return false;
  }
}

async function sha256File(file) {
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), h);
  return h.digest('hex');
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`Downloading ${url} failed: HTTP ${res.status} ${res.statusText}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(dest));
}

function checkSha(file, got, want, what) {
  if (got !== want) throw new Error(`${what} has sha256 ${got}, but vendor/onlyoffice/VERSION pins ${want}. File: ${file}`);
}

export async function fetchOnlyoffice({ vendor = VENDOR, force = false, log = console.log } = {}) {
  if (!force && isFetched(vendor)) { log('  vendor/onlyoffice/ is up to date'); return; }
  const pins = readPins(fs.readFileSync(path.join(vendor, 'VERSION'), 'utf8'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zapiski-onlyoffice-'));
  try {
    let zip = process.env.ZAPISKI_ONLYOFFICE_ZIP;
    if (zip) log(`  using ${zip} (ZAPISKI_ONLYOFFICE_ZIP)`);
    else {
      zip = path.join(tmp, 'html.zip');
      log(`  downloading ${pins.bundleUrl} (${pins.bundleSize ? `${(pins.bundleSize / 1e6).toFixed(0)} MB` : 'size unknown'})`);
      await download(pins.bundleUrl, zip);
    }
    checkSha(zip, await sha256File(zip), pins.bundleSha256, 'The ONLYOFFICE bundle');

    const sdkDir = path.join(tmp, 'sdkjs-plugins', 'v1');
    fs.mkdirSync(sdkDir, { recursive: true });
    for (const f of pins.pluginFiles) {
      const dest = path.join(sdkDir, f.name);
      log(`  downloading ${pins.pluginBase}${f.name}`);
      await download(pins.pluginBase + f.name, dest);
      checkSha(dest, await sha256File(dest), f.sha256, `The plugin SDK file ${f.name}`);
    }

    log('  extracting');
    const out = path.join(tmp, 'x');
    fs.mkdirSync(out);
    try {
      execFileSync('unzip', ['-q', zip, `${pins.bundleSubdir}/*`, '-d', out], { stdio: ['ignore', 'inherit', 'inherit'] });
    } catch (e) {
      throw new Error(`unzip failed (${e.message}). unzip must be on PATH to extract ${zip}.`);
    }
    const src = path.join(out, ...pins.bundleSubdir.split('/'));
    if (!fs.existsSync(path.join(src, 'web-apps', 'apps', 'api', 'documents', 'api.js'))) {
      throw new Error(`The bundle has no ${pins.bundleSubdir}/web-apps/apps/api/documents/api.js; the pins in VERSION do not match its layout.`);
    }

    // Replace everything fetched before (committed files stay), then move the new tree in.
    fs.mkdirSync(vendor, { recursive: true });
    for (const name of fs.readdirSync(vendor)) {
      if (!KEEP.has(name)) fs.rmSync(path.join(vendor, name), { recursive: true, force: true });
    }
    fs.rmSync(path.join(vendor, STAMP), { force: true });
    for (const name of fs.readdirSync(src)) fs.renameSync(path.join(src, name), path.join(vendor, name));
    fs.renameSync(path.join(tmp, 'sdkjs-plugins'), path.join(vendor, 'sdkjs-plugins'));
    fs.writeFileSync(path.join(vendor, STAMP), stampText(pins));
    log('  vendor/onlyoffice/ fetched');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fetchOnlyoffice({ force: process.argv.includes('--force') }).catch((e) => {
    console.error(`fetch-onlyoffice: ${e.message}`);
    process.exit(1);
  });
}
