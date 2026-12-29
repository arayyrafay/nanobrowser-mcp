// The bridge from both ends: callers over HTTP, MCP and stdio on one, a worker that asks for calls on the other.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../config.mjs';
import { listen } from '../http.mjs';
import { Relay } from '../relay.mjs';

const TOKEN = 't'.repeat(43);
const closing = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

const freePort = () =>
  new Promise(resolve => {
    const probe = createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

const post = (base, path, body, headers = {}) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

/** A worker that answers each call with `reply(method, params)`, as the extension does. */
function startWorker(base, reply) {
  const stop = new AbortController();
  const calls = [];
  const done = (async () => {
    while (!stop.signal.aborted) {
      const response = await fetch(`${base}/worker/poll`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ worker: 'w1' }),
        signal: stop.signal,
      }).catch(() => null);
      if (!response?.ok) {
        await new Promise(r => setTimeout(r, 20));
        continue;
      }
      for (const call of (await response.json()).calls) {
        calls.push(call);
        await post(base, '/worker/reply', { id: call.id, ...reply(call.method, call.params) });
      }
    }
  })().catch(() => undefined);
  closing.push(() => (stop.abort(), done));
  return calls;
}

async function startBridge(reply, options) {
  const port = await freePort();
  const relay = new Relay({ offlineMs: 100, ...options });
  const server = await listen({ port, token: TOKEN, relay });
  closing.push(() => new Promise(r => (server.close(r), server.closeAllConnections())));
  const base = `http://127.0.0.1:${port}`;
  return { port, base, relay, calls: reply ? startWorker(base, reply) : [] };
}

const DONE = { result: { taskId: 'a', status: 'done', outcome: 'success', result: 'Forty-two.' } };
const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
};
const modern = (method, params = {}) => ({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: META } });
const modernHeaders = (method, name) => ({
  'mcp-protocol-version': '2026-07-28',
  'mcp-method': method,
  ...(name ? { 'mcp-name': name } : {}),
});

