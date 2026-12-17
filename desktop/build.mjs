// Builds the editor bundle and copies its runtime files. Paths are relative to this file, so it runs from any cwd.
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { fetchOnlyoffice } from './scripts/fetch-onlyoffice.mjs';

const here = import.meta.dirname;
const p = (...parts) => path.join(here, ...parts);

await build({
  entryPoints: [p('editor', 'main.js')],
  bundle: true,
  format: 'iife',
  outfile: p('editor', 'dist', 'editor.js'),
  sourcemap: true,
  logLevel: 'info',
  absWorkingDir: here,
});

fs.copyFileSync(p('..','src','zapiski','ui','appearance.css'), p('editor','dist','appearance.css'));

// pdf.js runs its parser in a worker loaded from this local file (editor/pdfjs.js).
fs.copyFileSync(p('node_modules', 'pdfjs-dist', 'build', 'pdf.worker.min.mjs'), p('editor', 'dist', 'pdf.worker.min.mjs'));
console.log('  editor/dist/pdf.worker.min.mjs (copied from pdfjs-dist)');

// KaTeX's stylesheet and fonts for the agent panel's math, served from local files (the page's CSP allows no CDN).
fs.mkdirSync(p('editor', 'dist', 'katex'), { recursive: true });
fs.copyFileSync(p('node_modules', 'katex', 'dist', 'katex.min.css'), p('editor', 'dist', 'katex', 'katex.min.css'));
fs.cpSync(p('node_modules', 'katex', 'dist', 'fonts'), p('editor', 'dist', 'katex', 'fonts'), { recursive: true });
console.log('  editor/dist/katex/ (katex.min.css and fonts, copied from katex)');

// ONLYOFFICE (Word files): the pinned offline build, fetched into vendor/onlyoffice/ when missing (checksummed).
await fetchOnlyoffice();
