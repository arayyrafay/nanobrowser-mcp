// The worker's end of the local bridge (bridge/). An extension cannot listen on a port, so it asks: one request to the
// bridge is always open, the bridge answers it when a program has a call, and the result goes back in a second request.
// The bridge is on 127.0.0.1 only, and the connection is off until the user turns it on and pastes the token.
import { BRIDGE_ID_KEY, bridgeStatusStorage, bridgeStorage } from '@src/store/bridge';
import type { BridgeStatus } from '@src/store/bridge';
import { newId } from '@src/store/conversations';
import { BridgeTasks, TaskError } from './bridge-tasks';
import type { RunManager } from './run-manager';

interface BridgeCall {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

const ALARM = 'nb-bridge';
const RETRY_MS = 4_000;
/** The bridge answers within 20 seconds. Chrome stops a worker whose request takes more than 30. */
const POLL_LIMIT_MS = 28_000;

async function browserId(): Promise<string> {
  const stored = (await chrome.storage.local.get(BRIDGE_ID_KEY))[BRIDGE_ID_KEY] as string | undefined;
  if (stored) return stored;
  const id = newId();
  await chrome.storage.local.set({ [BRIDGE_ID_KEY]: id });
  return id;
}

export class BridgeClient {
  readonly #tasks: BridgeTasks;
  /** The port and token in use, empty while the connection is off; undefined before the settings are read. */
  #target: string | undefined;
  #stop = new AbortController();

  constructor(manager: RunManager) {
    this.#tasks = new BridgeTasks(manager);
    bridgeStorage.subscribe(() => void this.start());
  }

  /** Follows the settings: connects, connects elsewhere, or stops. */
  async start(): Promise<void> {
    const { enabled, port, token } = await bridgeStorage.get();
    const target = enabled && token ? `${port} ${token}` : '';
    if (target === this.#target) return;
    this.#target = target;
    this.#stop.abort();
    this.#stop = new AbortController();
    const { signal } = this.#stop;
    if (!target) {
      await chrome.alarms.clear(ALARM);
      await this.#show('off', signal);
      return;
    }
    // Wakes a worker Chrome stopped; its start opens the connection again.
    await chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    await this.#show('connecting', signal);
    void this.#listen(port, token, signal);
  }

  async #show(status: BridgeStatus, signal: AbortSignal): Promise<void> {
    if (!signal.aborted && (await bridgeStatusStorage.get()) !== status) await bridgeStatusStorage.set(status);
  }

  async #listen(port: number, token: string, signal: AbortSignal): Promise<void> {
    const worker = await browserId();
    const post = (path: string, body: unknown, limit: AbortSignal) =>
      fetch(`http://127.0.0.1:${port}/worker/${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: limit,
      });
    let connected = false;
    while (!signal.aborted) {
      let status: BridgeStatus = 'connecting';
      try {
        // The first request is answered at once, so Settings shows the connection without a wait.
        const limit = AbortSignal.any([signal, AbortSignal.timeout(POLL_LIMIT_MS)]);
        const response = await post('poll', { worker, first: !connected }, limit);
        if (response.ok) {
          status = 'connected';
          for (const call of ((await response.json()) as { calls: BridgeCall[] }).calls) {
            void this.#answer(call)
              .then(reply => post('reply', { id: call.id, ...reply }, AbortSignal.timeout(POLL_LIMIT_MS)))
              .catch(() => console.warn('[bridge] a result could not be delivered'));
          }
        } else if (response.status === 401) status = 'refused';
        else if (response.status === 409) status = 'busy';
      } catch {
        // The bridge is not running, or it stopped: asked again below.
      }
      connected = status === 'connected';
      // This reads storage each time round, which also tells Chrome that the worker is in use.
      await this.#show(status, signal);
      if (!connected) await new Promise(resolve => setTimeout(resolve, RETRY_MS));
    }
  }

  async #answer(call: BridgeCall): Promise<{ result: unknown } | { error: string }> {
    try {
      return { result: await this.#tasks.handle(call.method, call.params ?? {}) };
    } catch (error) {
      if (error instanceof TaskError) return { error: error.code };
      console.error('[bridge] call failed', call.method, error);
      return { error: 'internal' };
    }
  }
}
