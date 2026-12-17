import test from 'node:test';
import assert from 'node:assert/strict';
import { shellPolicy, shellPlan } from '../src/agent/shell-policy.mjs';

test('shell rules support fixed arguments and wildcards without shell evaluation', () => {
  const policy = shellPolicy({mode:'list', rules:['git status *','vale *.tex','sqlite3 -readonly *','pwd']});
  const plan = command => shellPlan(policy, command);
  assert.deepEqual(plan('git status'),['git','status']);
  assert.deepEqual(plan('git status --short --branch'),['git','status','--short','--branch']);
  assert.deepEqual(plan('vale "draft 1.tex"'),['vale','draft 1.tex']);
  assert.deepEqual(plan('sqlite3 -readonly wiki.db "SELECT 1;"'),['sqlite3','-readonly','wiki.db','SELECT 1;']);
  for (const cmd of ['git push','git statusx','git status; pwd','git status\npwd','git status | pwd','git status $(pwd)','git status > output','vale file.txt','vale file.tex other','pwd extra','./pwd','git status "']) {
    assert.throws(()=>plan(cmd),cmd);
  }
  assert.throws(()=>shellPolicy({mode:'list',rules:['git*']}));
  assert.throws(()=>shellPlan(shellPolicy({mode:'off',rules:[]}), 'pwd'));
  assert.equal(shellPlan(shellPolicy(),'pwd'),null);
  assert.deepEqual(shellPlan(shellPolicy({mode:'list',rules:['*']}),'pwd | cat'),['/bin/bash','-c','pwd | cat']);
});
