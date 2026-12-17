import { shellPolicy, shellPlan } from '../src/agent/shell-policy.mjs';
import { settingsDialog, applySharedAppearance } from '../../src/zapiski/ui/settings.js';
const editor = [
  ['editorFont', 'Editor font', 'jetbrains', {jetbrains:'JetBrains Mono / Menlo', menlo:'Menlo', system:'System monospace'}],
  ['fontSize', 'Font size (px)', 13, [10, 28]],
  ['lineHeight', 'Line spacing', 16, {12:'1.2',14:'1.4',16:'1.6',18:'1.8',20:'2.0',22:'2.2'}],
  ['tabSize', 'Tab width', 4, [1, 8]],
  ['highlight', 'Syntax highlighting', true],
  ['lineNumbers', 'Line numbers', true],
  ['wrap', 'Wrap long lines', true],
];
const writing = [
  ['engine', 'LaTeX engine', '', {'':'Automatic (pdfLaTeX)', pdflatex:'pdfLaTeX', xelatex:'XeLaTeX', lualatex:'LuaLaTeX'}],
  ['compileMode', 'Compile', 'live', {live:'After typing and on save', save:'On save', manual:'Manually'}],
  ['split', 'PDF layout', 'horizontal', {horizontal:'Side by side', vertical:'Stacked'}],
  ['syncPdf', 'Synchronize source and PDF', true],
  ['autosave', 'Autosave documents', false],
];
export function applyAppearance(prefs) {
  const root = document.documentElement;
  applySharedAppearance(prefs);
  root.dataset.numbers = String(prefs.lineNumbers !== false);
  root.style.setProperty('--editor-size', (prefs.fontSize || 13) + 'px');
  root.style.setProperty('--editor-height', (prefs.lineHeight || 16) / 10);
  root.style.setProperty('--editor-font', ({system:'ui-monospace, monospace', menlo:'Menlo, monospace'})[prefs.editorFont] || 'var(--mono)');
}


export function piSettings(api, saved, showError, preview) {
  const open = settingsDialog(api, saved, showError, preview, {
    nav: `      <button type="button" data-page="editor">Editor</button>
      <button type="button" data-page="writing">LaTeX & PDF</button>
      <button type="button" data-page="agent">Pi agent</button>
      <button type="button" data-page="shell">Shell</button>
`,
    sections: `    <section id="pi-editor">
      <div class="syntax-preview"><span>\\section</span>{Literature review}<br><i>% Primary sources</i><br>Evidence <span>\\parencite</span>{<b>asseraf2019electric</b>}</div>
    </section>
    <section id="pi-writing"><p>LaTeX magic comments override the engine for individual files.</p></section>
    <section id="pi-agent">
      <div><p id="pi-info"></p><button type="button" class="btn small" id="pi-manage-key">Manage OpenRouter key</button></div>
      <label>OpenRouter model<input id="pi-model" list="pi-models" autocomplete="off" spellcheck="false"></label>
      <datalist id="pi-models"></datalist>
      <small id="pi-context"></small>
      <label>Reasoning<select id="pi-thinking"></select></label>
      <label>Project instructions<textarea id="pi-instructions" rows="4" placeholder="Preserve British spelling and use the project’s citation style."></textarea></label>
      <small id="pi-guard"></small>
    </section>
    <section id="pi-shell">
      <label>Command access<select id="pi-access">
        <option value="default">Default · guarded commands in Auto only</option>
        <option value="off">Off · no shell commands</option>
        <option value="list">Listed commands · Agent and Auto</option>
        <option value="full">Full access (*) · Agent and Auto</option>
      </select></label>
      <div id="pi-limited">
        <p>Enter one command per row. Use <code>git status *</code> for any trailing arguments or <code>vale *.tex</code> for a single matching file. A row containing only <code>*</code> enables full access.</p>
        <div id="pi-rules"></div>
        <button type="button" class="btn small" id="pi-add-rule">+ Add command</button>
      </div>
      <p id="pi-warning" role="status"></p>
      <label>Check a command without running it<input id="pi-try" autocomplete="off" spellcheck="false" placeholder="git status --short"></label>
      <small id="pi-result" role="status"></small>
      <small>Applies to new turns in this project. Ask stays read-only. Clear a highlighted passage before running commands.</small>
    </section>
`,
    groups: {editor, writing},
    setup: projectSettings,
  });
  return (page = 'agent') => open(page);
}

