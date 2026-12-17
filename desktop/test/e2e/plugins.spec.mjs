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
    await win.click('[data-plugin-tab=connections]');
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

test('Pi marketplace installs published commands in an isolated profile',async()=>{
  test.skip(!process.env.ZAPISKI_MARKET_LIVE,'Requires live npm registry');
  const root=tmpDir('market-'),folder=root+'/paper';
  fs.mkdirSync(folder);
  const start=()=>launch({folder,profile:root+'/profile',executablePath:process.env.ZAPISKI_APP_EXECUTABLE});
  let {app,win}=await start();
  try {
    await win.click('#agent-plugins');
    const search=win.locator('#market-search input');
    await search.fill('writing-coach');
    await search.press('Enter');
    const card=win.locator('.market-card').filter({has:win.getByText('writing-coach',{exact:true})});
    await expect(card.locator('.market-type')).toContainText('Skills',{timeout:10000});
    if(process.env.ZAPISKI_MARKET_SHOT) await win.locator('#plugins').screenshot({path:'/tmp/pi-zmarket.png'});
    await card.getByText('Review',{exact:true}).click({timeout:15000});
    await win.locator('#market footer button').click({timeout:15000});
    await win.getByText('/writing-coach',{exact:true}).click({timeout:6000});
    await expect(win.locator('#agent-input')).toHaveValue('/writing-coach ');
    await win.fill('#agent-input','');
    await win.click('#agent-skills');
    await win.selectOption('#skill-list','writing-coach');
    await expect(win.locator('#skill-info')).toContainText('From writing-coach');
    await expect(win.locator('#skill-instructions')).not.toBeEditable();
    await win.click('#skill-close');
    await app.close();
    ({app,win}=await start());
    await win.click('#agent-plugins');
    await win.click('[data-plugin-tab=installed]');
    await expect(win.locator('#market')).toContainText('writing-coach');
    await win.getByText('Disable',{exact:true}).click();
    await expect(win.getByText('/writing-coach',{exact:true})).toBeDisabled();
    await win.getByText('Enable',{exact:true}).click();
    await expect(win.getByText('/writing-coach',{exact:true})).toBeEnabled();
    win.once('dialog',d=>d.accept());
    await win.getByText('Remove',{exact:true}).click();
    await expect(win.locator('#market')).toContainText('No Pi packages');
  } finally {await app.close();fs.rmSync(root,{recursive:true,force:true});}
});
