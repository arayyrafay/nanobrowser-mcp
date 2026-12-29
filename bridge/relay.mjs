// Passes calls to the worker that does the tasks and its results back. The worker cannot be called, so it asks: one
// request of its is held open here until there is a call for it, 20 seconds at most.
import { randomUUID } from 'node:crypto';

export class ServiceError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.code = code;
  }
}

const DEFAULTS = {
  /** How long a poll is held open. The worker is stopped when a request of its takes more than 30 seconds. */
  holdMs: 20_000,
  /** How long a call waits for a worker to connect: one that lost the bridge asks again every few seconds. */
  offlineMs: 15_000,
  /** A worker not heard from for this long has gone, and another one may take its place. */
  lostMs: 30_000,
};

export class Relay {
  #options;
  /** Calls no worker has taken yet. */
  #queue = [];
  /** Calls without a result yet, by id. */
  #open = new Map();
  /** The worker's open request. */
  #poll = null;
  #worker = null;

  constructor(options = {}) {
    this.#options = { ...DEFAULTS, ...options };
  }

  get connected() {
    return this.#poll !== null;
  }

  /** A worker asks for calls. Resolves to a list, empty when the wait is over, or to null when another one works. */
  poll({ worker, first }, onClose) {
    const now = Date.now();
    if (this.#worker && this.#worker.id !== worker && now - this.#worker.seenAt < this.#options.lostMs)
      return Promise.resolve(null);
    this.#worker = { id: worker, seenAt: now };
    // An earlier request of a worker that started again.
    this.#poll?.finish([]);
    return new Promise(resolve => {
      const poll = {
        finish: calls => {
          clearTimeout(poll.timer);
          if (this.#poll === poll) this.#poll = null;
          if (this.#worker?.id === worker) this.#worker.seenAt = Date.now();
          resolve(calls);
        },
      };
      poll.timer = setTimeout(() => poll.finish([]), first ? 0 : this.#options.holdMs);
      this.#poll = poll;
      onClose?.(() => poll.finish([]));
      this.#deliver();
    });
  }

  #deliver() {
    if (!this.#poll || !this.#queue.length) return;
    const calls = this.#queue.splice(0);
    for (const call of calls) clearTimeout(call.offline);
    this.#poll.finish(calls.map(({ id, method, params }) => ({ id, method, params })));
  }

  reply({ id, result, error }) {
    const call = this.#open.get(id);
    if (!call) return;
    this.#close(call);
    if (error) call.reject(new ServiceError(String(error)));
    else call.resolve(result);
  }

  #close(call) {
    clearTimeout(call.offline);
    clearTimeout(call.timer);
    this.#open.delete(call.id);
    this.#queue = this.#queue.filter(c => c !== call);
  }

  call(method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      const call = { id: randomUUID(), method, params, resolve, reject };
      const fail = code => () => {
        this.#close(call);
        reject(new ServiceError(code));
      };
      call.offline = setTimeout(fail('offline'), this.#options.offlineMs);
      call.timer = setTimeout(fail('timeout'), timeoutMs);
      this.#open.set(call.id, call);
      this.#queue.push(call);
      this.#deliver();
    });
  }
}