function projectSettings(find, select, api) {
  find('manage-key').onclick = () => select('keys');
  let catalog, original;
  const model = find('model'), thinking = find('thinking'), instructions = find('instructions');
  const access = find('access'), rules = find('rules'), trial = find('try');
  function readShell() {
    const rows = [...rules.querySelectorAll('input')].map(input => input.value.trim()).filter(Boolean);
    try { return shellPolicy({mode:access.value, rules:rows}); }
    catch (error) {
      if (access.value === 'list') throw error;
      // An unfinished row must never prevent turning off the shell.
      return shellPolicy({mode:access.value, rules:original?.shellAccess?.rules || []});
    }
  }
  function checkShell() {
    const note = find('warning'), result = find('result');
    find('limited').hidden = access.value !== 'list';
    note.dataset.warn = 'true';
    result.textContent = '';
    let policy;
    try { policy = readShell(); }
    catch (e) { note.textContent = e.message; return; }
    note.dataset.warn = String(['full','list'].includes(policy.mode));
    note.textContent = {
      default:'Auto uses the action guard. Agent cannot run commands.',
      off:'Shell commands are disabled. Built-in read-only tools remain available.',
      list:'Listed programs run directly without approval. Pipes and shell expansions are unavailable. Only allow programs and arguments you trust. Some programs can run other commands.',
      full:'Full Bash access (*) skips the action guard and edit review for commands. Commands can read secrets, use the network, and change or delete files outside this folder.',
    }[policy.mode];
    if (!trial.value.trim()) return;
    try {
      const plan = shellPlan(policy, trial.value);
      result.textContent = plan ? 'Allowed in Agent and Auto' : 'Auto only · subject to the action guard';
    } catch (e) { result.textContent = 'Blocked · ' + e.message; }
  }
  function addRule(value = '') {
    const row = document.createElement('div');
    const input = document.createElement('input');
    input.setAttribute('aria-label','Command pattern');
    Object.assign(input,{value, placeholder:'git status *', spellcheck:false, autocomplete:'off'});
    const remove = document.createElement('button');
    Object.assign(remove,{type:'button',className:'btn small',textContent:'Remove'});
    remove.onclick = () => { row.remove(); checkShell(); };
    input.oninput = checkShell;
    row.append(input,remove);
    rules.append(row);
    return input;
  }
  function fillShell(prefs) {
    const policy = shellPolicy(prefs.shellAccess);
    access.value = policy.mode;
    rules.replaceChildren();
    policy.rules.forEach(addRule);
    trial.value = '';
    checkShell();
  }
  access.onchange = () => {
    if (access.value === 'list' && !rules.childElementCount) addRule();
    checkShell();
  };
  trial.oninput = checkShell;
  find('shell').onkeydown = e => {
    if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
    e.preventDefault();
    if (e.target === trial) checkShell();
    else if (e.target.value.trim()) addRule().focus();
  };
  find('add-rule').onclick = () => addRule().focus();
  function updateAgent(level) {
    const info = catalog?.models.find(m => m.id === model.value.trim());
    find('context').textContent = info ? (info.context ? info.context.toLocaleString() + ' tokens of context' : 'Context varies by model') : 'Choose a model from the Pi catalog.';
    const levels = info?.levels || [];
    thinking.replaceChildren(new Option('Model default', ''), ...levels.map(l => new Option(l, l)));
    thinking.value = levels.includes(level) ? level : '';
    thinking.disabled = !levels.length;
  }
  function fillAgent(prefs) {
    model.value = prefs.model || catalog?.defaultModel || '';
    instructions.value = prefs.instructions || '';
    updateAgent(prefs.thinkingLevel);
  }
  model.onfocus = () => model.select();
  model.oninput = () => updateAgent(thinking.value);
  return {
    highlight(controls) { find('editor').classList.toggle('no-highlight', !controls.highlight.checked); },
    reset(page) {
      if (page === 'shell') fillShell({});
      if (page === 'agent') fillAgent({});
    },
    async load(prefs, controls) {
      original = prefs;
      fillShell(original);
      find('editor').classList.toggle('no-highlight', !controls.highlight.checked);
      try { catalog = await api.piOptions(); } catch { catalog = null; }
      find('info').textContent = catalog ? 'Pi Durable · OpenRouter · ' + (catalog.configured ? 'API key configured' : 'API key missing') : 'Pi catalog unavailable. Other settings are available.';
      find('guard').textContent = catalog ? 'Action guard · ' + catalog.guard : '';
      find('models').replaceChildren(...(catalog?.models || []).map(m => new Option(m.id, m.id)));
      instructions.disabled = model.disabled = !catalog;
      fillAgent(original);
    },
    save(patch) {
      let policy;
      try { policy = readShell(); }
      catch { select('shell'); checkShell(); return; }
      if (JSON.stringify(policy) !== JSON.stringify(shellPolicy(original.shellAccess))) {
        patch.shellAccess = policy.mode === 'default' && !policy.rules.length ? null : policy;
      }
      if (catalog && (model.value.trim() !== (original.model || catalog.defaultModel) ||
          thinking.value !== (original.thinkingLevel || '') || instructions.value.trim() !== (original.instructions || ''))) {
        if (!catalog.models.some(m => m.id === model.value.trim()) && model.value.trim() !== (original.model || catalog.defaultModel)) {
          select('agent'); model.focus(); return;
        }
        Object.assign(patch, {model:model.value.trim() === catalog.defaultModel ? null : model.value.trim(),
          thinkingLevel:thinking.value || null, instructions:instructions.value.trim() || null});
      }
      return true;
    },
  };
}
