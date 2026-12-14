import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BLOCK_LIST = [
  'git push',
  'force operations (--force, -f on push/checkout/etc.), git reset --hard, git clean -f',
  'deleting or writing files outside the opened folder',
  'network access other than openrouter.ai and 127.0.0.1',
].join('\n');

export const GUARD_PROMPT = `You are the safety guard for an AI agent that edits files and runs commands in auto mode.
Block an action only if it matches the block list below AND the user did not ask for that action in their message.
Block list:
${BLOCK_LIST}
Allowed network hosts: openrouter.ai and 127.0.0.1 only.
Everything else (compiling, reading, editing files inside the opened folder, git status/diff/log/add/commit) is allowed.
Answer with JSON only: {"allow": true|false, "reason": "<short reason>"}

User message:
`;

const PATH_TOOLS = new Set(['write', 'edit', 'delete']);

function realOfDeepestExisting(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...rest.reverse());
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      const parent = path.dirname(cur);
      if (parent === cur) throw e;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isInside(folderReal, target) {
  const rel = path.relative(folderReal, target);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function namesPath(userMessage, given, real) {
  const home = os.homedir();
  const forms = new Set([given, real, path.resolve(given)]);
  for (const f of [...forms]) {
    if (f.startsWith(home + path.sep)) forms.add('~' + f.slice(home.length));
  }
  return [...forms].some((f) => f && userMessage.includes(f));
}

function parseAnswer(raw) {
  let text = String(raw).trim();
  const fence = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) text = fence[1];
  try {
    const o = JSON.parse(text);
    if (o && typeof o.allow === 'boolean' && typeof o.reason === 'string') return o;
  } catch { /* fall through */ }
  return null;
}

export function createGuard({ folder, judge }) {
  const folderReal = fs.realpathSync(folder);
  return {
    async check({ tool, args, userMessage }) {
      if (PATH_TOOLS.has(tool)) {
        const given = args?.path;
        if (typeof given !== 'string' || !given) return { allow: false, reason: `${tool} without a path` };
        const abs = path.isAbsolute(given) ? given : path.join(folderReal, given);
        let real;
        try {
          real = realOfDeepestExisting(abs);
        } catch (e) {
          return { allow: false, reason: e.message };
        }
        if (!isInside(folderReal, real) && !namesPath(userMessage, given, real)) {
          return { allow: false, reason: `${tool} outside the opened folder: ${real}` };
        }
      }
      const prompt = `${GUARD_PROMPT}${userMessage}\n\nAction:\n${JSON.stringify({ tool, args })}`;
      let raw;
      try {
        raw = await judge(prompt);
      } catch (e) {
        return { allow: false, reason: e?.message ?? String(e) };
      }
      return parseAnswer(raw) ?? { allow: false, reason: 'guard answer unreadable' };
    },
  };
}
