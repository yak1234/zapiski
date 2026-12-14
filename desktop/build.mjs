import fs from 'node:fs';
import { build } from 'esbuild';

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
