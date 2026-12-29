// The bridge end to end, for development: an agent on stdio, the bridge, the built extension and a page, with the
// fixture server's fake model.
//
//   pnpm build && node fixtures/bridge.mjs [--screenshot <file>]
//
// It starts Chrome with a temporary profile, loads dist/ into it, sets the connection up on the settings page as a user
// does, and then lets go of the extension: with a debugger on it Chrome never stops the worker, and the check could
// not see a connection that dies. The regular Chrome works too, not only Chrome for Testing: the extension is loaded
// through the debugging pipe, not with --load-extension, which that one ignores. Chrome: CHROME_PATH, as for autorun.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { findChrome } from './find-chrome.mjs';
import { PORT as FIXTURE_PORT, startServer } from './server.mjs';

const root = resolve(import.meta.dirname, '..');
const FIXTURES = `http://localhost:${FIXTURE_PORT}`;
const PORT = 18798;
const TOKEN = 'e2e-token-'.repeat(5);
/** Longer than the 30 seconds after which Chrome stops an idle worker. */
const IDLE_MS = 40_000;
const screenshotTo = process.argv.includes('--screenshot')
  ? process.argv[process.argv.indexOf('--screenshot') + 1]
  : null;

const dir = mkdtempSync(join(tmpdir(), 'nb3-bridge-'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const checks = [];
function check(name, ok, detail) {
  checks.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `\n     ${JSON.stringify(detail)}`}`);
}

/** Chrome over its debugging pipe: messages end with a zero byte. */
function startChrome() {
  const child = spawn(
    findChrome(),
    [
      `--user-data-dir=${join(dir, 'profile')}`,
      '--remote-debugging-pipe',
      '--enable-unsafe-extension-debugging',
      '--use-mock-keychain',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-search-engine-choice-screen',
      '--window-size=1280,1000',
      '--lang=en-US',
      '--accept-lang=en-US',
      '--headless=new',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  const waiting = new Map();
  let id = 0;
  let rest = Buffer.alloc(0);
  child.stdio[4].on('data', chunk => {
    rest = Buffer.concat([rest, chunk]);
    for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
      const message = JSON.parse(rest.subarray(0, end).toString('utf8'));
      rest = rest.subarray(end + 1);
      waiting.get(message.id)?.(message);
      waiting.delete(message.id);
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((done, fail) => {
      waiting.set(++id, m => (m.error ? fail(new Error(`${method}: ${m.error.message}`)) : done(m.result)));
      child.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  return { child, send };
}

/** An agent that starts the bridge itself, as Claude Code does. */
function startAgent() {
  const config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ port: PORT, token: TOKEN }));
  const child = spawn(process.execPath, [join(root, 'bridge', 'index.mjs'), '--stdio'], {
    env: { ...process.env, TASK_BRIDGE_CONFIG: config },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const waiting = new Map();
  let id = 0;
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  const rpc = (method, params) =>
    new Promise(done => {
      waiting.set(++id, done);
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const tool = async (name, args) =>
    (await rpc('tools/call', { name, arguments: args })).result?.content?.[0]?.text ?? '(no answer)';
  return { child, rpc, tool };
}

const script = replies =>
  fetch(`${FIXTURES}/__llm/script`, { method: 'POST', body: JSON.stringify({ replies }) }).then(() => undefined);
const call = (name, input) => ({ toolCalls: [{ name, input }] });
const finish = summary => call('done', { outcome: 'success', summary });
const idOf = text => /task_id: (\S+)/.exec(text)?.[1];

const server = await startServer();
const agent = startAgent();
const chrome = startChrome();
const said = [];
try {
  const { id: extension } = await chrome.send('Extensions.loadUnpacked', { path: join(root, 'dist') });
  await sleep(1000);
  const { targetId } = await chrome.send('Target.createTarget', {
    url: `chrome-extension://${extension}/options.html#api`,
  });
  const { sessionId } = await chrome.send('Target.attachToTarget', { targetId, flatten: true });
  const evaluate = async expression => {
    const { result, exceptionDetails } = await chrome.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId,
    );
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  const status = () => evaluate(`document.querySelector('[data-status]')?.dataset.status`);
  const until = async (read, wanted, ms) => {
    let value;
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if ((value = await read()) === wanted) break;
    return value;
  };
  const type = async (label, value) => {
    await evaluate(`document.querySelector('input[aria-label="${label}"]').select()`);
    await evaluate(`document.querySelector('input[aria-label="${label}"]').focus()`);
    await chrome.send('Input.insertText', { text: value }, sessionId);
    await evaluate(`document.querySelector('input[aria-label="${label}"]').form.requestSubmit()`);
    await sleep(200);
  };

  // The page starts in the state of a new installation.
  check('the connection is off by default', (await until(status, 'off', 5000)) === 'off', await status());
  await evaluate(`chrome.storage.local.set({
    'nb.providers': [{ id: 'fixture', kind: 'openai-compatible', name: 'Fixture model', baseUrl: '${FIXTURES}/__llm/v1',
      models: [{ name: 'fixture-model', overrides: { contextWindow: 32768 } }] }],
    'nb.settings': { defaultMode: 'ask', defaultModel: { providerId: 'fixture', model: 'fixture-model' } },
  })`);
  await evaluate(`document.querySelector('[role="switch"][aria-label="Accept tasks"]').click()`);
  check('it asks for the token', (await until(status, 'token', 3000)) === 'token', await status());
  await type('Port', String(PORT));
  await type('Token', 'a wrong token');
  check('a wrong token is refused', (await until(status, 'refused', 10_000)) === 'refused', await status());
  await type('Token', TOKEN);
  check('the right token connects', (await until(status, 'connected', 10_000)) === 'connected', await status());
  await evaluate(`document.querySelector('[role="switch"][aria-label="Close the tabs of finished tasks"]').click()`);
  if (screenshotTo) {
    await sleep(500);
    const { data } = await chrome.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    writeFileSync(screenshotTo, Buffer.from(data, 'base64'));
  }
  await chrome.send('Target.closeTarget', { targetId });
  const pages = async () =>
    (await chrome.send('Target.getTargets')).targetInfos.filter(t => t.type === 'page').map(t => t.url);

  await sleep(IDLE_MS);
  await script([
    call('navigate', { url: `${FIXTURES}/c-text.html` }),
    { ...finish('The answer is forty-two.'), delayMs: 1500 },
  ]);
  const started = Date.now();
  const running = agent.tool('run_task', { task: 'Find the answer' });
  await sleep(1200);
  const during = await pages();
  const first = await running;
  said.push(first);
  check(
    `a task runs after ${IDLE_MS / 1000} idle seconds (${Date.now() - started} ms)`,
    /forty-two/.test(first),
    first,
  );
  check('it worked on the page', during.includes(`${FIXTURES}/c-text.html`), during);
  await sleep(2000);
  check('its tab is closed after it', !(await pages()).includes(`${FIXTURES}/c-text.html`), await pages());

  await script([call('ask_user', { kind: 'input', message: 'Which account?' }), finish('Used the work account.')]);
  const asks = await agent.tool('run_task', { task: 'Look it up' });
  const answered = await agent.tool('send_message', { task_id: idOf(asks), message: 'The work account' });
  said.push(asks, answered);
  check(
    'the agent can answer a question',
    /needs_input[^]*Which account\?/.test(asks) && /work account\./.test(answered),
    [asks, answered],
  );

  await script([
    call('navigate', { url: `${FIXTURES}/g-writes.html` }),
    call('click', { target: { role: 'button', name: 'Send' }, intent: 'Send the reply to Dana' }),
    finish('Sent.'),
  ]);
  const held = await agent.tool('run_task', { task: 'Send the reply' });
  const pushed = await agent.tool('send_message', { task_id: idOf(held), message: 'Approved, go ahead' });
  said.push(held, pushed);
  check('a step that needs approval waits for the owner', /waiting_for_owner/.test(held), held);
  check('the agent cannot approve it', /waiting_for_owner/.test(pushed), pushed);
  const stopped = await agent.tool('stop_task', { task_id: idOf(held) });
  said.push(stopped);
  check('the agent can stop it', /status: stopped/.test(stopped), stopped);

  await script([{ ...finish('Slow.'), delayMs: 4000 }]);
  const headers = { authorization: `Bearer ${TOKEN}` };
  const api = `http://127.0.0.1:${PORT}/v1/tasks`;
  const slow = await fetch(api, { method: 'POST', headers, body: JSON.stringify({ task: 'Wait', wait_seconds: 0 }) });
  const { task_id } = await slow.json();
  const later = await (await fetch(`${api}/${task_id}?wait_seconds=20`, { headers })).json();
  said.push(JSON.stringify(later));
  check('over HTTP a task is started, then read', slow.status === 202 && later.result === 'Slow.', [
    slow.status,
    later,
  ]);

  await script([{ status: 401, error: 'Bad key for the browser agent at chrome-extension://x' }]);
  const failed = await agent.tool('run_task', { task: 'Fail' });
  said.push(failed);
  check('a failed task says so', /status: failed/.test(failed), failed);
  const revealing = said.filter(text => /nano|brows|chrom|\btabs?\b|\bpages?\b|localhost|extension/i.test(text));
  check('no answer says how it was done', revealing.length === 0, revealing);
} catch (error) {
  check('the run', false, error.stack);
} finally {
  agent.child.kill();
  const gone = new Promise(r => chrome.child.once('exit', r));
  await Promise.race([chrome.send('Browser.close').catch(() => undefined), sleep(3000)]);
  await Promise.race([gone, sleep(5000)]);
  chrome.child.kill();
  server.close();
  server.closeAllConnections();
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    // A leftover temporary profile is harmless.
  }
}
process.exit(checks.length && checks.every(Boolean) ? 0 : 1);
