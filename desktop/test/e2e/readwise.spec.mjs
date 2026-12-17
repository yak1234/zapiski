import { test, expect, _electron } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { desktop, testState, tmpDir } from './helpers.mjs';

test('Readwise → Markdown → indexed reader in an isolated library', async () => {
  test.skip(process.env.ZAPISKI_READWISE_LIVE !== '1', 'Requires Readwise access');
  const tmp = tmpDir('zapiski-readwise-');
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
    await win.locator('.side [data-readwise]').click();
    const ready = () => win.waitForFunction(() => !document.querySelector('#rw-mode').disabled, null, { timeout:90000 });
    await ready();
    for (const mode of ['reader','highlights']) {
      if (mode === 'highlights') {
        await win.selectOption('#rw-mode', mode);
        await ready();
      }
      await win.locator('#rw-results input:enabled').first().check({timeout:8000});
      await win.click('#rw-import');
      await ready();
      await expect(win.locator('#rw-results button'), await win.locator('#rw-status').innerText()).toHaveText('Open in Reader');
      expect(fs.readdirSync(folder).some(name => name.startsWith('readwise-' + mode))).toBe(true);
    }
    await win.click('#rw-results button');
    await expect(win.locator('#r-paper')).toContainText('Readwise highlights');
    await win.locator('.side [data-readwise]').click();
    await win.selectOption('#rw-mode', 'search');
    await win.fill('#rw-query', 'history');
    await win.click('#rw-go');
    await ready();
    expect(await win.locator('#rw-results article').count()).toBeGreaterThan(0);
  } finally {
    await app.close();
    fs.rmSync(tmp, {recursive:true,force:true});
  }
});
