// The desktop library and Write share these settings and the same model controls.
const appearance = [
  ['theme', 'Color theme', 'system', {system:'Follow system', light:'Paper light', dark:'Graphite dark', helix:'Helix Blue', nord:'Nord'}],
  ['readingFont', 'Reading font', 'serif', {serif:'Serif', sans:'Sans serif'}],
  ['readingSize', 'Reading size (px)', 19, [15,28]],
];
const search = [
  ['searchMode', 'Default retrieval', 'hybrid', {hybrid:'Hybrid', keyword:'Keyword', meaning:'Semantic'}],
  ['searchLimit', 'Default passages', 10, [1, 30]],
  ['rerank', 'Rerank hybrid results', true],
];

export function applySharedAppearance(prefs) {
  const root = document.documentElement;
  root.dataset.theme = prefs.theme || 'system';
  root.style.setProperty('--reading-size', (prefs.readingSize || 19) + 'px');
  root.style.setProperty('--reading-font', prefs.readingFont === 'sans' ? 'var(--sans)' : 'var(--serif)');
}

export function settingsDialog(api, saved, showError, preview, project = {}) {
  const dialog = document.createElement('dialog');
  dialog.id = 'pi-dialog';
  dialog.setAttribute('aria-labelledby', 'settings-title');
  dialog.innerHTML = `<form>
    <h2 id="settings-title">Settings</h2>
    <nav aria-label="Settings sections">
      <button type="button" data-page="appearance">Appearance</button>
      <button type="button" data-page="keys">API keys</button>
      ${project.nav || ''}
      <button type="button" data-page="search">Retrieval</button>
      <button type="button" data-page="models">Library models</button>
    </nav>
    <section id="pi-appearance">
      <div class="reading-sample">Read your sources and follow the evidence.</div>
    </section>
    <section id="pi-keys">
      <label>OpenRouter API key<input id="pi-key" type="password" autocomplete="off" spellcheck="false" autocapitalize="off" placeholder="Paste your OpenRouter key"></label>
      <small id="pi-key-status" role="status"></small>
      <p>Used by the Pi agent and command guard in every project. Saved keys are encrypted on this device and take priority over the environment.</p>
      <div><button type="button" class="btn small" id="pi-remove-key" hidden>Remove saved key</button></div>
    </section>
    ${project.sections || ''}
    <section id="pi-search"><p>Defaults for literature searches in Search and Write. You can change them for individual searches.</p></section>
    <section id="pi-library">
      <p>Shared across projects using this literature index. These models run locally.</p>
      <label>Embedding model<select id="pi-embed"></select></label>
      <label>Reranking model<select id="pi-rerank-model"></select></label>
      <small id="pi-directory"></small>
      <label class="option" id="pi-confirm" hidden><input type="checkbox" id="pi-rebuild">Rebuild embeddings for all literature documents</label>
      <button class="btn" type="button" id="pi-apply" disabled>Test and apply library models</button>
      <p id="pi-job" role="status"></p>
    </section>
    <small id="pi-scope">Saved for this writing folder.</small>
    <footer><button class="btn small" id="pi-reset" type="button">Reset section</button><span class="grow"></span>
    <button class="btn small" type="button" id="pi-cancel">Cancel</button><button class="btn small dark" id="pi-save">Save settings</button></footer>
  </form>`;
  document.body.append(dialog);
  const find = id => dialog.querySelector('#pi-' + id);
  const groups = {appearance, search, ...project.groups};
  const fields = Object.values(groups).flat();
  let original, page, local, applying = false;
  const extra = project.setup?.(find, select, api);
  const controls = {};
  for (const [group, rows] of Object.entries(groups)) {
    for (const [key, title, def, choices] of rows) {
      const label = document.createElement('label');
      label.className = 'option';
      const range = Array.isArray(choices);
      const field = document.createElement(choices && !range ? 'select' : 'input');
      field.id = 'pref-' + key;
      if (!choices) field.type = 'checkbox';
      else if (range) Object.assign(field, {type:'number', min:choices[0], max:choices[1], required:true});
      else for (const [value, name] of Object.entries(choices)) field.add(new Option(name, value));
      label.append(title, field);
      find(group).append(label);
      controls[key] = field;
      field.oninvalid = () => select(group);
      if (group === 'appearance' || group === 'editor') field.oninput = () => {
        if (field.validity.valid) {
          preview(read());
          extra?.highlight(controls);
        }
      };
    }
  }
  function read() {
    return Object.fromEntries(fields.map(([key,,def]) => {
      const f = controls[key];
      return [key, typeof def === 'boolean' ? f.checked : typeof def === 'number' ? Number(f.value) : f.value];
    }));
  }
  function fill(rows, prefs) {
    for (const [key,,def] of rows) controls[key][typeof def === 'boolean' ? 'checked' : 'value'] = prefs[key] ?? def;
  }
  function select(name) {
    page = name;
    for (const btn of dialog.querySelectorAll('[data-page]')) {
      const active = btn.dataset.page === name;
      btn.setAttribute('aria-pressed', String(active));
      find(btn.dataset.page === 'models' ? 'library' : btn.dataset.page).hidden = !active;
    }
    find('reset').hidden = find('scope').hidden = name === 'models' || name === 'keys';
    find('scope').textContent = ['appearance','search'].includes(name) ? 'Shared across all views and writing folders.' : 'Saved for this writing folder.';
    if (name === 'models' && !applying) loadModels();
  }
  for (const b of dialog.querySelectorAll('[data-page]')) b.onclick = () => select(b.dataset.page);
  find('reset').onclick = () => {
    if (groups[page]) fill(groups[page], {});
    else extra?.reset(page);
    preview(read());
    extra?.highlight(controls);
  };
  const embed = find('embed'), rank = find('rerank-model'), rebuild = find('rebuild');
  function checkModels() {
    const changed = embed.value !== local.embed.current;
    find('confirm').hidden = !changed;
    find('apply').disabled = applying || (changed ? !rebuild.checked : rank.value === local.rerank.current);
  }
  async function loadModels() {
    find('apply').disabled = embed.disabled = rank.disabled = true;
    try {
      local = await api.retrievalModels();
      for (const [field, role] of [[embed, local.embed], [rank, local.rerank]]) {
        field.replaceChildren(...role.choices.map(v => new Option(v.split('/').pop() + (role.locked ? ' (environment)' : ''), v)));
        field.value = role.current;
        field.disabled = role.locked;
      }
      find('directory').textContent = 'Add compatible GGUF files to ' + local.directory + '. Embeddings require ' + local.dimensions + ' dimensions. Applied model changes are saved separately.';
      rebuild.checked = false;
      checkModels();
    } catch (err) { find('job').textContent = err.message; }
  }
  embed.onchange = () => { rebuild.checked = false; checkModels(); };
  rank.onchange = rebuild.onchange = checkModels;
  find('apply').onclick = async () => {
    const job = find('job');
    applying = embed.disabled = rank.disabled = find('apply').disabled = true;
    job.textContent = 'Testing models…';
    try {
      const result = await api.setRetrievalModels({embed:embed.value, rerank:rank.value, rebuild:rebuild.checked});
      if (result.job) {
        for (;;) {
          const progress = await api.retrievalJob(result.job);
          if (progress.state === 'error') throw Error('Model saved. Indexing failed. ' + progress.message);
          if (progress.state === 'done') break;
          job.textContent = 'Embedding literature · ' + progress.done + ' / ' + progress.total;
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      }
      job.textContent = 'Library models saved.';
    } catch (err) { job.textContent = err.message; }
    finally { applying = false; await loadModels(); }
  };
  const key = find('key'), removeKey = find('remove-key'), keyStatus = find('key-status');
  let removing = false, status;
  function showKeyState() {
    key.disabled = removing;
    removeKey.hidden = !status?.saved;
    removeKey.textContent = removing ? 'Undo removal' : 'Remove saved key';
    key.placeholder = status?.saved ? 'Paste a replacement key' : 'Paste your OpenRouter key';
    keyStatus.textContent = removing ? (status.environment ? 'Save to switch to the environment key.' : 'Save to remove the key.')
      : status?.saved ? (status.configured ? 'A key is saved on this device.' : 'Cannot read the saved key. Unlock your keychain or replace the key.')
      : status?.environment ? 'Using the environment key.' : 'No key configured. Paste a key and choose Save settings.';
  }
  removeKey.onclick = () => {
    removing = !removing;
    key.value = '';
    showKeyState();
  };
  key.oninput = () => { if (key.value) keyStatus.textContent = 'Choose Save settings to use this key on your next message.'; else showKeyState(); };
  find('cancel').onclick = () => dialog.close();
  dialog.onclose = () => { key.value = ''; preview(original); };
  dialog.querySelector('form').onsubmit = async e => {
    e.preventDefault();
    const patch = {};
    const values = read();
    for (const [key,,def] of fields) {
      if ((original[key] ?? def) !== values[key]) patch[key] = values[key] === def ? null : values[key];
    }
    if (extra && !extra.save(patch)) return;
    try {
      if (removing || key.value) {
        try {
          status = await api.settings.openRouter(removing ? 'remove' : 'save', key.value);
          key.value = '';
          removing = false;
          showKeyState();
        } catch (err) {
          select('keys');
          keyStatus.textContent = err.message;
          return;
        }
      }
      if (Object.keys(patch).length) original = await api.settings.set(patch);
      saved(original);
      dialog.close();
    } catch (err) { showError('Could not save settings', err); }
  };
  return async (initial = 'appearance') => {
    try {
      original = await api.settings.get();
      key.value = '';
      removing = false;
      status = await api.settings.openRouter?.('status');
      showKeyState();
      fill(fields, original);
      await extra?.load(original, controls);
      select(extra && ['editor','agent','shell'].includes(initial) ? initial : 'appearance');
      dialog.showModal();
    } catch (error) { showError('Could not open Settings', error); }
  };
}
