export function auxiliary(path) {
  return /(^|\/)\.|\.(aux|bcf|bbl|blg|fdb_latexmk|fls|log|out|run\.xml|synctex(?:\.gz)?|toc|lof|lot|nav|snm|vrb|idx|ind|ilg|xdv|dvi|glg|glo|gls|acn|acr|alg)(-SAVE-ERROR)?$/i.test(path);
}

export function navigation({folder,files,open,jump,read,actions,refresh}) {
  const key='workspace:'+folder;
  let state={};
  try {state=JSON.parse(localStorage.getItem(key))||{};} catch {}
  let recent=state.recent||[], lines=state.lines||{}, ready=false;
  const $=id=>document.getElementById(id);
  const dialog=$('quick'), query=$('quick-query'), list=$('quick-list');
  let index=0, version=0;
  const draw=(rows)=>{
    index=0;
    list.replaceChildren(...rows.slice(0,150).map(([label,run])=>{
      const b=document.createElement('button');
      b.textContent=label;
      b.onclick=()=>{dialog.close();run();};
      return b;
    }));
    if (!rows.length) list.textContent='No matches';
    list.firstElementChild?.classList.add('on');
  };
  async function update(){
    const token=++version;
    const raw=query.value.trim(), term=raw.slice(1).trim().toLowerCase();
    if(raw.startsWith('>')) return draw(Object.entries(actions).filter(([s])=>s.toLowerCase().includes(term)));
    const set=new Set(files());
    const sorted=[...new Set([...recent.filter(p=>set.has(p)),...set])];
    if(!raw.startsWith('?')) return draw(sorted.filter(p=>p.toLowerCase().includes(raw.toLowerCase())).map(p=>[p,()=>open(p)]));
    if(!term) {list.textContent='Type text to search across project documents.';return;}
    list.textContent='Searching…';
    const rows=[];
    for(const p of sorted){
      if(token!==version) return;
      if(!/\.(tex|ltx|bib|md|markdown|txt|sty|cls|rst|org)$/i.test(p)) continue;
      let text;
      try {text=await read(p);} catch {continue;}
      const lines=text.split('\n');
      for(let i=0;i<lines.length;i++){
        const pos=lines[i].toLowerCase().indexOf(term);
        if(pos<0) continue;
        rows.push([p+' · '+(i+1)+'   '+lines[i].slice(Math.max(0,pos-30),pos+85),()=>jump(p,i+1)]);
        if(rows.length>=150) break;
      }
      if(rows.length>=150) break;
    }
    if(token===version) draw(rows);
  }
  function show(prefix=''){
    dialog.showModal();query.value=prefix;query.focus();update();
  }
  $('quick-open').onclick=()=>show();
  $('quick-close').onclick=()=>dialog.close();
  dialog.onclose=()=>{version++;};
  query.oninput=update;
  query.onkeydown=e=>{
    const items=list.children;
    if(!items.length) return;
    if(e.key==='Enter'){ e.preventDefault();items[index].click();return; }
    if(!['ArrowDown','ArrowUp'].includes(e.key)) return;
    e.preventDefault();
    items[index].classList.remove('on');
    index=(index+(e.key==='ArrowDown'?1:-1)+items.length)%items.length;
    items[index].classList.add('on');items[index].scrollIntoView({block:'nearest'});
  };
  window.addEventListener('keydown',e=>{
    if(!(e.metaKey||e.ctrlKey)||document.querySelector('dialog[open]')) return;
    const k=e.key.toLowerCase();
    if(k==='p'||(e.shiftKey&&k==='f')){ e.preventDefault();show(k==='f'?'? ':e.shiftKey?'> ':''); }
  },true);
  $('show-build').checked=!!state.all;
  $('show-build').onchange=()=>{ state.all=$('show-build').checked; refresh(); persist(); };
  function persist(){
    if(!ready) return;
    try {localStorage.setItem(key,JSON.stringify({...state,recent,lines}));} catch {}
  }
  return {
    show,visible:p=>state.all||!auxiliary(p),
    remember(order,active){
      if(!ready) return;
      if(active) recent=[active,...recent.filter(p=>p!==active)].slice(0,20);
      state.tabs=[...order];state.active=active;
      lines=Object.fromEntries(order.map(p=>[p,lines[p]||1]));
      persist();
    },
    line(p,n){if(ready&&p) lines[p]=n;},
    persist,
    async restore(order){
      const available=new Set(files());
      const restored=(state.tabs||[]).filter(p=>available.has(p));
      const resume=!order.length;
      if(resume){
        for(const p of restored){
          try {await open(p); if(lines[p]>1&&!/\.docx$/i.test(p)) await jump(p,lines[p]);}catch{}
        }
        if(restored.includes(state.active)) await open(state.active).catch(()=>{});
      }
      ready=true;
    }
  };
}
