// The four things a caller can do, the same over MCP and HTTP: give a task, look at it, write to it, stop it.
//
// Everything a caller can read is written here and in mcp.mjs. It says what the service does for them, never how: keep
// it that way when you change a text or add a field.
import { ServiceError } from './relay.mjs';

/** Callers often give up after a minute, so by default a call answers before that with the task as it is. */
export const DEFAULT_WAIT = 50;
export const MAX_WAIT = 240;
const MAX_TEXT = 100_000;

const ERRORS = {
  invalid: 'The request is not valid.',
  not_found: 'There is no task with this task_id.',
  not_ready: 'The service is not set up yet. Ask the owner to finish setting it up.',
  busy: 'Too many tasks are working at once. Try again when one of them has finished.',
  offline: 'The service is not available right now. Ask the owner to check that it is running.',
  timeout: 'The service did not answer in time. If you gave it a task, it may still be working on it.',
  internal: 'Something went wrong. Try again, or ask the owner to check the service.',
};

/** What a caller is told about an error. Anything unexpected is `internal`, and its own text stays here. */
export function describeError(error) {
  const code = error instanceof ServiceError && Object.hasOwn(ERRORS, error.code) ? error.code : 'internal';
  const own = code === 'invalid' && error.message !== code ? error.message : undefined;
  return { code, message: own ?? ERRORS[code] };
}

const NEXT = {
  working: 'Still working. Ask for the task again to get the result.',
  waiting_for_owner:
    'The owner has to approve or do something before the task can go on. Ask for the task again later.',
  needs_input: 'The task needs an answer to the question. Send it as a message to the task.',
  failed: 'The task could not be finished.',
  stopped: 'The task was stopped.',
};

function shown(task) {
  return {
    task_id: String(task.taskId),
    status: task.status,
    ...(task.outcome ? { outcome: task.outcome } : {}),
    ...(task.result ? { result: String(task.result) } : {}),
    ...(task.question ? { question: String(task.question) } : {}),
    ...(NEXT[task.status] ? { message: NEXT[task.status] } : {}),
  };
}

function text(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new ServiceError('invalid', `"${name}" must be a text.`);
  if (value.length > MAX_TEXT) throw new ServiceError('invalid', `"${name}" can have at most ${MAX_TEXT} characters.`);
  return value;
}

function wait(value) {
  if (value === undefined || value === null) return DEFAULT_WAIT * 1000;
  if (typeof value !== 'number' || !(value >= 0) || value > MAX_WAIT)
    throw new ServiceError('invalid', `"wait_seconds" must be a number from 0 to ${MAX_WAIT}.`);
  return value * 1000;
}

/** `call(method, params, timeoutMs)` reaches the worker: through the relay, or through a bridge already running. */
export function createTasks(call) {
  const ask = async (method, params, waitMs = 0) => shown(await call(method, { ...params, waitMs }, waitMs + 45_000));
  return {
    run: async a => ask('run', { task: text(a.task, 'task') }, wait(a.wait_seconds)),
    get: async a => ask('get', { taskId: text(a.task_id, 'task_id') }, wait(a.wait_seconds)),
    message: async a =>
      ask('message', { taskId: text(a.task_id, 'task_id'), message: text(a.message, 'message') }, wait(a.wait_seconds)),
    stop: async a => ask('stop', { taskId: text(a.task_id, 'task_id') }),
  };
}

export const FINISHED = new Set(['done', 'failed', 'stopped']);
