const sections = ['part','chapter','section','subsection','subsubsection','paragraph','subparagraph'];

export function outline(text, markdown=false) {
  const items=[];
  let block='', pending=null;
  const lines=text.split('\n');
  lines.forEach((raw,index)=>{
    const line=index+1;
    if (markdown) {
      const fence=raw.match(/^ {0,3}(`{3,}|~{3,})/);
      if (fence) {
        if (!block) block=fence[1];
        else if (fence[1].startsWith(block)) block='';
        return;
      }
      if (block) return;
      const h=raw.match(/^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/);
      if(h) items.push({line,level:h[1].length,title:h[2]});
      else if(index && /^ {0,3}(=+|-+)\s*$/.test(raw) && lines[index-1].trim())
        items.push({line:index,level:raw.includes('=')?1:2,title:lines[index-1].trim()});
      return;
    }
    if (block) { if (raw.includes('\\end{'+block+'}')) block=''; return; }
    const src=raw.replace(/(?<!\\)%.*/,'');
    const env=src.match(/\\begin\{(verbatim\*?|lstlisting|minted|comment)\}/);
    if(env){ if(!src.includes('\\end{'+env[1]+'}')) block=env[1]; return; }
    const h=src.match(/^\s*\\(part|chapter|section|subsection|subsubsection|paragraph|subparagraph|caption)\*?\s*(?:\[[^\]]*\]\s*)?\{/);
    if(h) pending={line,level:h[1]==='caption'?7:sections.indexOf(h[1]),depth:1,title:''};
    if(!pending) return;
    const rest=src.slice(h?.[0].length||0);
    for(let i=0;i<rest.length;i++){
      const ch=rest[i];
      if(ch==='\\' && /[{}%&_]/.test(rest[i+1])) {pending.title+=rest[++i];continue;}
      if(ch==='{') pending.depth++;
      else if(ch==='}' && --pending.depth===0){
        const {line,level,title}=pending;
        items.push({line,level,title:(level===7?'Caption · ':'')+title.replace(/\\[a-zA-Z]+\*?\s*\{/g,'').replace(/[{}]/g,'').replace(/\s+/g,' ').trim()});
        pending=null;break;
      }
      pending.title+=ch;
    }
    if(pending) pending.title+=' ';
  });
  return items;
}
