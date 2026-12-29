// The HTTP server, on 127.0.0.1 only. Every request needs the token. A request that a website could have made is
// refused as well: by its Origin, and by its Host, so a site cannot reach the server through a name of its own.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { answer } from './mcp.mjs';
import { ServiceError } from './relay.mjs';
import { createTasks, describeError, FINISHED } from './tasks.mjs';

const MAX_BODY = 4_000_000;
const STATUS = { invalid: 400, not_found: 404, not_ready: 503, busy: 429, offline: 503, timeout: 504, internal: 500 };

const digest = value => createHash('sha256').update(value).digest();

function send(res, status, body, headers = {}) {
  if (res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ServiceError('invalid', 'The request is too large.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (body && typeof body === 'object') return body;
  } catch {
    // Said below.
  }
  throw new ServiceError('invalid', 'The request body must be a JSON object.');
}

export function createHandler({ token, relay }) {
  const tasks = createTasks((method, params, timeoutMs) => relay.call(method, params, timeoutMs));
  const expected = digest(`Bearer ${token}`);

  const refuses = req => {
    const host = (req.headers.host ?? '').replace(/:\d+$/, '');
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(host)) return 403;
    const { origin } = req.headers;
    if (origin && /^(https?:|null$)/i.test(origin)) return 403;
    return timingSafeEqual(digest(req.headers.authorization ?? ''), expected) ? 0 : 401;
  };

  const route = async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const refused = refuses(req);
    if (refused === 401)
      return send(
        res,
        401,
        { error: { code: 'unauthorized', message: 'The token is missing or wrong.' } },
        { 'www-authenticate': 'Bearer' },
      );
    if (refused) return send(res, 403, { error: { code: 'forbidden', message: 'This request is not allowed.' } });
    const post = req.method === 'POST';
    const at = `${req.method} ${url.pathname}`;

    if (url.pathname === '/mcp') {
      if (!post) return send(res, 405, { error: { code: 'invalid', message: 'Use POST.' } }, { allow: 'POST' });
      let message;
      try {
        message = await readJson(req);
      } catch {
        return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const { status, body } = await answer(message, tasks, req.headers);
      return send(res, status, body);
    }

    // The worker's two requests, and the calls of a second bridge that passes its own on to this one.
    if (at === 'POST /worker/poll') {
      const calls = await relay.poll(await readJson(req), close => res.on('close', close));
      return calls ? send(res, 200, { calls }) : send(res, 409, {});
    }
    if (at === 'POST /worker/reply') {
      relay.reply(await readJson(req));
      return send(res, 200, {});
    }
    if (at === 'POST /call') {
      const { method, params, timeoutMs } = await readJson(req);
      try {
        return send(res, 200, { result: await relay.call(method, params, Number(timeoutMs)) });
      } catch (error) {
        return send(res, 200, { error: describeError(error).code });
      }
    }

    if (at === 'GET /v1/status') return send(res, 200, { available: relay.connected });
    const finish = task => send(res, FINISHED.has(task.status) ? 200 : 202, task);
    if (at === 'POST /v1/tasks') return finish(await tasks.run(await readJson(req)));
    const [, task_id, action] = /^\/v1\/tasks\/([^/]+)(?:\/(messages|stop))?$/.exec(url.pathname) ?? [];
    if (task_id && !action && req.method === 'GET') {
      const seconds = url.searchParams.get('wait_seconds');
      return finish(await tasks.get({ task_id, ...(seconds ? { wait_seconds: Number(seconds) } : {}) }));
    }
    if (task_id && action === 'messages' && post)
      return finish(await tasks.message({ ...(await readJson(req)), task_id }));
    if (task_id && action === 'stop' && post) return finish(await tasks.stop({ task_id }));
    return send(res, 404, { error: { code: 'not_found', message: 'There is nothing at this address.' } });
  };

  return (req, res) =>
    route(req, res).catch(error => {
      const said = describeError(error);
      if (said.code === 'internal') console.error('[bridge]', error);
      send(res, STATUS[said.code], { error: said });
    });
}

/** Rejects with EADDRINUSE when the port is taken, as it is when another agent already started the bridge. */
export function listen({ port, token, relay }) {
  const server = createServer(createHandler({ token, relay }));
  server.keepAliveTimeout = 65_000;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
