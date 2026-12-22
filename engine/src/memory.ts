/**
 * Memory watch (server#342). Once a minute the engine compares its heap with
 * V8's heap limit and its RSS with the container's limit. Above
 * HIGH_SHARE (80 %) for HIGH_SAMPLES (3) minutes in a row, the memory is
 * "high": one warning in the log, and `/healthz` says so, which the uptime
 * check in `checks/` turns into an email. It is "ok" again after as many
 * minutes below OK_SHARE (70 %). Once an hour, one info line with the figures.
 * The engine at its limit is killed and restarted by Docker, so this is the
 * only warning before that (deploy/README.md, "Engine memory as data grows").
 */
import { PerformanceObserver, constants } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import type { Logger } from './log.ts';

export const HIGH_SHARE = 0.8;
export const OK_SHARE = 0.7;
export const HIGH_SAMPLES = 3;
const SAMPLE_MS = 60_000;
const LOG_EVERY_SAMPLES = 60;

export interface MemorySample {
  heapUsed: number;
  heapLimit: number;
  rss: number;
  /** The container's limit; 0 or undefined: none known. */
  containerLimit: number | undefined;
}

export type MemoryState = 'ok' | 'high';

const MB = 1024 * 1024;

/**
 * The heap kept after the last full garbage collection: the heap in use at a
 * random moment also holds garbage V8 has not collected yet, often well
 * above 80 % of the limit on a healthy engine.
 */
let heapAfterMajorGc: number | null = null;
let gcObserver: PerformanceObserver | null = null;
function watchGc(): void {
  gcObserver ??= new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if (((e as { detail?: { kind?: number } }).detail)?.kind === constants.NODE_PERFORMANCE_GC_MAJOR) heapAfterMajorGc = getHeapStatistics().used_heap_size;
    }
  });
  gcObserver.observe({ entryTypes: ['gc'] });
}

export function readMemory(): MemorySample {
  watchGc();
  const heap = getHeapStatistics();
  return {
    // Before the first full collection, the heap in use (the startup load).
    heapUsed: heapAfterMajorGc ?? heap.used_heap_size, heapLimit: heap.heap_size_limit, rss: process.memoryUsage.rss(),
    containerLimit: process.constrainedMemory(),
  };
}

/** The container's limit in bytes, or null: constrainedMemory() is 0 or a huge number without one. */
function containerLimit(s: MemorySample): number | null {
  const l = s.containerLimit;
  return l !== undefined && l > 0 && l < Number.MAX_SAFE_INTEGER ? l : null;
}

/** The larger of heap / heap limit and RSS / container limit. */
export function memoryShare(s: MemorySample): number {
  const heap = s.heapLimit > 0 ? s.heapUsed / s.heapLimit : 0;
  const limit = containerLimit(s);
  return Math.max(heap, limit === null ? 0 : s.rss / limit);
}

export class MemoryWatch {
  #state: MemoryState = 'ok';
  #streak = 0;
  #samples = 0;
  #timer: NodeJS.Timeout | null = null;
  readonly #log: Logger;
  readonly #read: () => MemorySample;

  constructor(log: Logger, read: () => MemorySample = readMemory) {
    this.#log = log;
    this.#read = read;
  }

  get state(): MemoryState {
    return this.#state;
  }

  start(): void {
    if (this.#read === readMemory) watchGc();
    this.#timer ??= setInterval(() => { this.sample(); }, SAMPLE_MS).unref();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }

  /** One sample (every minute; tests call it directly). */
  sample(): void {
    const s = this.#read();
    const share = memoryShare(s);
    const limit = containerLimit(s);
    const fields = {
      heapUsedMB: Math.round(s.heapUsed / MB), heapLimitMB: Math.round(s.heapLimit / MB), rssMB: Math.round(s.rss / MB),
      containerLimitMB: limit === null ? null : Math.round(limit / MB),
      percent: Math.round(share * 100),
    };
    const crossing = this.#state === 'ok' ? share > HIGH_SHARE : share < OK_SHARE;
    this.#streak = crossing ? this.#streak + 1 : 0;
    if (this.#streak >= HIGH_SAMPLES) {
      this.#streak = 0;
      this.#state = this.#state === 'ok' ? 'high' : 'ok';
      if (this.#state === 'high') {
        this.#log.warn('memory high: raise mem_limit (deploy/README.md, "Engine memory as data grows")', fields);
      } else {
        this.#log.info('memory ok again', fields);
      }
    }
    if (this.#samples++ % LOG_EVERY_SAMPLES === 0) this.#log.info('memory', fields);
  }
}
