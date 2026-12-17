// Shared by the Settings preview and main process. Listed commands are executed
// directly with literal argv, so a wildcard cannot introduce a second command.
function words(line) {
  if (typeof line !== 'string' || !line.trim() || /[\r\n\0]/.test(line)) throw Error('Enter one command per row.');
  const args = [];
  let word = '', quote = '', started = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote && ch === quote) { quote = ''; continue; }
    if (!quote && /\s/.test(ch)) {
      if (started) args.push(word);
      word = ''; started = false;
      continue;
    }
    started = true;
    if (!quote && (ch === '"' || ch === "'")) { quote = ch; continue; }
    if (ch === '\\' && quote !== "'") {
      if (++i >= line.length) throw Error('Incomplete escape.');
      word += line[i];
    } else {
      if ((!quote && /[;&|<>()]/.test(ch)) || (quote !== "'" && (ch === '$' || ch === '`')))
        throw Error('Listed commands run directly. Shell operators and expansions require full access.');
      word += ch;
    }
  }
  if (quote) throw Error('Close the quotation mark.');
  if (started) args.push(word);
  if (!args[0] || args[0].includes('*')) throw Error('Name the program, or enter * alone for full access.');
  return args;
}

export function shellPolicy(value = {mode:'default',rules:[]}) {
  if (!value || !['default','off','list','full'].includes(value.mode) || !Array.isArray(value.rules))
    throw Error('Invalid shell permissions.');
  const rules = [];
  let mode = value.mode;
  for (const row of value.rules) {
    if (typeof row !== 'string') throw Error('Enter a command pattern.');
    const rule = row.trim();
    if (rule === '*') {
      if (mode === 'list') mode = 'full';
      continue;
    }
    words(rule);
    if (!rules.includes(rule)) rules.push(rule);
  }
  return {mode, rules};
}

function matches(pattern, value) {
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === value;
  const start = parts.shift(), end = parts.pop();
  if (!value.startsWith(start) || !value.endsWith(end)) return false;
  let pos = start.length;
  for (const part of parts) {
    pos = value.indexOf(part, pos);
    if (pos < 0) return false;
    pos += part.length;
  }
  return pos <= value.length - end.length;
}

export function shellPlan(policy, command) {
  if (policy.mode === 'off') throw Error('Shell access is off in Settings → Shell.');
  if (policy.mode === 'default') return null; // Existing Auto guard
  if (policy.mode === 'full') return ['/bin/bash', '-c', command];
  const args = words(command);
  for (const rule of policy.rules) {
    const pattern = words(rule);
    const rest = pattern.at(-1) === '*';
    if (rest) pattern.pop();
    if ((rest || pattern.length === args.length) &&
        pattern.every((p,i) => i < args.length && matches(p,args[i]))) return args;
  }
  throw Error('Command is outside the list in Settings → Shell.');
}
