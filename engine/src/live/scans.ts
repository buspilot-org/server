/**
 * Scan counts of printed sheets (public-web.md, "Measures of success"): a
 * QR code on a sheet links to …?src=<sheet id>, the public page reports the
 * scan (POST /v1/public/scans) and this counts it per sheet and local day.
 * Aggregates only: nothing about the visitor is kept, not even in memory
 * (the per-IP limit holds a token count per IP for a few minutes at most).
 *
 * Counts are kept in memory and added to `print_sheet_scan` once a minute,
 * so a burst of scans costs one write. Unknown sheet IDs are not counted.
 * Limits: per sheet (a sheet cannot be inflated faster than the limit) and,
 * when a trusted proxy sets the client IP, per IP.
 */
import { localDate } from '../core/time.ts';
import type { RateLimit } from '../http/rate-limit.ts';
import { RateLimiter } from '../http/rate-limit.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { Directory } from './directory.ts';

/** Scans to add for one sheet and local day (YYYY-MM-DD in the operator's time zone). */
export interface SheetScanRow {
  sheetId: string;
  day: string;
  scans: number;
}

export interface ScanStore {
  /** Adds the counts to print_sheet_scan (sheets deleted meanwhile are skipped). */
  addSheetScans(rows: readonly SheetScanRow[]): Promise<void>;
}

export const SHEET_ID = /^[a-z0-9]{6,32}$/;

export interface ScanLimits {
  perSheet: RateLimit;
  perIp: RateLimit;
  /** Sheet-days kept in memory while the database is unreachable. */
  maxPending: number;
}

export const defaultScanLimits: ScanLimits = {
  // A busy lobby poster: a scan every few seconds, bursts at checkout time.
  perSheet: { perSecond: 0.5, burst: 60 },
  // One phone scanning one or two sheets now and then.
  perIp: { perSecond: 0.1, burst: 10 },
  maxPending: 10_000,
};

export class ScanCounter {
  readonly #store: ScanStore;
  readonly #log: Logger;
  readonly #limits: ScanLimits;
  readonly #perSheet: RateLimiter;
  readonly #perIp: RateLimiter;
  #pending = new Map<string, SheetScanRow>();
  #flushing: Promise<void> = Promise.resolve();

  constructor(opts: { store: ScanStore; log: Logger; limits?: Partial<ScanLimits> }) {
    this.#store = opts.store;
    this.#log = opts.log;
    this.#limits = { ...defaultScanLimits, ...opts.limits };
    this.#perSheet = new RateLimiter(this.#limits.perSheet);
    this.#perIp = new RateLimiter(this.#limits.perIp);
  }

  /** Sheet-days waiting for the next flush. */
  get pending(): number {
    return this.#pending.size;
  }

  /**
   * Counts a scan of `src` at `now`. `ip` is the client IP from a trusted
   * proxy header, or null. Returns true if it was counted.
   */
  count(dir: Directory, src: string, ip: string | null, now: Date): boolean {
    if (!SHEET_ID.test(src)) return false;
    const operator = dir.sheets.get(src);
    if (!operator) return false;
    const ms = now.getTime();
    if (ip !== null && this.#perIp.take(ip, ms) > 0) return false;
    if (this.#perSheet.take(src, ms) > 0) return false;
    const day = localDate(now, operator.timezone);
    const key = `${src}/${day}`;
    const row = this.#pending.get(key);
    if (row) row.scans++;
    else if (this.#pending.size < this.#limits.maxPending) this.#pending.set(key, { sheetId: src, day, scans: 1 });
    else return false;
    return true;
  }

  /**
   * Writes the pending counts. Flushes run one after another (a shutdown
   * flush waits for a timer flush). On failure the counts are kept for the
   * next flush and a warning is logged; it never throws. If the write
   * committed but the answer was lost, those scans are counted twice:
   * acceptable for aggregate counts.
   */
  flush(): Promise<void> {
    this.#flushing = this.#flushing.then(() => this.#flushOnce());
    return this.#flushing;
  }

  async #flushOnce(): Promise<void> {
    if (this.#pending.size === 0) return;
    const rows = [...this.#pending.values()];
    this.#pending = new Map();
    try {
      await this.#store.addSheetScans(rows);
    } catch (err) {
      for (const r of rows) {
        const key = `${r.sheetId}/${r.day}`;
        const row = this.#pending.get(key);
        if (row) row.scans += r.scans;
        else if (this.#pending.size < this.#limits.maxPending) this.#pending.set(key, r);
      }
      this.#log.warn('saving sheet scan counts failed; retrying with the next flush', { error: errorMessage(err), rows: rows.length });
    }
  }
}
