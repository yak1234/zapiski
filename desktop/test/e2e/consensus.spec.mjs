import { test, expect, _electron } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { desktop, testState, tmpDir } from './helpers.mjs';

test('Consensus DOI → full Markdown → indexed reader in an isolated library', async () => {
  test.skip(process.env.ZAPISKI_CONSENSUS_LIVE !== '1', 'Requires a paid Consensus account and uses plan credits');
  const tmp = tmpDir('zapiski-consensus-');
  const folder = path.join(tmp, 'lit');
  fs.mkdirSync(folder);
  const env = { ...process.env, ...testState(tmp), ZAPISKI_HIDDEN: '1', ZAPISKI_USER_DATA: path.join(tmp, 'profile') };
  delete env.ZAPISKI_SERVE_CONFIG_DIR;
  delete env.ZAPISKI_SERVE_CACHE_DIR;
  execFileSync('zapiski', ['collection', 'add', folder, '--name', 'testlit'], { env, cwd: tmp });
  const executablePath = process.env.ZAPISKI_APP_EXECUTABLE;
  const app = await _electron.launch({ executablePath, args: executablePath ? [] : [desktop], cwd: desktop, env });
  try {
    const win = await app.firstWindow();
    await win.locator('#col-list .col-item').waitFor({timeout:15000});
    await win.locator('.side [data-consensus]').click();
    await win.selectOption('#con-mode', 'doi');
    await win.fill('#con-query', '10.48550/arxiv.1706.03762');
    await win.click('#con-import');
    await expect(win.locator('#con-import')).toHaveText('Import full text');
    await win.waitForFunction(() => !document.querySelector('#con-mode').disabled, null, {timeout:90000});
    const message = await win.locator('#con-status').innerText();
    console.log(message.slice(0,140));
    await expect(win.locator('#con-results button'), message).toHaveText('Open in Reader');
    await win.locator('#con-results button').click();
    await expect(win.locator('#r-paper')).toContainText('Attention Is All You Need');
    const files = fs.readdirSync(folder);
    expect(files).toHaveLength(1);
    const raw = fs.readFileSync(path.join(folder,files[0]),'utf8');
    expect(raw).toContain('10.48550/arxiv.1706.03762');
    expect(raw).not.toContain('Continue: get_full_text');
    expect(raw.length).toBeGreaterThan(40000);
  } finally {
    await app.close();
    fs.rmSync(tmp, {recursive:true,force:true});
  }
});
