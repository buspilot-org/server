/** Waits `ms`, or less when `signal` aborts; leaves no listener behind. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Discards a response body; never throws (the stream may be errored already). */
export async function discard(res: Response | null): Promise<void> {
  try {
    await res?.body?.cancel();
  } catch {
    // Nothing to do.
  }
}

/**
 * At most `size` requests in flight; the others wait in order. Node's fetch
 * pool has no connection limit: once the server slows down, timeouts throw
 * sockets away and new ones pile up until the client machine runs out of
 * ports (server#221). The wait is reported separately (`waiting`,
 * `takeMaxWait`), not as server time.
 */
export class Slots {
  #free: number;
  readonly #queue: (() => void)[] = [];
  #maxWaitMs = 0;

  constructor(size: number) {
    this.#free = size;
  }

  /** Requests waiting for a slot now. */
  get waiting(): number {
    return this.#queue.length;
  }

  /** The longest wait since the last call, in ms. */
  takeMaxWait(): number {
    const ms = this.#maxWaitMs;
    this.#maxWaitMs = 0;
    return ms;
  }

  /** Runs `fn` in a slot; null when `signal` aborts before a slot is free. */
  async run<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T | null> {
    const t0 = performance.now();
    if (!(await this.#acquire(signal))) return null;
    this.#maxWaitMs = Math.max(this.#maxWaitMs, performance.now() - t0);
    try {
      return await fn();
    } finally {
      const next = this.#queue.shift();
      if (next) next();
      else this.#free++;
    }
  }

  #acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (this.#free > 0) {
      this.#free--;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const grant = (): void => {
        signal.removeEventListener('abort', onAbort);
        resolve(true);
      };
      const onAbort = (): void => {
        const i = this.#queue.indexOf(grant);
        if (i >= 0) this.#queue.splice(i, 1);
        resolve(false);
      };
      this.#queue.push(grant);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }
}
