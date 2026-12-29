// Starts the bridge.
//
//   node index.mjs           serves MCP and the HTTP API on 127.0.0.1 until it is stopped, and shows the token
//   node index.mjs --stdio   an MCP server on stdin and stdout, for an agent that starts its tools itself
//   node index.mjs --install copies these files next to the token, so an agent's settings name no other folder
//
// Several agents can each start one with --stdio. The first one holds the port and the others pass their calls to it;
// when it ends, the next one that has a call takes the port over.
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { CONFIG_FILE, loadConfig } from './config.mjs';
import { listen } from './http.mjs';
import { answer } from './mcp.mjs';
import { Relay, ServiceError } from './relay.mjs';
import { createTasks } from './tasks.mjs';

const { port, token } = loadConfig();
const base = `http://127.0.0.1:${port}`;
const authorization = `Bearer ${token}`;

async function serve() {
  const relay = new Relay();
  await listen({ port, token, relay });
  return relay;
}

const taken = error => error.code === 'EADDRINUSE';

async function show() {
  let already = false;
  try {
    await serve();
  } catch (error) {
    if (!taken(error)) throw error;
    const running = await fetch(`${base}/v1/status`, { headers: { authorization } }).catch(() => null);
    if (!running?.ok) throw new Error(`Port ${port} is used by another program. Choose another one in ${CONFIG_FILE}.`);
    already = true;
  }
  console.log(`${already ? 'Already running' : 'Running'}. Only programs on this computer can reach it.

  MCP    ${base}/mcp
  API    ${base}/v1/tasks
  Token  ${token}

The token is kept in ${CONFIG_FILE}. Paste it once in Settings > API.${already ? '' : '\nPress Ctrl+C to stop.'}`);
}

function install() {
  const target = dirname(CONFIG_FILE);
  mkdirSync(target, { recursive: true });
  for (const file of readdirSync(import.meta.dirname).filter(name => name.endsWith('.mjs')))
    copyFileSync(join(import.meta.dirname, file), join(target, file));
  console.log(`Copied to ${target}. Agents start it with:\n\n  node "${join(target, 'index.mjs')}" --stdio`);
}

async function stdio() {
  let relay = null;
  const start = async () => {
    try {
      relay = await serve();
    } catch (error) {
      // Another agent's bridge has the port: calls go to it.
      if (!taken(error)) throw error;
    }
  };
  const pass = async (method, params, timeoutMs) => {
    let response;
    try {
      response = await fetch(`${base}/call`, {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify({ method, params, timeoutMs }),
      });
    } catch (error) {
      // Refused: nothing has the port any more, and the call was not made. Anything else may have reached the worker.
      if (error.cause?.code === 'ECONNREFUSED') return null;
      throw new ServiceError('timeout');
    }
    if (!response.ok) {
      console.error(`Port ${port} answered with ${response.status}: another program may be using it.`);
      throw new ServiceError('offline');
    }
    const { result, error } = await response.json();
    if (error) throw new ServiceError(error);
    return { result };
  };
  const tasks = createTasks(async (method, params, timeoutMs) => {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (relay) return relay.call(method, params, timeoutMs);
      const passed = await pass(method, params, timeoutMs);
      if (passed) return passed.result;
      await start();
    }
    throw new ServiceError('offline');
  });

  // Started before the first call, so the worker has time to connect.
  await start();
  const write = body => process.stdout.write(`${JSON.stringify(body)}\n`);
  const lines = createInterface({ input: process.stdin });
  lines.on('line', line => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    void answer(message, tasks).then(({ body }) => body && write(body));
  });
  // The agent closed its end: it is done with the server.
  lines.on('close', () => process.exit(0));
}

try {
  if (process.argv.includes('--install')) install();
  else await (process.argv.includes('--stdio') ? stdio() : show());
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
