/**
 * Request counters and latency percentiles per endpoint, for the whole run
 * and for the last reporting window.
 */

/** Latencies kept per endpoint for the whole run (reservoir sample above). */
const RESERVOIR = 50_000;

export interface Summary {
  label: string;
  count: number;
  perSecond: number;
  /** Status counts: "200", "304", "429", "error" (no answer), … */
  statuses: Record<string, number>;
  failed: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

class Series {
  count = 0;
  failed = 0;
  max = 0;
  statuses: Record<string, number> = {};
  all: number[] = [];
  window: number[] = [];
  windowCount = 0;
  windowFailed = 0;
  windowStatuses: Record<string, number> = {};
}

export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i] ?? 0;
}

/** A status that counts as failed: no answer, or 5xx, or a 4xx other than 404. */
export function isFailure(status: string): boolean {
  if (status === 'error') return true;
  const n = Number(status);
  return n >= 500 || (n >= 400 && n !== 404);
}

export class Metrics {
  readonly #series = new Map<string, Series>();
  readonly #random: () => number;
  #windowStart: number;
  readonly #start: number;
  readonly #now: () => number;

  constructor(now: () => number = () => Date.now(), random: () => number = Math.random) {
    this.#now = now;
    this.#random = random;
    this.#start = now();
    this.#windowStart = this.#start;
  }

  record(label: string, status: number | 'error', ms: number): void {
    let s = this.#series.get(label);
    if (!s) {
      s = new Series();
      this.#series.set(label, s);
    }
    const key = String(status);
    const failed = isFailure(key);
    s.count++;
    s.windowCount++;
    if (failed) {
      s.failed++;
      s.windowFailed++;
    }
    s.statuses[key] = (s.statuses[key] ?? 0) + 1;
    s.windowStatuses[key] = (s.windowStatuses[key] ?? 0) + 1;
    s.max = Math.max(s.max, ms);
    s.window.push(ms);
    if (s.all.length < RESERVOIR) {
      s.all.push(ms);
    } else {
      const j = Math.floor(this.#random() * s.count);
      if (j < RESERVOIR) s.all[j] = ms;
    }
  }

  /**
   * Times `body` and records its status; rethrows nothing. A request cut off
   * because the run ends (`stopped` aborted) is not counted.
   */
  async time<T extends { status: number }>(label: string, body: () => Promise<T>, stopped?: AbortSignal): Promise<T | null> {
    const t0 = performance.now();
    try {
      const res = await body();
      this.record(label, res.status, performance.now() - t0);
      return res;
    } catch {
      if (stopped?.aborted !== true) this.record(label, 'error', performance.now() - t0);
      return null;
    }
  }

  /** The last window (and starts a new one). */
  window(): Summary[] {
    const now = this.#now();
    const seconds = Math.max(0.001, (now - this.#windowStart) / 1000);
    this.#windowStart = now;
    const out: Summary[] = [];
    for (const [label, s] of this.#series) {
      const sorted = [...s.window].sort((a, b) => a - b);
      out.push({
        label, count: s.windowCount, perSecond: s.windowCount / seconds, statuses: s.windowStatuses, failed: s.windowFailed,
        p50: percentile(sorted, 50), p95: percentile(sorted, 95), p99: percentile(sorted, 99), max: sorted[sorted.length - 1] ?? 0,
      });
      s.window = [];
      s.windowCount = 0;
      s.windowFailed = 0;
      s.windowStatuses = {};
    }
    return out.sort((a, b) => a.label.localeCompare(b.label));
  }

  /** The whole run so far. */
  total(): Summary[] {
    const seconds = Math.max(0.001, (this.#now() - this.#start) / 1000);
    const out: Summary[] = [];
    for (const [label, s] of this.#series) {
      const sorted = [...s.all].sort((a, b) => a - b);
      out.push({
        label, count: s.count, perSecond: s.count / seconds, statuses: s.statuses, failed: s.failed,
        p50: percentile(sorted, 50), p95: percentile(sorted, 95), p99: percentile(sorted, 99), max: s.max,
      });
    }
    return out.sort((a, b) => a.label.localeCompare(b.label));
  }
}

/** A plain table of summaries for the terminal. */
export function table(rows: readonly Summary[]): string {
  const head = ['endpoint', 'count', '/s', 'failed', 'p50 ms', 'p95 ms', 'p99 ms', 'max ms', 'statuses'];
  const body = rows.map((r) => [
    r.label, String(r.count), r.perSecond.toFixed(1), String(r.failed),
    r.p50.toFixed(0), r.p95.toFixed(0), r.p99.toFixed(0), r.max.toFixed(0),
    Object.entries(r.statuses).sort().map(([k, v]) => `${k}:${v}`).join(' '),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => (b[i] ?? '').length)));
  const line = (cells: readonly string[]): string => cells.map((c, i) => (i === 0 || i === cells.length - 1 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0))).join('  ').trimEnd();
  return [line(head), ...body.map(line)].join('\n');
}
