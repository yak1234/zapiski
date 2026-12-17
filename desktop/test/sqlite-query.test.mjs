import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { querySQLite } from '../src/agent/sqlite-query.mjs';

test('SQLite reads schema and data, rejects writes, other files and additional statements', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'wiki-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const root = path.join(tmp,'folder');
  fs.mkdirSync(root);
  const db = new DatabaseSync(path.join(root,'wiki.db'));
  db.exec('CREATE TABLE wiki_pages(id INTEGER); INSERT INTO wiki_pages VALUES(42)');
  db.close();
  fs.symlinkSync(tmp,path.join(root,'outside'));
  const query = sql => querySQLite(root,'wiki.db',sql);
  assert.match(await query('.tables'),/wiki_pages/);
  assert.match(await query('.schema'),/CREATE TABLE/);
  assert.match(await query('pragma table_info(wiki_pages)'),/INTEGER/);
  for (const sql of ['DROP TABLE wiki_pages','PRAGMA writable_schema=ON','SELECT 1; SELECT 2',
    "ATTACH 'other.db' AS other","SELECT load_extension('missing')","VACUUM INTO 'other.db'",
    'WITH ids AS (SELECT 42) DELETE FROM wiki_pages']) await assert.rejects(query(sql));
  await assert.rejects(querySQLite(root,'outside/other.db','select 1'));
  await assert.rejects(querySQLite(root,'missing.db','select 1'));
  assert.equal(await query('SELECT id FROM wiki_pages'),'[{"id":42}]');
});
