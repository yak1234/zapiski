import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export const KEY_VARIABLE = 'OPENROUTER_API_KEY';
let storage, file;

export function initializeKeyStore(safeStorage, directory) {
  storage = safeStorage;
  file = path.join(directory, 'openrouter-key.enc');
}

// Pi resolves this on each request. Never export a saved key to child processes.
export function openRouterKey() {
  if (file && fs.existsSync(file)) {
    try { return storage.decryptString(fs.readFileSync(file)); }
    catch { return undefined; }
  }
  return process.env[KEY_VARIABLE]?.trim() || undefined;
}

export function keySettings(action = 'status', value) {
  if (action === 'save') {
    if (typeof value !== 'string' || !value.trim() || /\s/.test(value.trim()) || value.length > 4096)
      throw Error('Paste one OpenRouter API key without spaces.');
    if (!storage?.isEncryptionAvailable() || (process.platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text'))
      throw Error('Encrypted storage is unavailable. Unlock your system keychain and try again.');
    const tmp = file + '.' + randomUUID();
    try {
      fs.writeFileSync(tmp, storage.encryptString(value.trim()), {mode:0o600, flag:'wx'});
      fs.renameSync(tmp, file);
    } catch {
      throw Error('Could not store the encrypted key. Check your system keychain and try again.');
    } finally { fs.rmSync(tmp, {force:true}); }
  } else if (action === 'remove') {
    fs.rmSync(file, {force:true});
  } else if (action !== 'status') throw Error('Unknown key action.');
  const saved = fs.existsSync(file);
  return {saved, configured:!!openRouterKey(), environment:!!process.env[KEY_VARIABLE]?.trim()};
}

export const agentAuth = {
  env: async name => name === KEY_VARIABLE ? openRouterKey() : process.env[name],
  fileExists: async name => fs.existsSync(name),
};
