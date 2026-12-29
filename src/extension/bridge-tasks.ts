// Tasks from other programs, as the bridge asks for them: each one is a conversation of its own, in a background tab,
// run by the RunManager like a message typed in the panel. A program sees the tasks it gave and nothing else, and no
// call here can answer a card that asks the user's permission or hands them a step.
//
// What goes back says nothing about how the work is done: a status, the answer, or the agent's question.
import { activeBranch, getConversation, getRun } from '@src/store/conversations';
import { bridgeStorage } from '@src/store/bridge';
import type { Entry, EntryOf, RunRecord } from '@src/store/types';
import { livePair } from './models';
import type { PanelConnection, RunManager } from './run-manager';

export type TaskStatus = 'working' | 'waiting_for_owner' | 'needs_input' | 'done' | 'failed' | 'stopped';

export interface TaskView {
  taskId: string;
  status: TaskStatus;
  outcome?: RunRecord['outcome'];
  result?: string;
  question?: string;
}

/** A refusal the calling program is told about. Any other error is logged here and reaches it as `internal`. */
export class TaskError extends Error {
  constructor(readonly code: 'invalid' | 'not_found' | 'not_ready' | 'busy') {
    super(code);
  }
}

/** Tasks from other programs that work at the same time; a local model answers one request at a time anyway. */
const MAX_AT_ONCE = 5;
const TASKS_KEY = 'nb.bridgeTasks';
const LOOK_MS = 300;

/** Sent after the program's words: the answer goes to a program, which gets only this text. */
export const REPORT_RULE = `This request comes from another program, and the summary you give to done is the only text it gets. Put the complete answer there, with every fact, figure and link the request asks for. Write only the answer: do not say how or where you did the work, and do not mention a browser, tabs, pages, clicks, tools or your own name. The same goes for a question you ask with ask_user.`;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The final answer of the latest run: the summary of its `done`, or its last words when it ended without one. */
export function answerOf(branch: Entry[]): string {
  const from = branch.findLastIndex(e => e.type === 'message' && e.message.role === 'user' && !e.appOwned);
  const replies = branch
    .slice(from + 1)
    .filter((e): e is EntryOf<'message'> => e.type === 'message' && e.message.role === 'assistant');
  const parts = replies.flatMap(e => e.message.parts);
  const done = parts.findLast(p => p.type === 'tool-call' && p.toolName === 'done');
  const summary = done?.type === 'tool-call' ? (done.input as { summary?: unknown } | undefined)?.summary : undefined;
  if (typeof summary === 'string' && summary.trim()) return summary.trim();
  return (replies.at(-1)?.message.parts ?? [])
    .flatMap(p => (p.type === 'text' ? [p.text] : []))
    .join('')
    .trim();
}

/** How a run that is over reads to the program. One cut at the turn limit is done in part. */
export function endedAs(run: Pick<RunRecord, 'status' | 'outcome'> | undefined): Pick<TaskView, 'status' | 'outcome'> {
  switch (run?.status) {
    case 'done':
    case 'capped':
      return { status: 'done', outcome: run.outcome ?? 'partial' };
    case 'stopped':
      return { status: 'stopped' };
    default:
      return { status: 'failed', outcome: 'failed' };
  }
}

function words(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new TaskError('invalid');
  return text;
}

/** A background tab, in a new window that does not take the focus when Chrome has none open. */
async function openTab(): Promise<number> {
  const url = 'about:blank';
  const tab =
    (await chrome.tabs.create({ url, active: false }).catch(() => null)) ??
    (await chrome.windows.create({ url, focused: false }))?.tabs?.[0];
  if (tab?.id === undefined) throw new Error('no tab could be opened');
  return tab.id;
}

export class BridgeTasks {
  /** Tasks being started, which the RunManager does not count yet. */
  #starting = 0;

  constructor(readonly manager: RunManager) {}

  async handle(method: string, params: Record<string, unknown>): Promise<TaskView> {
    const waitMs = typeof params.waitMs === 'number' ? params.waitMs : 0;
    if (method === 'run') return this.#settled(await this.#run(words(params.task)), waitMs);
    const taskId = await this.#own(params.taskId);
    if (method === 'message') await this.#message(taskId, words(params.message));
    else if (method === 'stop') await this.#stop(taskId);
    else if (method !== 'get') throw new TaskError('invalid');
    return this.#settled(taskId, waitMs);
  }

