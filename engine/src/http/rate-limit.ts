/**
 * Token buckets by key (device ID, client IP), in memory. A bucket holds up
 * to `burst` tokens and refills at `perSecond`. Idle buckets (full again)
 * are dropped, so the map stays small; when it still grows past `maxKeys`
 * (many keys at once, e.g. random device IDs), the oldest are dropped.
 */
export interface RateLimit {
  /** Sustained requests per second. */
  perSecond: number;
  /** Requests allowed at once (a phone draining its offline queue). */
  burst: number;
}

interface Bucket {
  tokens: number;
  at: number;
}

export class RateLimiter {
  readonly #limit: RateLimit;
  readonly #maxKeys: number;
  readonly #buckets = new Map<string, Bucket>();
  #lastSweep = 0;

  constructor(limit: RateLimit, opts: { maxKeys?: number } = {}) {
    this.#limit = limit;
    this.#maxKeys = opts.maxKeys ?? 100_000;
  }

  get size(): number {
    return this.#buckets.size;
  }

  /** Seconds until `key` has a token again, 0 if it has one now; takes none. */
  wait(key: string, nowMs: number): number {
    const b = this.#buckets.get(key);
    if (!b) return 0;
    const { perSecond, burst } = this.#limit;
    const tokens = Math.min(burst, b.tokens + (Math.max(0, nowMs - b.at) / 1000) * perSecond);
    return tokens >= 1 ? 0 : Math.max(1, Math.ceil((1 - tokens) / perSecond));
  }

  /**
   * Takes a token for `key` at `nowMs`. Returns 0 if allowed, else the
   * seconds until the next token (for Retry-After).
   */
  take(key: string, nowMs: number): number {
    this.#sweep(nowMs);
    const { perSecond, burst } = this.#limit;
    const b = this.#buckets.get(key);
    let tokens = burst;
    if (b) {
      tokens = Math.min(burst, b.tokens + (Math.max(0, nowMs - b.at) / 1000) * perSecond);
      // Most recently used last (Map order), for the oldest-first eviction.
      this.#buckets.delete(key);
    }
    if (tokens >= 1) {
      this.#buckets.set(key, { tokens: tokens - 1, at: nowMs });
      this.#evict();
      return 0;
    }
    this.#buckets.set(key, { tokens, at: nowMs });
    return Math.max(1, Math.ceil((1 - tokens) / perSecond));
  }

  /** Drops buckets that are full again (at most once a minute). */
  #sweep(nowMs: number): void {
    if (nowMs - this.#lastSweep < 60_000) return;
    this.#lastSweep = nowMs;
    const { perSecond, burst } = this.#limit;
    for (const [key, b] of this.#buckets) {
      if (b.tokens + ((nowMs - b.at) / 1000) * perSecond >= burst) this.#buckets.delete(key);
    }
  }

  #evict(): void {
    while (this.#buckets.size > this.#maxKeys) {
      const oldest = this.#buckets.keys().next();
      if (oldest.done) return;
      this.#buckets.delete(oldest.value);
    }
  }
}
