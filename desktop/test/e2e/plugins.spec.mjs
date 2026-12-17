import {test,expect} from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import {launch,tmpDir} from './helpers.mjs';

test('review, enable and disconnect a project MCP tool, then draft a skill',async()=>{
  const root=tmpDir('plugins-'),folder=root+'/paper';
  fs.mkdirSync(folder);
  const server={command:process.execPath,args:[path.resolve('test/fixtures/mcp.cjs')]};
  fs.writeFileSync(folder+'/.mcp.json',JSON.stringify({mcpServers:{example:server}}));
  const {app,win}=await launch({folder,profile:root+'/profile',executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  try {
    await win.click('#agent-plugins');
    await win.click('#plugin-list button:text("Review")');
    await expect(win.locator('[name=server]')).toHaveValue('example');
    await win.click('#plugin-form button[type=submit]');
    await expect(win.locator('#plugin-list')).toContainText('Echo supplied text',{timeout:12000});
    await win.click('#plugin-list button:text("Disconnect")');
    await expect(win.locator('#plugin-list')).toContainText('Found in .mcp.json');
    await win.click('#plugin-draft');
    await expect(win.locator('#agent-input')).toHaveValue(/Create a reusable/);
  } finally {await app.close();fs.rmSync(root,{recursive:true,force:true});}
});
