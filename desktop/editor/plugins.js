import {createMarket} from './market.js';
export function createPlugins({api,head,input,showError,skills}) {
  const dialog=document.createElement('dialog');
  dialog.id='plugins';
  dialog.setAttribute('aria-label','Agent plugins');
  dialog.innerHTML=`<header><h2>Agent plugins</h2><button class="btn" id="plugin-close">Close</button></header>
    <nav aria-label="Plugin categories">
      <button class="btn small" data-plugin-tab="browse">Marketplace</button>
      <button class="btn small" data-plugin-tab="installed">Installed</button>
      <button class="btn small" data-plugin-tab="connections">Built-in &amp; MCP</button>
    </nav>
    <div id="market"></div>
    <div id="connections">
    <h3>Built in</h3>
    <p><strong>Read links</strong> · Paste a public page, README or PDF in your message. Works in Ask without shell access.</p>
    <p><strong>Writing skills</strong> · Use / to choose a skill. In Agent mode, describe a new one and review it before saving.</p>
    <button class="btn small" id="plugin-draft">Draft a skill in chat</button>
    <h3>MCP servers · this project</h3>
    <div id="plugin-list"></div>
    <form id="plugin-form">
      <label>Server name<input name="server" required pattern="[A-Za-z0-9_\\-]{1,64}" placeholder="my-tools"></label>
      <label>Connection<select name="transport"><option value="stdio">Local command (stdio)</option><option value="http">Streamable HTTP</option></select></label>
      <label id="plugin-exec">Executable<input name="executable" placeholder="Executable name or absolute path"></label>
      <label id="plugin-args">Arguments, one per line<textarea name="args" rows="3"></textarea></label>
      <label id="plugin-url" hidden>Server URL<input name="endpoint" type="url" placeholder="https://example.org/mcp"></label>
      <small>Connecting starts the command with your account permissions or contacts the server. Review it first. Settings are stored locally. Do not enter secrets. Only servers without sign-in are supported.</small>
      <footer><button class="btn" type="reset">Clear</button><button class="btn dark" type="submit">Connect &amp; enable</button></footer>
    </form><p role="status"></p></div>`;
  document.body.append(dialog);
  const $=s=>dialog.querySelector(s);
  const status=$('[role=status]'), form=$('form'), fields=form.elements;
  function toggle() {
    const http=fields.transport.value==='http';
    $('#plugin-exec').hidden=$('#plugin-args').hidden=http;
    $('#plugin-url').hidden=!http;
    fields.endpoint.disabled=!http;
    fields.endpoint.required=http;
    fields.executable.required=!http;
  }
  fields.transport.onchange=toggle;
  form.onreset=()=>queueMicrotask(toggle);
  function fill(s) {
    fields.server.value=s.name;
    fields.transport.value=s.url?'http':'stdio';
    fields.endpoint.value=s.url||'';
    fields.executable.value=s.command||'';
    fields.args.value=(s.args||[]).join('\n');
    toggle();
    fields.server.focus();
  }
  function button(label,fn) {
    const b=document.createElement('button');
    b.className='btn small';b.textContent=label;b.onclick=fn;
    return b;
  }
  function draw({enabled,suggested,warning}) {
    const list=$('#plugin-list');
    list.replaceChildren();
    for (const s of [...enabled,...suggested]) {
      const row=document.createElement('section');
      const title=document.createElement('strong');
      title.textContent=s.name+' · '+(s.tools?'Enabled · '+s.tools.length+' tools':'Found in .mcp.json');
      row.append(title,button(s.tools?'Edit':'Review',()=>fill(s)));
      if (s.tools) {
        row.append(button('Disconnect',()=>configure('remove',{name:s.name})));
        const details=document.createElement('details');
        const summary=document.createElement('summary');
        summary.textContent='Available tools';
        details.append(summary);
        for (const tool of s.tools) {
          const p=document.createElement('p');
          p.textContent=tool.name+' — '+(tool.description||'');
          details.append(p);
        }
        row.append(details);
      }
      list.append(row);
    }
    if (!list.children.length) list.textContent='No servers connected. Add one below or review a project .mcp.json here.';
    status.textContent=warning;
  }
  async function configure(action,config) {
    if (form.inert) return;
    form.inert=true;
    status.textContent='Checking server…';
    try {
      draw(await api.configurePlugin(action,config));
      form.reset();
      status.textContent=action==='remove'?'Disconnected.':'Connected. Ask the agent to list MCP tools.';
    } catch(e) {status.textContent=e.message;}
    finally {form.inert=false;}
  }
  form.onsubmit=e=>{
    e.preventDefault();
    const name=fields.server.value;
    const config=fields.transport.value==='http'?{name,url:fields.endpoint.value}:
      {name,command:fields.executable.value,args:fields.args.value?fields.args.value.split('\n'):[]};
    configure('enable',config);
  };
  $('#plugin-close').onclick=()=>dialog.close();
  $('#plugin-draft').onclick=()=>{
    dialog.close();
    input.value+=(input.value?'\n':'')+'Create a reusable writing skill that ';
    input.dispatchEvent(new Event('input'));
    input.focus();
  };
  const openMarket=createMarket(dialog,api,skills);
  const launch=button('Plugins',async()=>{
    toggle();dialog.showModal();openMarket();
    try { draw(await api.plugins()); }
    catch(e) {showError('Could not open plugins',e);}
  });
  launch.id='agent-plugins';
  launch.classList.add('ghost');
  head.insertBefore(launch,head.querySelector('#agent-sessions'));
}
