/**
 * Buses that may still be on their way although their planned time is over
 * (server#501). What a publisher said is only in memory: after a start, for a
 * new or changed follow, or when a mute ends, nobody knows that a bus is
 * late, and by the timetable it is gone. So for each follow this keeps up to
 * when its passes are settled: alerted, or not mentioned by fresh trip
 * updates. While an earlier pass is not, its feed is asked, until its trip
 * updates are fresh. What they say then counts as always; nothing is sent
 * for the pass before.
 */
import type { Subscription } from './types.ts';

/** A feed that gives no fresh trip updates is not asked for longer than this because of such a pass (s). */
export const LATE_CHECK_S = 30 * 60;

interface State {
  /** Passes planned up to then are settled (ms). */
  settledTo: number;
  /** Since when the feed is asked for an earlier one (ms), or null. */
  askedSince: number | null;
}

/** Whether both choose the same passes (muting and lead time don't matter). */
function samePasses(a: Subscription, b: Subscription): boolean {
  return a.scope === b.scope && a.stopId === b.stopId && a.tripId === b.tripId && a.feedKey === b.feedKey
    && a.schedule === b.schedule && a.weekdays === b.weekdays && a.onDate === b.onDate
    && (a.routeIds === b.routeIds || (a.routeIds.size === b.routeIds.size && [...a.routeIds].every((r) => b.routeIds.has(r))));
}

export class LateChecks {
  #states = new WeakMap<Subscription, State>();

  /** The follows were read again: what is known of the unchanged ones stays. */
  reloaded(before: readonly Subscription[], after: readonly Subscription[]): void {
    const old = new Map<string, Subscription>();
    for (const s of before) if (this.#states.has(s)) old.set(s.id, s);
    const states = new WeakMap<Subscription, State>();
    for (const s of after) {
      const was = old.get(s.id);
      const state = was && samePasses(was, s) ? this.#states.get(was) : undefined;
      if (state) states.set(s, state);
    }
    this.#states = states;
  }

  /** Whether a pass planned then was settled at the last evaluation. */
  settled(sub: Subscription, atMs: number): boolean {
    return atMs <= (this.#states.get(sub)?.settledTo ?? -Infinity);
  }

  /** Not looked at now (muted, or no feed to ask): that time doesn't count as asking. */
  paused(sub: Subscription): void {
    const state = this.#states.get(sub);
    if (state) state.askedSince = null;
  }

  /**
   * After an evaluation: `open`: a pass before now is neither settled nor
   * alerted; `heard`: the feed's trip updates are fresh. Returns whether to
   * ask the feed.
   */
  evaluated(sub: Subscription, open: boolean, heard: boolean, now: Date): boolean {
    const ms = now.getTime();
    const state = this.#states.get(sub);
    const since = state?.askedSince ?? ms;
    if (open && !heard && ms - since < LATE_CHECK_S * 1000) {
      if (state) state.askedSince = since;
      else this.#states.set(sub, { settledTo: -Infinity, askedSince: since });
      return true;
    }
    if (state) {
      state.settledTo = ms;
      state.askedSince = null;
    } else this.#states.set(sub, { settledTo: ms, askedSince: null });
    return false;
  }
}
