// Execute SQLite reads off the Electron main thread, with a hard deadline.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Type } from 'typebox';

const runner = fileURLToPath(new URL('./sqlite-reader.mjs', import.meta.url));

export async function querySQLite(folder, file, sql) {
  const root = fs.realpathSync.native(folder);
  const db = fs.realpathSync.native(path.resolve(root, file));
  const rel = path.relative(root, db);
  if (rel.split(path.sep).some(p => p === '..' || p.toLowerCase() === '.git') ||
      path.isAbsolute(rel) || !fs.statSync(db).isFile()) throw Error('Choose a database inside this writing folder.');
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [runner], {
      env: { ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' },
      timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.killed) return reject(Error('Query exceeded 10 seconds. Narrow the query.'));
      reject(Error(stderr.trim() || err.message));
    });
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify({db, sql}));
  });
}

export function sqliteTool({ folder }) {
  return {
    name: 'sqlite_query', label: 'Query SQLite',
    description: 'Read a SQLite database inside the writing folder, including .repowise/wiki.db. Use one SELECT, WITH, PRAGMA table_info(name), .tables or .schema. Returns JSON. Use LIMIT and OFFSET for large results.',
    parameters: Type.Object({path: Type.String(), sql: Type.String()}),
    async execute(_id, {path, sql}) {
      const text = await querySQLite(folder, path, sql);
      return {content:[{type:'text',text}], details:{}};
    },
  };
}
