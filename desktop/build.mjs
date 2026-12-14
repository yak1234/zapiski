import fs from 'node:fs';
import { build } from 'esbuild';
import { fetchOnlyoffice } from './scripts/fetch-onlyoffice.mjs';

await build({
  entryPoints: ['editor/main.js'],
  bundle: true,
  format: 'iife',
  outfile: 'editor/dist/editor.js',
  sourcemap: true,
  logLevel: 'info',
});

// pdf.js runs its parser in a worker loaded from this local file (editor/pdfjs.js).
fs.copyFileSync('node_modules/pdfjs-dist/build/pdf.worker.min.mjs', 'editor/dist/pdf.worker.min.mjs');
console.log('  editor/dist/pdf.worker.min.mjs (copied from pdfjs-dist)');

// KaTeX's stylesheet and fonts for the agent panel's math, served from local files (the page's CSP allows no CDN).
fs.mkdirSync('editor/dist/katex', { recursive: true });
fs.copyFileSync('node_modules/katex/dist/katex.min.css', 'editor/dist/katex/katex.min.css');
fs.cpSync('node_modules/katex/dist/fonts', 'editor/dist/katex/fonts', { recursive: true });
console.log('  editor/dist/katex/ (katex.min.css and fonts, copied from katex)');

// ONLYOFFICE (Word files): the pinned offline build, fetched into vendor/onlyoffice/ when missing (checksummed).
await fetchOnlyoffice();
