import {test,expect} from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {launch,tmpDir} from './helpers.mjs';

test('OpenRouter key is encrypted, shared, replaceable and removable across launches', async () => {
  const tmp=tmpDir('z-key-'), folder=path.join(tmp,'paper'), profile=path.join(tmp,'profile');
  fs.mkdirSync(folder);
  const start=()=>launch({folder,profile,env:{OPENROUTER_API_KEY:''},executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  let {app,win}=await start();
  const configured=()=>win.evaluate(async()=> (await window.zapiskiEditor.piOptions()).configured);
  const open=async()=>{
    await win.click('#pi-settings');
    await win.click('[data-page="keys"]');
    await expect(win.locator('#pi-key')).toHaveValue('');
  };
  const save=async()=>{
    await win.click('#pi-save');
    await expect(win.locator('#pi-dialog')).toBeHidden({timeout:3500});
  };
  try {
    expect(await configured()).toBe(false);
    await open();
    await expect(win.locator('#pi-key')).toHaveAttribute('type','password');
    await win.fill('#pi-key','bad value');
    await win.click('#pi-save');
    await expect(win.locator('#pi-key-status')).toContainText('without spaces');
    await win.fill('#pi-key','sk-or-test-local');
    await save();
    expect(await configured()).toBe(true);
    const file=path.join(profile,'openrouter-key.enc');
    expect(fs.readFileSync(file).includes('sk-or-test-local')).toBe(false);
    expect(await win.evaluate(()=>window.zapiskiEditor.settings.openRouter('status'))).toEqual({configured:true,saved:true,environment:false});
    const next=app.context().waitForEvent('page');
    await win.click('[data-view=reader]');
    const library=await next;
    await library.click('#pi-settings');
    await library.click('[data-page=keys]');
    await expect(library.locator('#pi-key-status')).toContainText('saved on this device');
    await expect(library.locator('#pi-key')).toHaveValue('');
    await library.click('#pi-cancel');
    await app.close();
    ({app,win}=await start());
    expect(await configured()).toBe(true);
    await open();
    await win.fill('#pi-key','sk-or-replacement');
    await save();
    expect(await app.evaluate(async({app})=>{
      const mod=await globalThis.__zapiskiE2E.import(app.getAppPath()+'/src/openrouter-key.mjs');
      return mod.openRouterKey()==='sk-or-replacement' && !process.env.OPENROUTER_API_KEY;
    })).toBe(true);
    await open();
    await win.click('#pi-remove-key');
    await win.click('#pi-cancel');
    expect(await configured()).toBe(true);
    await open();
    await win.click('#pi-remove-key');
    await save();
    expect(await configured()).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  } finally {await app.close();fs.rmSync(tmp,{recursive:true,force:true});}
});
