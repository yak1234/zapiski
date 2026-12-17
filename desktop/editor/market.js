const element=(tag,text,cls)=>{
  const el=document.createElement(tag);
  if(text!=null) el.textContent=text;
  if(cls) el.className=cls;
  return el;
};
function button(text,onclick,primary=false) {
  const b=element('button',text,'btn small'+(primary?' dark':''));
  b.type='button';
  b.onclick=onclick;
  return b;
}

export function createMarket(dialog,api,skills) {
  const host=dialog.querySelector('#market');
  const connections=dialog.querySelector('#connections');
  const tabs=[...dialog.querySelectorAll('[data-plugin-tab]')];
  let tab='browse',query='writing',page=0,sequence=0,installed=[];
  const scopeName=s=>s==='global'?'All projects':'This project';
  function reset() {
    dialog.scrollTop=0;
    host.replaceChildren();
    return ++sequence;
  }
  function error(e) {
    const alert=element('p',e.message||String(e),'market-error');
    alert.role='alert';
    return alert;
  }
  function show(next) {
    tab=next;
    for(const b of tabs) b.setAttribute('aria-pressed',String(b.dataset.pluginTab===tab));
    host.hidden=tab==='connections';
    connections.hidden=!host.hidden;
    if(host.hidden) {reset();return;}
    if(tab==='installed') library();
    else browse();
  }
  for(const b of tabs) b.onclick=()=>show(b.dataset.pluginTab);
  function card(pkg) {
    const row=element('article',null,'market-card');
    const title=element('div',null,'market-line');
    title.append(element('strong',pkg.name),element('small','v'+pkg.version));
    row.append(title);
    return row;
  }
  const types=new Map();
  let hideUnsupported=false;
  async function classify(queue,seq) {
    while(queue.length && seq===sequence) {
      const {row,pkg,badge}=queue.shift();
      const key=pkg.name+'@'+pkg.version;
      try {
        if(!types.has(key)) types.set(key,await api.market('types',{name:pkg.name,version:pkg.version}));
        if(seq!==sequence) return;
        const labels=types.get(key);
        badge.textContent=labels.join(' · ');
        row.dataset.unsupported=String(labels.includes('No Markdown declared'));
        row.hidden=hideUnsupported&&row.dataset.unsupported==='true';
      } catch {badge.textContent='Check archive';}
    }
  }
  async function browse() {
    const seq=reset();
    const form=element('form');
    form.id='market-search';
    const input=element('input');
    input.type='search';input.maxLength=120;input.value=query;
    input.placeholder='Search Pi packages on npm';
    input.setAttribute('aria-label',input.placeholder);
    const search=element('button','Search','btn dark');
    form.append(input,search);
    form.onsubmit=e=>{e.preventDefault();query=input.value.trim();page=0;browse();};
    const topics=element('div',null,'market-line');
    for(const q of ['Writing','Research','Skills','Prompts','All']) {
      const value=q==='All'?'':q.toLowerCase();
      const chip=button(q,()=>{query=value;page=0;browse();});
      chip.setAttribute('aria-pressed',String(value===query));
      topics.append(chip);
    }
    const filter=element('label',null,'market-choice');
    const check=element('input');
    check.type='checkbox';
    check.checked=hideUnsupported;
    filter.append(check,'Hide packages without declared Markdown resources');
    check.onchange=()=>{
      hideUnsupported=check.checked;
      for(const row of host.querySelectorAll('[data-unsupported=true]'))row.hidden=hideUnsupported;
    };
    const results=element('section','Searching npm…');
    results.id='market-results';
    host.append(form,topics,filter,element('p','Review Markdown skills and prompts before installing. Pi extensions and terminal themes are skipped.'),results);
    try {
      const [data,local]=await Promise.all([api.market('search',{query,page}),api.market('list')]);
      if(seq!==sequence)return;
      installed=local;
      results.replaceChildren();
      if(!data.items.length) results.textContent='No Pi packages found. Try a shorter search.';
      const queue=[];
      for(const pkg of data.items) {
        const row=card(pkg);
        const badge=element('span','Checking…','market-type');
        row.firstElementChild.append(badge);
        queue.push({row,pkg,badge});
        row.append(element('p',pkg.description));
        const line=element('div',null,'market-line');
        const current=installed.find(r=>r.name===pkg.name);
        line.append(element('small',[pkg.publisher,pkg.date,current?'Installed v'+current.version:''].filter(Boolean).join(' · ')),
          button('Review',()=>review(pkg,current)));
        row.append(line);
        results.append(row);
      }
      for(let i=0;i<3;i++) void classify(queue,seq);
      const nav=element('footer');
      const prev=button('Previous',()=>{page--;browse();});
      const next=button('Next',()=>{page++;browse();});
      prev.disabled=!page;next.disabled=!data.more;
      nav.append(prev,element('small','Page '+(page+1)),next);
      results.append(nav);
    } catch(e) {if(seq===sequence) results.replaceChildren(error(e),button('Retry',browse));}
  }

  async function change(action,args,b) {
    const seq=sequence;
    b.disabled=true;
    host.querySelector('.market-error')?.remove();
    try {
      await api.market(action,args);
      await skills?.refresh();
      if(sequence===seq) show('installed');
    } catch(e) {
      b.disabled=false;
      if(sequence===seq) b.parentElement.after(error(e));
    }
  }

  async function library() {
    const seq=reset();
    host.textContent='Loading installed packages…';
    try {
      installed=await api.market('list');
      if(seq!==sequence)return;
      host.replaceChildren();
      if(!installed.length) host.append(element('p','No Pi packages installed yet.'),button('Browse packages',()=>show('browse')));
      for(const pkg of installed) {
        const row=card(pkg);
        row.append(element('small',scopeName(pkg.scope)+' · '+(pkg.enabled?'Enabled':'Disabled')));
        const actions=element('div',null,'market-line');
        const args={name:pkg.name,scope:pkg.scope};
        const commands=element('div',null,'market-line');
        for(const cmd of pkg.commands) {
          const b=button('/'+cmd,()=>{dialog.close();skills.invoke('/'+cmd);});
          b.disabled=!pkg.enabled;
          commands.append(b);
        }
        actions.append(button('Review latest',()=>review({name:pkg.name,version:'latest'},pkg)),
          button(pkg.enabled?'Disable':'Enable',e=>change('toggle',args,e.currentTarget)),
          button('Remove',e=>{
            if(window.confirm('Remove '+pkg.name+' from '+scopeName(pkg.scope)+'?')) change('remove',args,e.currentTarget);
          }));
        row.append(commands,actions);
        host.append(row);
      }
    } catch(e) {if(seq===sequence) host.replaceChildren(error(e));}
  }

  async function review(pkg,current) {
    const seq=reset();
    const back=button('← Back',()=>show(tab));
    const content=element('section','Downloading and checking '+pkg.name+'…');
    host.append(back,content);
    try {
      const info=await api.market('preview',{name:pkg.name,version:pkg.version});
      if(seq!==sequence)return;
      const row=card(info);
      content.replaceChildren(row);
      if(info.skipped.length) row.append(element('p','Skipped · '+info.skipped.join(', ')));
      if(!info.commands.length) {
        row.append(element('p','No compatible Markdown commands in this release.','market-error'));
        return;
      }
      row.append(element('p','These third-party instructions go to the model when invoked. Review them before use. No package code runs during installation.'));
      const choices=[];
      for(const cmd of info.commands) {
        const line=element('label',null,'market-choice');
        const check=element('input');check.type='checkbox';
        check.checked=current?current.commands.includes(cmd.name):true;
        choices.push({check,name:cmd.name});
        line.append(check,element('strong','/'+cmd.name),element('small',cmd.kind));
        const detail=element('details');
        detail.append(element('summary',cmd.description||cmd.file),element('pre',cmd.instructions));
        row.append(line,detail);
      }
      const scope=element('select');
      scope.setAttribute('aria-label','Install for');
      scope.append(new Option('This project','project'),new Option('All projects','global'));
      scope.value=current?.scope||'project';
      const footer=element('footer');
      const install=button('Install',e=>change('install',{token:info.token,name:pkg.name,scope:scope.value,
        selected:choices.filter(c=>c.check.checked).map(c=>c.name)},e.currentTarget),true);
      const label=()=>{
        const n=choices.filter(c=>c.check.checked).length;
        const existing=installed.find(r=>r.name===pkg.name&&r.scope===scope.value);
        install.disabled=!n;
        install.textContent=(existing?'Replace v'+existing.version+' with ':'Install ')+n+(n===1?' command':' commands');
      };
      for(const c of choices)c.check.onchange=label;
      scope.onchange=label;label();
      footer.append(scope,install);
      content.append(footer);
    } catch(e) {if(seq===sequence) content.replaceChildren(error(e));}
  }
  dialog.addEventListener('close',()=>sequence++);
  return ()=>show(tab);
}