describe('who may call', () => {
  it('refuses a missing or wrong token on every address', async () => {
    const { base } = await startBridge();
    for (const path of ['/mcp', '/v1/tasks', '/v1/tasks/a/stop', '/worker/poll', '/worker/reply', '/call', '/x']) {
      expect((await post(base, path, {}, { authorization: '' })).status, path).toBe(401);
      expect((await post(base, path, {}, { authorization: `Bearer ${TOKEN}x` })).status, path).toBe(401);
    }
    expect((await fetch(`${base}/v1/status`)).status).toBe(401);
  });

  it('refuses websites, even with the token, and answers without CORS headers', async () => {
    const { base, port } = await startBridge();
    for (const origin of ['https://evil.example', 'http://localhost:3000', 'null'])
      expect((await post(base, '/v1/tasks', { task: 'x' }, { origin })).status, origin).toBe(403);
    const byName = await new Promise(resolve =>
      request(
        {
          port,
          host: '127.0.0.1',
          path: '/v1/status',
          headers: { host: 'evil.example', authorization: `Bearer ${TOKEN}` },
        },
        res => (res.resume(), resolve(res.statusCode)),
      ).end(),
    );
    expect(byName).toBe(403);
    const ok = await fetch(`${base}/v1/status`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('HTTP API', () => {
  it('runs a task and returns its result', async () => {
    const { base, calls } = await startBridge(() => DONE);
    const response = await post(base, '/v1/tasks', { task: 'What is it?', wait_seconds: 5 });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ task_id: 'a', status: 'done', outcome: 'success', result: 'Forty-two.' });
    expect(calls).toMatchObject([{ method: 'run', params: { task: 'What is it?', waitMs: 5000 } }]);
  });

  it('answers 202 while a task goes on, and passes looks, messages and stops on', async () => {
    const { base, calls } = await startBridge(method =>
      method === 'stop'
        ? { result: { taskId: 'a', status: 'stopped' } }
        : { result: { taskId: 'a', status: 'needs_input', question: 'Which one?' } },
    );
    const look = await fetch(`${base}/v1/tasks/a?wait_seconds=0`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(look.status).toBe(202);
    expect(await look.json()).toMatchObject({ status: 'needs_input', question: 'Which one?' });
    await post(base, '/v1/tasks/a/messages', { message: 'The first', wait_seconds: 0 });
    expect(await (await post(base, '/v1/tasks/a/stop', {})).json()).toMatchObject({ status: 'stopped' });
    expect(calls.map(c => [c.method, c.params.taskId, c.params.message])).toEqual([
      ['get', 'a', undefined],
      ['message', 'a', 'The first'],
      ['stop', 'a', undefined],
    ]);
  });

  it('gives each error a status, and keeps the text of an unexpected one to itself', async () => {
    let error = 'not_found';
    const { base } = await startBridge(() => ({ error }));
    const status = async () => (await post(base, '/v1/tasks', { task: 'x' })).status;
    expect(await status()).toBe(404);
    error = 'busy';
    expect(await status()).toBe(429);
    error = 'TypeError: cannot read chrome.tabs';
    const response = await post(base, '/v1/tasks', { task: 'x' });
    expect(response.status).toBe(500);
    expect((await response.json()).error).toMatchObject({ code: 'internal' });
    expect((await post(base, '/v1/tasks', { task: ' ' })).status).toBe(400);
    expect((await post(base, '/v1/tasks', { task: 'x', wait_seconds: 999 })).status).toBe(400);
  });

  it('says the service is not available when no worker is there', async () => {
    const { base } = await startBridge();
    const response = await post(base, '/v1/tasks', { task: 'x' });
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe('offline');
  });
});

describe('workers', () => {
  it('takes one worker at a time, and another one once the first has gone', async () => {
    const relay = new Relay({ lostMs: 60, holdMs: 20 });
    expect(await relay.poll({ worker: 'one' })).toEqual([]);
    expect(await relay.poll({ worker: 'two' })).toBeNull();
    await new Promise(r => setTimeout(r, 80));
    expect(await relay.poll({ worker: 'two' })).toEqual([]);
  });

  it('keeps a call for a worker that connects a moment later', async () => {
    const relay = new Relay({ offlineMs: 500 });
    const result = relay.call('run', { task: 'x' }, 1000);
    const [call] = await relay.poll({ worker: 'one' });
    relay.reply({ id: call.id, result: 7 });
    expect(await result).toBe(7);
  });
});

describe('MCP over HTTP', () => {
  it('serves clients that open with initialize', async () => {
    const { base } = await startBridge(() => DONE);
    const rpc = async (method, params) =>
      (
        await post(base, '/mcp', { jsonrpc: '2.0', id: 1, method, params }, { 'mcp-protocol-version': '2025-11-25' })
      ).json();
    expect((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion).toBe('2025-06-18');
    expect((await rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion).toBe('2025-11-25');
    expect((await rpc('tools/list')).result.tools.map(t => t.name)).toEqual([
      'run_task',
      'get_task',
      'send_message',
      'stop_task',
    ]);
    const { result } = await rpc('tools/call', { name: 'run_task', arguments: { task: 'x' } });
    expect(result).toEqual({
      content: [{ type: 'text', text: 'status: done (success)\ntask_id: a\n\nForty-two.' }],
      isError: false,
    });
    expect((await rpc('nope')).error.code).toBe(-32601);
    const note = await post(base, '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect([note.status, await note.text()]).toEqual([202, '']);
    const get = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(get.status).toBe(405);
  });

  it('serves the current protocol, and checks its headers against the message', async () => {
    const { base } = await startBridge(() => DONE);
    const discover = await post(base, '/mcp', modern('server/discover'), modernHeaders('server/discover'));
    expect((await discover.json()).result).toMatchObject({ resultType: 'complete', capabilities: { tools: {} } });
    const call = modern('tools/call', { name: 'run_task', arguments: { task: 'x' } });
    const ran = await post(base, '/mcp', call, modernHeaders('tools/call', 'run_task'));
    expect((await ran.json()).result).toMatchObject({ resultType: 'complete', isError: false });
    const wrong = await post(base, '/mcp', call, modernHeaders('tools/call', 'stop_task'));
    expect([wrong.status, (await wrong.json()).error.code]).toEqual([400, -32020]);
    const old = modern('tools/list');
    old.params._meta = { ...META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' };
    const unsupported = await post(base, '/mcp', old, { 'mcp-protocol-version': '1900-01-01' });
    expect([unsupported.status, (await unsupported.json()).error.code]).toEqual([400, -32022]);
    const unknown = await post(base, '/mcp', modern('nope'), modernHeaders('nope'));
    expect([unknown.status, (await unknown.json()).error.code]).toEqual([404, -32601]);
  });

  it('reports a refused call as a tool error', async () => {
    const { base } = await startBridge(() => ({ error: 'not_ready' }));
    const call = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'run_task', arguments: { task: 'x' } },
    };
    expect((await (await post(base, '/mcp', call)).json()).result).toMatchObject({ isError: true });
  });
});

describe('what callers can read', () => {
  // The owner does not want the agents that use the service to know how it works.
  const REVEALING =
    /nano|brows|chrom|\btabs?\b|\bpages?\b|web|site|click|extension|side ?panel|screenshot|local model|llm/i;

  it('never says how the work is done', async () => {
    let next = DONE;
    const { base } = await startBridge(() => next);
    const seen = [];
    const keep = async response => {
      seen.push(await response.text(), JSON.stringify([...response.headers]));
    };
    const rpc = (method, params) => post(base, '/mcp', { jsonrpc: '2.0', id: 1, method, params }).then(keep);
    await rpc('initialize', { protocolVersion: '2025-11-25' });
    await rpc('tools/list');
    await rpc('nope');
    await rpc('tools/call', { name: 'nope' });
    await post(base, '/mcp', modern('server/discover'), modernHeaders('server/discover')).then(keep);
    const results = ['working', 'waiting_for_owner', 'needs_input', 'done', 'failed', 'stopped'].map(status => ({
      result: { taskId: 'a', status, tabs: [1], url: 'https://x.example' },
    }));
    const errors = ['invalid', 'not_found', 'not_ready', 'busy', 'timeout', 'internal', 'chrome.tabs failed'];
    for (next of [...results, ...errors.map(error => ({ error }))]) {
      await rpc('tools/call', { name: 'run_task', arguments: { task: 'x' } });
      await post(base, '/v1/tasks', { task: 'x' }).then(keep);
    }
    await rpc('tools/call', { name: 'run_task', arguments: {} });
    await post(base, '/v1/other', {}).then(keep);
    await post(base, '/v1/tasks', {}, { authorization: '' }).then(keep);
    await post(base, '/v1/tasks', {}, { origin: 'https://x.example' }).then(keep);
    await fetch(`${base}/v1/status`, { headers: { authorization: `Bearer ${TOKEN}` } }).then(keep);
    expect(seen.length).toBeGreaterThan(50);
    for (const text of seen) expect(text).not.toMatch(REVEALING);
  });
});

describe('settings file', () => {
  it('is made once, with a token of its own, and a broken one is not used', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-'));
    closing.push(() => rmSync(dir, { recursive: true }));
    const file = join(dir, 'sub', 'config.json');
    const config = loadConfig(file);
    expect(config.token.length).toBeGreaterThanOrEqual(43);
    expect(loadConfig(file)).toEqual(config);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(config);
    writeFileSync(file, JSON.stringify({ port: 8798, token: 'short' }));
    expect(() => loadConfig(file)).toThrow(/token/);
  });
});

describe('MCP over stdio', () => {
  function startAgent(config) {
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'index.mjs'), '--stdio'], {
      env: { ...process.env, TASK_BRIDGE_CONFIG: config },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exited = new Promise(r => child.once('exit', r));
    closing.push(() => (child.kill(), exited));
    const waiting = new Map();
    createInterface({ input: child.stdout }).on('line', line => {
      const message = JSON.parse(line);
      waiting.get(message.id)?.(message);
    });
    let id = 0;
    const rpc = (method, params) =>
      new Promise(resolve => {
        waiting.set(++id, resolve);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    return { rpc, end: () => (child.stdin.end(), exited) };
  }

  it('lets two agents share one worker, and the second goes on when the first ends', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bridge-'));
    closing.push(() => rmSync(dir, { recursive: true }));
    const port = await freePort();
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ port, token: TOKEN }));
    const run = agent => agent.rpc('tools/call', { name: 'run_task', arguments: { task: 'x' } });

    const first = startAgent(config);
    await first.rpc('initialize', { protocolVersion: '2025-11-25' });
    const second = startAgent(config);
    await second.rpc('initialize', { protocolVersion: '2025-11-25' });
    startWorker(`http://127.0.0.1:${port}`, () => DONE);
    for (const agent of [first, second]) expect((await run(agent)).result.content[0].text).toContain('Forty-two.');
    expect(await first.end()).toBe(0);
    expect((await run(second)).result.content[0].text).toContain('Forty-two.');
  }, 20_000);
});
