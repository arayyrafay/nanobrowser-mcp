// Tasks from other programs: what they get back, whose tasks they can reach, and what they cannot answer.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entry } from '@src/store/types';
import type { RunManager } from '../run-manager';

const store = vi.hoisted(() => ({
  conversations: new Map<string, { mode: string }>(),
  runs: new Map<string, { status: string; outcome?: string }>(),
  branch: [] as unknown[],
  pair: {} as object | null,
}));
vi.mock('@src/store/conversations', () => ({
  getConversation: async (id: string) => store.conversations.get(id),
  getRun: async (id: string) => store.runs.get(id),
  activeBranch: async () => store.branch,
}));
vi.mock('../models', () => ({ livePair: async () => store.pair }));

const { answerOf, BridgeTasks, endedAs, REPORT_RULE } = await import('../bridge-tasks');

const message = (role: 'user' | 'assistant', parts: unknown[], appOwned = false) =>
  ({ type: 'message', message: { role, parts }, appOwned }) as unknown as Entry;
const text = (value: string) => ({ type: 'text', text: value });
const done = (summary: string) => ({ type: 'tool-call', toolName: 'done', input: { outcome: 'success', summary } });

/** A RunManager whose runs end when the test says so. */
function fakeManager() {
  const running = new Set<string>();
  const prompts: Array<{ id: string; kind: string; data: Record<string, unknown> }> = [];
  const sent: Array<Record<string, unknown>> = [];
  const answer = vi.fn(async (id: string, _answer: unknown) => {
    prompts.splice(
      prompts.findIndex(p => p.id === id),
      1,
    );
    return true;
  });
  const unsubscribe = vi.fn();
  const manager = {
    broker: { promptsOf: () => prompts, answer },
    scope: { tabsOf: async () => [5], watching: async () => false, originOf: async () => 'agent' },
    isRunning: (id: string) => running.has(id),
    handle: async (
      connection: { conversationId: string | null; unsubscribe?: () => void },
      command: Record<string, unknown>,
    ) => {
      sent.push(command);
      if (command.type === 'stop') {
        running.delete(command.conversationId as string);
        store.runs.set(command.conversationId as string, { status: 'stopped' });
        return;
      }
      connection.conversationId ??= `task-${sent.length}`;
      connection.unsubscribe = unsubscribe;
      store.conversations.set(connection.conversationId, { mode: command.mode as string });
      running.add(connection.conversationId);
    },
  };
  return { manager: manager as unknown as RunManager, running, prompts, sent, answer, unsubscribe };
}

beforeEach(() => {
  store.conversations.clear();
  store.runs.clear();
  store.branch = [];
  store.pair = {};
  const area = (data: Record<string, unknown>) => ({
    get: async (key: string) => (key in data ? { [key]: data[key] } : {}),
    set: async (items: Record<string, unknown>) => void Object.assign(data, items),
    onChanged: { addListener: () => undefined },
  });
  vi.stubGlobal('chrome', {
    storage: { local: area({}), session: area({}) },
    tabs: { create: vi.fn(async () => ({ id: 5 })), remove: vi.fn(async () => undefined) },
  });
});

describe('the answer', () => {
  it('is the summary of the last done, of the latest request only', () => {
    const branch = [message('user', [text('a')]), message('assistant', [done('Old')]), message('user', [text('b')])];
    expect(answerOf(branch)).toBe('');
    expect(answerOf([...branch, message('assistant', [text('Here.'), done('New')])])).toBe('New');
  });

  it('is the last words of a run that ended without done, past messages the app added', () => {
    const branch = [
      message('user', [text('a')]),
      message('assistant', [text('First')]),
      message('user', [text('note')], true),
      message('assistant', [text('It is '), text('42.')]),
    ];
    expect(answerOf(branch)).toBe('It is 42.');
  });

  it('tells a finished run from a failed, stopped or cut one', () => {
    expect(endedAs({ status: 'done', outcome: 'success' })).toEqual({ status: 'done', outcome: 'success' });
    expect(endedAs({ status: 'capped' })).toEqual({ status: 'done', outcome: 'partial' });
    expect(endedAs({ status: 'stopped' })).toEqual({ status: 'stopped' });
    expect(endedAs({ status: 'failed', outcome: 'failed' })).toEqual({ status: 'failed', outcome: 'failed' });
    expect(endedAs(undefined)).toEqual({ status: 'failed', outcome: 'failed' });
  });
});

