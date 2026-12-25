/**
 * Follows whose bus may still be on its way although its planned time is
 * over (server#501). What a publisher said is only in memory: after a start,
 * for a new follow, or when a feed fell silent, nobody knows that a bus is
 * late, and by the timetable it is gone. So its feed is asked until its trip
 * updates are fresh; what they then say of the bus counts as always. Nothing
 * is sent for such a follow meanwhile.
 *
 * Once per follow: later passes are looked at before their planned time.
 */
import type { PublisherFeeds } from './timetable.ts';

/** A feed that gives no fresh trip updates is not asked for longer than this because of a follow (s). */
export const LATE_CHECK_S = 30 * 60;

export class LateChecks {
  /** Being looked at, since when. */
  readonly #open = new Map<string, Date>();
  readonly #done = new Set<string>();

  /** Whether the follow still has to be looked at. */
  pending(key: string): boolean {
    return !this.#done.has(key);
  }

  /** `late`: a bus of the follow could still come. Returns whether its feed is to be asked. */
  look(key: string, late: boolean, feedKey: string, feeds: PublisherFeeds, now: Date): boolean {
    const since = this.#open.get(key) ?? now;
    if (!late || !feeds.tellsDelays(feedKey) || feeds.speaks(feedKey) || now.getTime() - since.getTime() >= LATE_CHECK_S * 1000) {
      this.#open.delete(key);
      this.#done.add(key);
      return false;
    }
    this.#open.set(key, since);
    return true;
  }

  /** The feed fell silent about a bus on its way: look again. */
  again(key: string): void {
    this.#done.delete(key);
  }

  /** Forgets follows that are gone. */
  keep(keys: ReadonlySet<string>): void {
    for (const k of this.#done) if (!keys.has(k)) this.#done.delete(k);
    for (const k of this.#open.keys()) if (!keys.has(k)) this.#open.delete(k);
  }
}
