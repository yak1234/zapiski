// Local skills are explicitly invoked. Only a selected writing skill accompanies a model request.
export function createSkills({api, input, head, runVale, showError, closeMenu}) {
  let rows = [];
  const dialog = document.createElement('dialog');
  dialog.id = 'skills-dialog';
  dialog.setAttribute('aria-label', 'Writing skills');
  dialog.innerHTML = `<form>
    <header><h2>Writing skills</h2><span class="grow"></span><button type="button" class="btn small" id="skill-new">New skill</button></header>
    <label>Available in all projects<select id="skill-list"></select></label>
    <label>Command name<input id="skill-name" placeholder="review-methods" required maxlength="64" pattern="[a-z0-9]+(-[a-z0-9]+)*"></label>
    <label>Description<textarea id="skill-description" rows="2" required></textarea></label>
    <label>Instructions<textarea id="skill-instructions" rows="10" required placeholder="Explain what the assistant should do with the selected passage or request."></textarea></label>
    <small id="skill-info"></small>
    <div role="alert"></div>
    <footer><button type="button" class="btn" id="skill-close">Close</button><span class="grow"></span>
      <button type="button" class="btn" id="skill-use">Use in chat</button>
      <button class="btn dark" id="skill-save">Save skill</button></footer>
  </form>`;
  document.body.append(dialog);
  const field = name => dialog.querySelector('#skill-' + name);
  const alert = dialog.querySelector('[role=alert]');
  const list = field('list'), name = field('name'), desc = field('description'), body = field('instructions');
  const form = dialog.querySelector('form');
  let dirty = false, selected = '';
  async function refresh() {
    try { rows = await api.listSkills(); }
    catch (err) { showError('Could not load skills',err); }
  }
  function commands() {
    return [{value:'/skills',label:'Manage writing skills'}, ...rows.map(r => ({
      value:'/' + r.name, label:r.name === 'vale' ? 'Check prose locally' : r.description, skill:true,
    }))];
  }
  function invoke(command) {
    closeMenu();
    if (command === '/skills') return open();
    if (command === '/vale') return runVale();
    input.value = command + ' ' + input.value.replace(/^\/[a-z0-9-]+\s*/, '');
    input.focus();
  }
  const discard = () => !dirty || window.confirm('Discard unsaved skill changes?');
  async function display(id) {
    try {
      const skill = id ? await api.readSkill(id) : {};
      selected = id;
      list.replaceChildren(...rows.map(r => new Option('/'+r.name,r.name)), new Option('New skill…',''));
      list.value = id;
      name.value = id;
      name.readOnly = !!id;
      desc.value = skill.description || '';
      body.value = skill.instructions || '';
      desc.readOnly = body.readOnly = field('save').hidden = id === 'vale' || !!skill.source;
      field('use').hidden = !id;
      field('use').disabled = false;
      field('use').textContent = id === 'vale' ? 'Run Vale' : 'Use in chat';
      field('info').textContent = skill.source ? 'From '+skill.source+' v'+skill.version+' · Manage in Plugins → Installed.' : id === 'vale' ? 'Runs the local CLI on the selection or active document. No model request.' :
        'Type / in chat to use a skill. Its instructions and Markdown references go to the selected model only when invoked.';
      dirty = false;
      alert.textContent = '';
      if (!id) name.focus();
    } catch (e) { alert.textContent = e.message; }
  }
  async function open() {
    await refresh();
    dialog.showModal();
    await display(rows.find(r => r.name !== 'vale')?.name || rows[0]?.name || '');
  }
  list.onchange = () => { if (discard()) display(list.value); else list.value = selected; };
  form.oninput = e => { if (e.target !== list) { dirty = true; field('use').disabled = true; } };
  field('new').onclick = () => { if (discard()) display(''); };
  field('close').onclick = () => { if (discard()) dialog.close(); };
  dialog.oncancel = e => { if (!discard()) e.preventDefault(); };
  field('use').onclick = () => { dialog.close(); invoke('/'+selected); };
  form.onsubmit = async e => {
    e.preventDefault();
    if (selected === 'vale') return;
    try {
      const id = name.value.trim();
      rows = await api.saveSkill({name:id, description:desc.value, instructions:body.value, create:!selected});
      await display(id);
      field('info').textContent = 'Saved. Type /' + id + ' in any writing project.';
    } catch (err) { alert.textContent = err.message; }
  };
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'btn small ghost';
  button.id = 'agent-skills';
  button.textContent = 'Skills';
  button.onclick = open;
  head.insertBefore(button, head.querySelector('#agent-sessions'));
  refresh();
  window.addEventListener('focus', refresh);
  return { commands, invoke, refresh };
}

export async function valeReport(api, file, text, start, jump) {
  const dialog = document.createElement('dialog');
  dialog.id = 'vale-dialog';
  dialog.innerHTML = '<header><h2>Vale</h2><span class="grow"></span><button type="button" class="btn small">Close</button></header><p role="status">Checking prose locally…</p><div class="vale-results"></div>';
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.querySelector('button').onclick = () => dialog.close();
  dialog.showModal();
  const status = dialog.querySelector('p');
  try {
    const findings = await api.checkVale({file,text});
    status.textContent = file + ' · ' + findings.length + (findings.length === 1 ? ' finding' : ' findings') + ' · Local check';
    for (const issue of findings) {
      const line = start + issue.Line - 1;
      const row = document.createElement('button');
      row.className = 'vale-finding';
      const tag = document.createElement('strong');
      tag.textContent = 'Line ' + line + ' · ' + issue.Severity + ' · ' + issue.Check;
      row.append(tag, document.createTextNode(issue.Message));
      row.onclick = () => { dialog.close(); jump(line); };
      dialog.querySelector('.vale-results').append(row);
    }
  } catch (err) { status.textContent = err.message; }
}
