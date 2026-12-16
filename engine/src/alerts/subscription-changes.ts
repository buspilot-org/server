/**
 * Alert subscriptions follow the change log (server#243) instead of being
 * read whole every minute.
 *
 * What the alert dispatcher holds about follows (`loadSubscriptions`)
 * depends on the follows themselves, the devices (push target, language),
 * memberships, the audiences of live trips, a followed live trip's planned
 * stops, and on routes, stops and operators (visibility, names). A change of
 * any of these asks for a reload, debounced, so a burst of changes costs one
 * read. Changes that cannot matter are left out: a device nobody follows
 * with, the stops of a live trip nobody follows. Route, stop and operator
 * changes come through the timetable and catalog-version notifications
 * instead (main.ts). New follow notices are pushed at once.
 *
 * While the change log is down, the periodic reload (`SUBSCRIPTION_RELOAD_SECONDS`)
 * does it all, as before; while it is live, that reload only runs every
 * `SUBSCRIPTION_FALLBACK_RELOAD_SECONDS`, as a safety net.
 */
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { RowChange } from '../store/replication.ts';

/** Tables any change of which may change the loaded follows. */
const ALWAYS = new Set(['subscription', 'subscription_route', 'membership', 'trip_instance_audience']);

export interface FollowedNow {
  /** Devices with any follow (also those not loaded yet: no push target until now). */
  devices: ReadonlySet<string>;
  /** Live trips a `live_trip` follow points at. */
  liveTrips: ReadonlySet<string>;
}

export interface SubscriptionChangesOptions {
  reload: () => Promise<void>;
  followed: () => FollowedNow;
  sendNotices: () => void;
  log: Logger;
  /** Changes within this time after the first one are read together. */
  debounceMs?: number;
}

export class SubscriptionChanges {
  readonly #o: SubscriptionChangesOptions;
  readonly #debounceMs: number;
  #timer: NodeJS.Timeout | null = null;
  #running = false;
  #again = false;
  #closed = false;
  readonly metrics = { requested: 0, reloads: 0, failures: 0 };

  constructor(o: SubscriptionChangesOptions) {
    this.#o = o;
    this.#debounceMs = o.debounceMs ?? 2000;
  }

  /** A batch from the change log: asks for a reload if it may matter, pushes new follow notices. */
  apply(changes: readonly RowChange[]): void {
    let reload = false;
    let notices = false;
    let followed: FollowedNow | null = null;
    for (const c of changes) {
      if (c.table === 'follow_notice') {
        if (c.op === 'insert') notices = true;
        continue;
      }
      if (ALWAYS.has(c.table)) {
        reload = true;
        continue;
      }
      if (c.table !== 'device' && c.table !== 'trip_instance_stop') continue;
      if (c.op === 'truncate') {
        reload = true;
        continue;
      }
      followed ??= this.#o.followed();
      if (c.table === 'device' ? followed.devices.has(String(c.row.id)) : followed.liveTrips.has(String(c.row.trip_instance_id))) reload = true;
    }
    if (notices) this.#o.sendNotices();
    if (reload) this.request();
  }

  /** Reads the follows again soon (debounced); a request during a reload runs one more after it. */
  request(): void {
    if (this.#closed) return;
    this.metrics.requested++;
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#run();
    }, this.#debounceMs);
    this.#timer.unref();
  }

  async #run(): Promise<void> {
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = true;
    try {
      this.metrics.reloads++;
      await this.#o.reload();
    } catch (err) {
      this.metrics.failures++;
      this.#o.log.warn('subscription reload after a change failed; the periodic reload catches up', { error: errorMessage(err) });
    } finally {
      this.#running = false;
    }
    if (this.#again) {
      this.#again = false;
      this.request();
    }
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }
}
