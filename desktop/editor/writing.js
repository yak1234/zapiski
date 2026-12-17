// Approximate prose count. TeX macros are never executed.
export function countWords(text, markdown) {
  const prose = markdown
    ? text.replace(/^`{3}[^]*?^`{3}.*$/gm, '').replace(/\]\([^)]*\)|\[@[^\]]*\]/g, '')
    : text.replace(/^[^]*?\\begin\{document\}/, '').split('\\end{document}')[0]
      .replace(/(?<!\\)%.*$/gm, '')
      .replace(/\\(?:\w*cite\w*|label|\w*ref|begin|end|includegraphics)\*?(?:\[[^\]]*\])*\{[^}]*\}/g,' ')
      .replace(/\\[a-zA-Z]+\*?/g, ' ');
  return prose.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’-]*/gu)?.length ?? 0;
}

export function format(view, action, markdown) {
  const {from,to} = view.state.selection.main;
  const selected = view.state.sliceDoc(from,to);
  const [left,placeholder,right] = {
    bold: markdown ? ['**','text','**'] : ['\\textbf{','text','}'],
    italic: markdown ? ['*','text','*'] : ['\\emph{','text','}'],
    math: ['$', 'x', '$'],
    section: markdown ? ['\n## ','Heading','\n'] : ['\n\\section{','Heading','}\n'],
    table: markdown ? ['\n| ','Column',' | Value |\n| --- | --- |\n| A | 1 |\n']
      : ['\n\\begin{tabular}{ll}\n','Column',' & Value \\\\\nA & 1 \\\\\n\\end{tabular}\n'],
  }[action];
  const content = selected || placeholder;
  const anchor = from + left.length;
  view.dispatch({changes:{from,to,insert:left+content+right},selection:{anchor,head:anchor+content.length},scrollIntoView:true});
  view.focus();
}
