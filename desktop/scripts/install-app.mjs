// Installs the packaged app: replaces ~/Applications/Zapiski.app with out.noindex/Zapiski-darwin-<arch>/Zapiski.app,
// then checks with Spotlight that exactly one Zapiski app exists (mdfind 'kMDItemFSName == "Zapiski*.app"c').
// out.noindex is never indexed by Spotlight (the .noindex suffix), so the build copy does not count.
// Spotlight may need a moment to index the new copy: the check retries for up to ZAPISKI_MDFIND_WAIT_S (60 s).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = import.meta.dirname;
const desktop = path.join(here, '..');
const arch = process.env.ZAPISKI_ARCH || process.arch;
const built = path.join(desktop, 'out.noindex', `Zapiski-darwin-${arch}`, 'Zapiski.app');
const target = path.join(os.homedir(), 'Applications', 'Zapiski.app');
const QUERY = 'kMDItemFSName == "Zapiski*.app"c';
const WAIT_S = Number(process.env.ZAPISKI_MDFIND_WAIT_S || 60);

function fail(msg) {
  console.error(`install-app: ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(path.join(built, 'Contents', 'Info.plist'))) fail(`no packaged app at ${built} (run electron-packager first)`);

const running = (() => {
  try { return execFileSync('pgrep', ['-f', `${target}/Contents/MacOS/`], { encoding: 'utf8' }).trim(); } catch { return ''; }
})();
if (running) fail(`${target} is running (pid ${running.split('\n').join(', ')}); quit it first`);

fs.mkdirSync(path.dirname(target), { recursive: true });
// Preserve the final basename. Spotlight can cache the staging filename after a rename.
const stageDir = fs.mkdtempSync(path.join(path.dirname(target), '.zapiski-install-'));
const staging = path.join(stageDir, path.basename(target));
// ditto keeps the bundle's symlinks, permissions and extended attributes (code signature) intact.
execFileSync('ditto', [built, staging]);
fs.rmSync(target, { recursive: true, force: true });
fs.renameSync(staging, target);
fs.rmdirSync(stageDir);
console.log(`install-app: installed ${target}`);
// Tell Spotlight and Launch Services about the new copy.
try { execFileSync('mdimport', [target]); } catch (e) { console.error(`install-app: mdimport ${target} failed: ${e.message}`); }

const find = () => execFileSync('mdfind', [QUERY], { encoding: 'utf8' }).split('\n').filter(Boolean);
const deadline = Date.now() + WAIT_S * 1000;
let found = find();
while (!(found.length === 1 && found[0] === target) && Date.now() < deadline) {
  // More than one is not a timing matter unless one of them is a just-removed copy Spotlight still lists.
  const stale = found.filter((p) => !fs.existsSync(p));
  if (found.length > 1 && !stale.length) break;
  execFileSync('sleep', ['2']);
  found = find();
}
if (found.length !== 1 || found[0] !== target) {
  fail(`mdfind '${QUERY}' must list exactly one app, ${target}; it lists ${found.length}:\n${found.join('\n') || '(none)'}`);
}
console.log(`install-app: mdfind lists exactly one app: ${found[0]}`);
