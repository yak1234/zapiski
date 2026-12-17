import {Type} from 'typebox';
import {listSkills,saveSkill} from '../skills.mjs';

const result = text => ({content:[{type:'text',text}],details:{}});
export function skillTools({approveAction,folder}, writable) {
  const tools = [{name:'list_skills', label:'List writing skills',
    description:'List available slash commands and their descriptions. The user invokes a skill with /name.',
    parameters:Type.Object({}), async execute(){return result(JSON.stringify(listSkills(folder)));}}];
  if (writable) tools.push({name:'create_skill',label:'Propose a writing skill',
    description:'When asked, propose a reusable Markdown skill shared by all projects. Requires approval even in Auto. Cannot overwrite a skill. No secrets or executable files.',
    parameters:Type.Object({name:Type.String({pattern:'^[a-z0-9]+(-[a-z0-9]+)*$',maxLength:64}),
      description:Type.String({maxLength:500}),instructions:Type.String({maxLength:30000})}),
    async execute(_, {name,description,instructions}) {
      if (listSkills(folder).some(s=>s.name===name)) throw Error('This name exists. Edit it in Skills.');
      if (!await approveAction?.('skill','/'+name,description+'\n\n'+instructions)) throw Error('Skill creation declined.');
      saveSkill({name,description,instructions,create:true});
      return result('Created /'+name+'. The user can invoke it from chat or edit it in Skills.');
    }});
  return tools;
}
