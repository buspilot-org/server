/**
 * Has the files of old checklist photos deleted (server#32).
 *
 * The database deletes a photo's row when its time is over; the files can
 * only be deleted through the Storage API. The Edge Function
 * delete-checklist-photos does that, with the service key it has anyway, so
 * the engine needs no key: it only calls the function once a day. A call
 * does nothing but what is due, so several engines and restarts do no harm.
 */
import type { Clock } from './core/engine.ts';
import type { Logger } from './log.ts';
import { errorMessage } from './log.ts';

const DAY_MS = 24 * 3600_000;
const TIMEOUT_MS = 120_000;
/** One call deletes up to 1000 files; more in one day are left for the next. */
const MAX_CALLS = 20;

export interface PhotoCleanerDeps {
  supabaseUrl: string;
  clock: Clock;
  log: Logger;
  fetch?: typeof fetch;
}

export class PhotoCleaner {
  readonly #deps: PhotoCleanerDeps;
  #doneAt: number | null = null;

  constructor(deps: PhotoCleanerDeps) {
    this.#deps = deps;
  }

  /** Called every hour: does the day's run, or tries again one that failed. */
  async run(): Promise<void> {
    const now = this.#deps.clock.now().getTime();
    if (this.#doneAt !== null && now - this.#doneAt < DAY_MS) return;
    try {
      let done = false;
      for (let i = 0; i < MAX_CALLS && !done; i++) done = await this.#call();
      if (!done) this.#deps.log.warn('more old checklist photos to delete than fit in a day; the rest tomorrow');
      this.#doneAt = now;
    } catch (err) {
      this.#deps.log.warn('deleting old checklist photos failed; tried again in an hour', { error: errorMessage(err) });
    }
  }

  /** True when nothing is left to delete. */
  async #call(): Promise<boolean> {
    const res = await (this.#deps.fetch ?? fetch)(`${this.#deps.supabaseUrl}/functions/v1/delete-checklist-photos`, {
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${String(res.status)}`);
    }
    return ((await res.json()) as { done?: unknown }).done !== false;
  }
}