describe('BridgeTasks', () => {
  it('runs a task in a background tab, in the user’s mode, and returns its answer', async () => {
    const fake = fakeManager();
    const tasks = new BridgeTasks(fake.manager);
    const started = await tasks.handle('run', { task: 'Find it', mode: 'auto', waitMs: 0 });
    expect(started).toEqual({ taskId: 'task-1', status: 'working' });
    expect(chrome.tabs.create).toHaveBeenCalledWith({ url: 'about:blank', active: false });
    expect(fake.sent[0]).toMatchObject({ type: 'send', tabId: 5, mode: 'ask', text: `Find it\n\n${REPORT_RULE}` });
    expect(fake.unsubscribe).toHaveBeenCalled();

    store.branch = [message('user', [text('Find it')]), message('assistant', [done('Found.')])];
    store.runs.set('task-1', { status: 'done', outcome: 'success' });
    const waiting = tasks.handle('get', { taskId: 'task-1', waitMs: 5000 });
    fake.running.delete('task-1');
    expect(await waiting).toEqual({ taskId: 'task-1', status: 'done', outcome: 'success', result: 'Found.' });
  });

  it('refuses a task without a model, without words, and past the limit', async () => {
    const tasks = new BridgeTasks(fakeManager().manager);
    await expect(tasks.handle('run', { task: ' ' })).rejects.toMatchObject({ code: 'invalid' });
    for (let i = 0; i < 5; i++) await tasks.handle('run', { task: 'x' });
    await expect(tasks.handle('run', { task: 'x' })).rejects.toMatchObject({ code: 'busy' });
    store.pair = null;
    await expect(tasks.handle('run', { task: 'x' })).rejects.toMatchObject({ code: 'not_ready' });
  });

  it('does not find a conversation of the user', async () => {
    store.conversations.set('mine', { mode: 'auto' });
    const tasks = new BridgeTasks(fakeManager().manager);
    for (const method of ['get', 'message', 'stop'])
      await expect(tasks.handle(method, { taskId: 'mine', message: 'x' })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('answers a question, and never a card that asks for permission or hands over a step', async () => {
    const fake = fakeManager();
    const tasks = new BridgeTasks(fake.manager);
    const { taskId } = await tasks.handle('run', { task: 'x' });
    for (const kind of ['write-card', 'handover', 'ask-takeover', 'save-file', 'confirm']) {
      fake.prompts.splice(0, fake.prompts.length, { id: 'p', kind, data: { target: 'button "Pay"' } });
      expect(await tasks.handle('message', { taskId, message: 'approve' })).toEqual({
        taskId,
        status: 'waiting_for_owner',
      });
    }
    expect(fake.answer).not.toHaveBeenCalled();

    fake.prompts.splice(0, fake.prompts.length, { id: 'q', kind: 'ask-input', data: { message: 'Which one?' } });
    expect(await tasks.handle('get', { taskId })).toEqual({ taskId, status: 'needs_input', question: 'Which one?' });
    expect((await tasks.handle('message', { taskId, message: 'The first' })).status).toBe('working');
    expect(fake.answer).toHaveBeenCalledWith('q', { outcome: 'continue', data: 'The first' });
  });

  it('stops a task', async () => {
    const tasks = new BridgeTasks(fakeManager().manager);
    const { taskId } = await tasks.handle('run', { task: 'x' });
    expect(await tasks.handle('stop', { taskId })).toEqual({ taskId, status: 'stopped' });
  });
});
