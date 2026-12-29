// The bridge's settings: its port and the token every caller needs. Made on the first start, in the user's home folder.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_PORT = 8798;
export const CONFIG_FILE = process.env.TASK_BRIDGE_CONFIG ?? join(homedir(), '.task-bridge', 'config.json');

function read(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const { port, token } = JSON.parse(text);
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || typeof token !== 'string' || token.length < 32)
    throw new Error(`${file} needs a "port" from 1024 to 65535 and a "token" of 32 characters or more.`);
  return { port, token };
}

export function loadConfig(file = CONFIG_FILE) {
  const existing = read(file);
  if (existing) return existing;
  const config = { port: DEFAULT_PORT, token: randomBytes(32).toString('base64url') };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    // Never over an existing file: two agents may start the bridge at the same moment.
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return read(file);
  }
  return config;
}
