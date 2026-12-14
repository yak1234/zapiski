import { build } from 'esbuild';

await build({
  entryPoints: ['editor/main.js'],
  bundle: true,
  format: 'iife',
  outfile: 'editor/dist/editor.js',
  sourcemap: true,
  logLevel: 'info',
});
