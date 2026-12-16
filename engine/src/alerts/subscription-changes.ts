/**
 * Alert subscriptions follow the change log (server#243) instead of being
 * read whole every minute.
 *
 * What the alert dispatcher holds about follows (`loadSubscriptions`)
 * depends on the follows themselves, the devices (push target, language),
 * memberships, the audiences of live trips, a followed live trip's planned
 * stops, and on routes, stops and operators (visibility, names). A change of
 * any of these asks for a reload, debounced, so a burst of changes costs one
 * read; a failed read is tried again after a short backoff. Changes that
 * cannot matter are left out: a device nobody follows with, the stops of a
 * live trip nobody follows. A device row changes on every app start (its
 * last-seen time), and only its id is in the change log, so a device change
 * waits up to `deviceDelayMs`: a new push target or language counts within
 * minutes, and app starts cost at most one read per that time. Route, stop
 * and operator changes come through the timetable and catalog-version
 * notifications instead (main.ts). New follow notices are pushed at once.
 *
 * While the change log is down, the periodic reload (`SUBSCRIPTION_RELOAD_SECONDS`)
 * does it all, as before; while it is live, that reload only runs every
 * `SUBSCRIPTION_FALLBACK_RELOAD_SECONDS`, as a safety net.
 */
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { RowChange } from '../store/replication.ts';

/** Tables any change of which may change the loaded follows. */
const ALWAYS = new Set(['subscription', 'subscription_route', 'membership', 'audience_route', 'trip_instance_audience']);
const RETRY_MS = [5_000, 15_000, 60_000];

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
  /** A device change (push target, language; also every app start) waits at most this long. */
  deviceDelayMs?: number;
  /** Backoff after failed reads (default 5 s, 15 s, then every minute). */
  retryMs?: readonly number[];
}

export class SubscriptionChanges {
  readonly #o: SubscriptionChangesOptions;
  readonly #debounceMs: number;
  readonly #deviceDelayMs: number;
  readonly #retryMs: readonly number[];
  #timer: NodeJS.Timeout | null = null;
  #deviceTimer: NodeJS.Timeout | null = null;
  #failures = 0;
  #running = false;
  #again = false;
  #closed = false;
  readonly metrics = { requested: 0, reloads: 0, failures: 0 };

  constructor(o: SubscriptionChangesOptions) {
    this.#o = o;
    this.#debounceMs = o.debounceMs ?? 2000;
    this.#deviceDelayMs = o.deviceDelayMs ?? 300_000;
    this.#retryMs = o.retryMs ?? RETRY_MS;
  }

  /** A batch from the change log: asks for a reload if it may matter, pushes new follow notices. */
  apply(changes: readonly RowChange[]): void {
    let reload = false;
    let device = false;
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
      if (c.table === 'device') {
        if (followed.devices.has(String(c.row.id))) device = true;
      } else if (followed.liveTrips.has(String(c.row.trip_instance_id))) {
        reload = true;
      }
    }
    if (notices) this.#o.sendNotices();
    if (reload) this.request();
    else if (device) this.#requestLater();
  }

  /** A reload within `deviceDelayMs`; any reload before then serves it too. */
  #requestLater(): void {
    if (this.#closed || this.#deviceTimer) return;
    this.#deviceTimer = setTimeout(() => {
      this.#deviceTimer = null;
      this.request();
    }, this.#deviceDelayMs);
    this.#deviceTimer.unref();
  }

  /** Reads the follows again soon (debounced); a request during a reload runs one more after it. */
  request(delayMs = this.#debounceMs): void {
    if (this.#closed) return;
    this.metrics.requested++;
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#run();
    }, delayMs);
    this.#timer.unref();
  }

  async #run(): Promise<void> {
    if (this.#running) {
      this.#again = true;
      return;
    }
    this.#running = true;
    // This read serves a waiting device change too.
    if (this.#deviceTimer) clearTimeout(this.#deviceTimer);
    this.#deviceTimer = null;
    let failed = false;
    try {
      this.metrics.reloads++;
      await this.#o.reload();
      this.#failures = 0;
    } catch (err) {
      failed = true;
      this.metrics.failures++;
      const retryInMs = this.#retryMs[Math.min(this.#failures, this.#retryMs.length - 1)] ?? 60_000;
      this.#failures++;
      this.#o.log.warn('subscription reload after a change failed; trying again', { error: errorMessage(err), retryInS: retryInMs / 1000 });
      this.#again = false;
      this.request(retryInMs);
    } finally {
      this.#running = false;
    }
    if (this.#again && !failed) {
      this.#again = false;
      this.request();
    }
  }

  close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
    if (this.#deviceTimer) clearTimeout(this.#deviceTimer);
    this.#timer = null;
    this.#deviceTimer = null;
  }
}
