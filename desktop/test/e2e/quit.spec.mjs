// E2E: with two writing folders open (the second handed over by a second app process, as `zapiski edit` does),
// quitting ends the process within a few seconds, and its child processes (zapiski serve) end too. Quit is sent
// the way ⌘Q and the Dock's Quit reach the app (a quit Apple event to that process, NSRunningApplication
// terminate), and as SIGTERM. Windows stay hidden. ZAPISKI_APP_EXECUTABLE runs a packaged app instead of the dev tree.
import { test, expect } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { allHidden, desktop, exitWithin, launch, testState, tmpDir } from './helpers.mjs';

const EXEC = process.env.ZAPISKI_APP_EXECUTABLE;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const children = (pid) => {
  try { return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number); } catch { return []; }
};

for (const how of ['quit event', 'SIGTERM']) {
  test(`${how} with two writing folders open exits the process`, async () => {
    const tmp = tmpDir('zapiski-e2e-quit-');
    const a = path.join(tmp, 'a');
    const b = path.join(tmp, 'b');
    for (const f of [a, b]) { fs.mkdirSync(f); fs.writeFileSync(path.join(f, 'doc.tex'), '\\documentclass{article}\\begin{document}x\\end{document}\n'); }
    const profile = path.join(tmp, 'profile');
    const { app } = await launch({ folder: a, profile, executablePath: EXEC });
    const child = app.process();
    try {
      // A second process with the same profile hands folder b to the first and quits.
      const bin = EXEC ?? (await import('electron')).default;
      const second = spawn(bin, EXEC ? ['--edit', b] : [desktop, '--edit', b], {
        env: { ...process.env, ZAPISKI_HIDDEN: '1', ZAPISKI_USER_DATA: profile, ...testState(tmp) }, stdio: 'ignore',
      });
      expect(await exitWithin(second, 30000)).not.toBeNull();
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].contentView.children.length), { timeout: 30000 }).toBe(1);
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => !w.webContents.isLoading())), { timeout: 30000 }).toBe(true);
      expect(await allHidden(app)).toBe(true);
      const kids = children(child.pid);
      expect(kids.length, 'zapiski serve runs as a child').toBeGreaterThan(0);

      const t0 = Date.now();
      if (how === 'SIGTERM') child.kill('SIGTERM');
      else {
        const js = `ObjC.import('AppKit'); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${child.pid}); if (!a || a.isNil()) throw new Error('no running application for pid ${child.pid}'); a.terminate`;
        expect(execFileSync('osascript', ['-l', 'JavaScript', '-e', js], { encoding: 'utf8' }).trim()).toBe('true');
      }
      const code = await exitWithin(child, 5000);
      expect(code, `the app process exited within 5 s of ${how}`).not.toBeNull();
      console.log(`${how}: exited ${Date.now() - t0} ms later (code ${code})`);
      await expect.poll(() => kids.filter(alive), { timeout: 5000 }).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await app.close().catch(() => {});
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}
