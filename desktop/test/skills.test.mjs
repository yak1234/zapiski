import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listSkills, saveSkill, readSkill, withSkill } from '../src/skills.mjs';
import { userContent } from '../src/agent/prompts.mjs';

test('skills are private, explicit, editable and preserve references', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'writing-'));
  const original = process.env.ZAPISKI_CONFIG_DIR;
  process.env.ZAPISKI_CONFIG_DIR = root;
  t.after(() => {
    fs.rmSync(root,{recursive:true,force:true});
    if (original === undefined) delete process.env.ZAPISKI_CONFIG_DIR;
    else process.env.ZAPISKI_CONFIG_DIR = original;
  });
  const skill = {name:'review',description:'Check claims',instructions:'Find a claim.',create:true};
  assert.throws(() => saveSkill({...skill,name:'../bad'}));
  assert.throws(() => saveSkill({...skill,name:'vale'}));
  saveSkill(skill);
  assert.throws(() => saveSkill(skill),/already exists/);
  assert.deepEqual(listSkills().map(s=>s.name),['cite','review']);
  assert.match(withSkill({skillName:'cite'}).skillInstructions,/format_citation/);
  saveSkill({...skill,name:'cite',create:false});
  assert.equal(readSkill('cite').instructions,skill.instructions);
  const refs = path.join(root,'skills','review','references');
  fs.mkdirSync(refs);
  fs.writeFileSync(path.join(refs,'examples.md'),'Example passage');
  saveSkill({...skill,create:false,instructions:'Review the thesis.'});
  assert.equal(readSkill('review').instructions,'Review the thesis.');
  assert.doesNotMatch(userContent('Hello',withSkill({})),/Example passage/);
  const message = userContent('Please review',withSkill({skillName:'review',agentMode:'ask'}));
  assert.match(message,/Review the thesis/);
  assert.match(message,/Example passage/);
  assert.match(message,/read-only/);
});
