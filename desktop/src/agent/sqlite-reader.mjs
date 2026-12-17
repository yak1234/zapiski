import fs from 'node:fs';
import { DatabaseSync, constants as C } from 'node:sqlite';

let db;
try {
  const input = JSON.parse(fs.readFileSync(0,'utf8'));
  let sql = input.sql.trim();
  if (sql === '.tables') sql = "SELECT name FROM sqlite_schema WHERE type IN ('table','view') ORDER BY name";
  if (sql === '.schema') sql = 'SELECT name,sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name';
  db = new DatabaseSync(input.db, {readOnly:true, allowExtension:false});
  db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA hard_heap_limit=67108864');
  const reads = new Set([C.SQLITE_READ, C.SQLITE_SELECT, C.SQLITE_RECURSIVE]);
  const info = new Set(['table_info','table_xinfo','index_list','index_info','foreign_key_list','table_list']);
  db.setAuthorizer((action, name, arg) => {
    if (reads.has(action)) return C.SQLITE_OK;
    if (action === C.SQLITE_PRAGMA && info.has(name.toLowerCase())) return C.SQLITE_OK;
    if (action === C.SQLITE_FUNCTION && !['load_extension','readfile','writefile','fts3_tokenizer'].includes(arg.toLowerCase())) return C.SQLITE_OK;
    return C.SQLITE_DENY;
  });
  const stmt = db.prepare(sql);
  if (sql.slice(stmt.sourceSQL.length).trim()) throw Error('Use one read-only statement per query.');
  stmt.setReadBigInts(true);
  const rows = [];
  let bytes = 2;
  for (const row of stmt.iterate()) {
    const value = JSON.stringify(row, (_, v) => {
      if (typeof v === 'bigint') return Number.isSafeInteger(Number(v)) ? Number(v) : String(v);
      if (v instanceof Uint8Array) throw Error('Use hex() or length() for binary columns.');
      return v;
    });
    bytes += Buffer.byteLength(value) + 1;
    if (bytes > 2 * 1024 * 1024) throw Error('Result exceeds 2 MiB. Select fewer columns or page with LIMIT and OFFSET.');
    rows.push(value);
  }
  process.stdout.write('[' + rows.join(',') + ']');
} catch (err) {
  process.stderr.write('Read-only SQLite query failed: ' + err.message);
  process.exitCode = 1;
} finally {
  db?.close();
}
