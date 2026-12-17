import { test, expect, _electron } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { desktop, testState, tmpDir } from './helpers.mjs';

test('library → Write → new documents → library', async () => {
  const dir = tmpDir('zapiski-navigation-');
  const folder = path.join(dir, 'Manuscript');
  fs.mkdirSync(folder);
  const executablePath = process.env.ZAPISKI_APP_EXECUTABLE;
  const app = await _electron.launch({
    executablePath, args: executablePath ? [] : [desktop], cwd: desktop,
    env: { ...process.env, ...testState(dir), ZAPISKI_HIDDEN: '1', ZAPISKI_USER_DATA: path.join(dir, 'profile') },
  });
  try {
    const reader = await app.firstWindow();
    await reader.locator('#find-doc').click();
    await expect(reader.locator('#s-query')).toBeFocused();
    await reader.locator('[data-view=collections]').click();
    await expect(reader.locator('#a-form')).toBeVisible();
    await app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] });
    }, folder);
    const next = app.context().waitForEvent('page');
    await reader.locator('nav [data-write]').click();
    const editor = await next;
    await expect(editor.locator('#folder-name')).toHaveText('Manuscript');
    for (const format of ['tex', 'md', 'docx']) {
      if (format === 'tex') await editor.locator('[data-new=tex]').click();
      else await editor.locator('#new-document').click();
      await editor.locator('#create-name').fill('Draft');
      await editor.locator('#create-format').selectOption(format);
      await editor.locator('#create-form button[type=submit]').click();
      await expect(editor.locator('.tab.on .tab-name')).toHaveText('Draft.' + format);
      expect(fs.existsSync(path.join(folder, 'Draft.' + format))).toBe(true);
    }
    await editor.locator('#new-document').click();
    await editor.locator('#create-name').fill('Draft');
    await editor.locator('#create-form button[type=submit]').click();
    await expect(editor.locator('#create-error')).toContainText('already exists');
    await editor.locator('#create-cancel').click();
    await editor.locator('[data-view=collections]').click();
    await expect(reader.locator('#view-collections')).toBeVisible();
    await expect(editor.locator('html')).toHaveJSProperty('inert',true);
    await expect(reader.locator('html')).toHaveJSProperty('inert',false);
    await reader.locator('[data-view=reader]').click();
    await reader.locator('#recent-projects button').filter({ hasText: 'Manuscript' }).click();
    await expect(editor.locator('html')).toHaveJSProperty('inert',false);
    await expect(reader.locator('html')).toHaveJSProperty('inert',true);
    await expect(editor.locator('.tab.on .tab-name')).toHaveText('Draft.docx');
    await expect(editor.locator('.tab')).toHaveCount(3);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
  } finally {
    await app.close();
  }
});

test('Corpus Presse stays separate across Reader, Search, NLP and Write', async () => {
  test.skip(!fs.existsSync(process.env.ZAPISKI_PRESS_PATH || path.join(process.env.HOME, 'Documents/corpus-presse-nlp/corpus.lancedb')), 'Local press archive unavailable');
  const dir = tmpDir('zapiski-corpus-');
  const folder = path.join(dir, 'Draft');
  fs.mkdirSync(folder);
  const executablePath = process.env.ZAPISKI_APP_EXECUTABLE;
  const app = await _electron.launch({
    executablePath, args: executablePath ? [] : [desktop], cwd: desktop,
    env: { ...process.env, ...testState(dir), ZAPISKI_HIDDEN: '1', ZAPISKI_USER_DATA: path.join(dir, 'profile') },
  });
  try {
    const reader = await app.firstWindow();
    await reader.locator('#corpus-list [data-key="press"]').click();
    await reader.locator('#press-form [name=newspaper]').selectOption('echo_alger');
    await reader.locator('#press-form [name=language]').selectOption('fr');
    await reader.locator('#press-form [name=q]').fill('Algérie');
    await reader.locator('#press-form [name=q]').press('Enter');
    await expect(reader.locator('#press-count')).toContainText('articles', { timeout: 20000 });
    await expect(reader.locator('#scope')).toHaveValue('press');
    await reader.locator('#analyze-corpus').click();
    await expect(reader.locator('#n-source')).toHaveValue('press');
    await expect(reader.locator('#n-filters [name=newspaper]')).toHaveValue('echo_alger');
    await expect(reader.locator('#n-filters [name=q]')).toHaveValue('Algérie');
    await expect(reader.locator('#n-list input').first()).toBeVisible();
    await expect(reader.locator('#n-all')).not.toBeChecked();
    const { corpusTools } = await import('../../src/agent/tools-corpus.mjs');
    const tools = corpusTools({ baseUrl: new URL(reader.url()).origin, getCorpus: () => ({ key: 'press' }) });
    const run = async (name, args) => JSON.parse((await tools.find(t => t.name === name).execute('test', args)).content[0].text);
    const filters = { newspaper: 'echo_alger', language: 'fr', q: 'Algérie' };
    const counts = await run('corpus_summary', { ...filters, group: 'year' });
    const page = await run('corpus_search', filters);
    expect(page.total).toBe(counts.matches);
    expect(counts.groups.reduce((n, r) => n + r.records, 0)).toBe(counts.records);
    const id = page.items[0].id;
    const record = await run('corpus_get', { id });
    expect(record.reference).toBe('corpus:press:' + id);
    expect(record.text.length).toBeGreaterThan(0);
    await app.evaluate(({ dialog }, f) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [f] });
    }, folder);
    const next = app.context().waitForEvent('page');
    await reader.locator('nav [data-write]').click();
    const editor = await next;
    await expect(editor.locator('#agent-source')).toHaveValue('');
    await editor.locator('#agent-source').selectOption('press', { timeout: 10000 });
    await expect(editor.locator('#agent-source')).toHaveValue('press');
  } finally { await app.close(); }
});