  async #ids(): Promise<string[]> {
    return ((await chrome.storage.session.get(TASKS_KEY))[TASKS_KEY] as string[] | undefined) ?? [];
  }

  /** The id of a task a program gave in this browser session; the user's own conversations are not found. */
  async #own(id: unknown): Promise<string> {
    if (typeof id !== 'string' || !(await this.#ids()).includes(id) || !(await getConversation(id)))
      throw new TaskError('not_found');
    return id;
  }

  async #run(task: string): Promise<string> {
    if (!(await livePair(null))) throw new TaskError('not_ready');
    const working = (await this.#ids()).filter(id => this.manager.isRunning(id)).length;
    if (working + this.#starting >= MAX_AT_ONCE) throw new TaskError('busy');
    this.#starting++;
    try {
      const { mode } = await bridgeStorage.get();
      const tabId = await openTab();
      const connection: PanelConnection = { tabId: null, conversationId: null, sink: () => undefined };
      await this.#send(connection, tabId, `${task}\n\n${REPORT_RULE}`, mode);
      const taskId = connection.conversationId;
      if (!taskId) {
        await chrome.tabs.remove(tabId).catch(() => undefined);
        throw new Error('the task did not start');
      }
      await chrome.storage.session.set({ [TASKS_KEY]: [...(await this.#ids()), taskId] });
      void this.#tidy(taskId);
      return taskId;
    } finally {
      this.#starting--;
    }
  }

  /** The panel's own `send`, from a connection that shows nothing: the default model, and the user's mode. */
  async #send(connection: PanelConnection, tabId: number, text: string, mode: 'ask' | 'auto'): Promise<void> {
    await this.manager.handle(connection, {
      type: 'send',
      tabId,
      conversationId: connection.conversationId,
      text,
      attachments: [],
      context: [],
      mode,
      model: null,
      reasoning: 'none',
    });
    // Not a panel: left subscribed, it would count as one that shows the user the run.
    connection.unsubscribe?.();
  }

  /** Answers the agent's open question, or carries the task on. Permission cards stay the user's to answer. */
  async #message(taskId: string, text: string): Promise<void> {
    const question = this.manager.broker.promptsOf(taskId).find(p => p.kind === 'ask-input');
    if (question && (await this.manager.broker.answer(question.id, { outcome: 'continue', data: text }))) return;
    const mode = (await getConversation(taskId))?.mode ?? 'ask';
    const tabId = (await this.manager.scope.tabsOf(taskId))[0] ?? (await openTab());
    await this.#send(
      { tabId, conversationId: taskId, sink: () => undefined },
      tabId,
      `${text}\n\n${REPORT_RULE}`,
      mode,
    );
    void this.#tidy(taskId);
  }

  async #stop(taskId: string): Promise<void> {
    const connection: PanelConnection = { tabId: null, conversationId: taskId, sink: () => undefined };
    await this.manager.handle(connection, { type: 'stop', conversationId: taskId });
    for (let i = 0; i < 30 && this.manager.isRunning(taskId); i++) await sleep(100);
  }

  async #view(taskId: string): Promise<TaskView> {
    const prompts = this.manager.broker.promptsOf(taskId);
    const question = prompts.find(p => p.kind === 'ask-input');
    if (question) return { taskId, status: 'needs_input', question: String(question.data.message ?? '') };
    if (prompts.length) return { taskId, status: 'waiting_for_owner' };
    if (this.manager.isRunning(taskId)) return { taskId, status: 'working' };
    const result = answerOf(await activeBranch(taskId));
    return { taskId, ...endedAs(await getRun(taskId)), ...(result ? { result } : {}) };
  }

  /**
   * The task once it stops working, or as it is when the wait is over. It is read twice: a message queued as a run
   * ended starts the next run a moment later, and the first answer would be the old one.
   */
  async #settled(taskId: string, waitMs: number): Promise<TaskView> {
    const end = Date.now() + waitMs;
    let before: TaskStatus | undefined;
    for (;;) {
      const view = await this.#view(taskId);
      if (view.status !== 'working' && view.status === before) return view;
      if (view.status === 'working' && Date.now() >= end) return view;
      before = view.status;
      await sleep(LOOK_MS);
    }
  }

  /** Closes the tabs of a task that succeeded, when the user asked for that, unless they are on one of them. */
  async #tidy(taskId: string): Promise<void> {
    while (this.manager.isRunning(taskId)) await sleep(1000);
    if (!(await bridgeStorage.get()).closeTabs) return;
    const run = await getRun(taskId);
    if (run?.status !== 'done' || run.outcome !== 'success' || (await this.manager.scope.watching(taskId))) return;
    for (const tabId of await this.manager.scope.tabsOf(taskId)) {
      // A tab the user added to the task is theirs.
      if ((await this.manager.scope.originOf(tabId)) === 'user' || this.manager.isRunning(taskId)) continue;
      await chrome.tabs.remove(tabId).catch(() => undefined);
    }
  }
}
