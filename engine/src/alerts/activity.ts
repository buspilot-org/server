/**
 * Delivered alerts count as rider activity (server#99).
 *
 * The 90-day purge removes rider devices not seen for 90 days
 * (`device.last_seen_at`). A rider who set up a follow once and relies on
 * the alerts may not open the app for months; an alert FCM accepted keeps
 * the device. To keep writes few:
 *
 * - `record` only notes the device; `flush` (once a minute) refreshes all
 *   noted devices in one call.
 * - Each device is sent to the database at most once per `throttleS` (a day)
 *   by this process, and the database refreshes only devices not seen for a
 *   day (`private.touch_devices_on_alert`), also across processes.
 *
 * Losing a flush (crash) costs nothing: the next alert notes the device again.
 */
import type { Clock } from '../core/engine.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { RetentionStore } from './types.ts';

const BATCH = 1000;

export interface ActivityMetrics {
  devicesTouched: number;
  lastFlushAt: string | null;
}

export class ActivityRecorder {
  readonly #store: Pick<RetentionStore, 'touchDevices'>;
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #throttleMs: number;
  /** Devices to send with the next flush. */
  readonly #pending = new Set<string>();
  /** When this process last sent a device to the database (ms). */
  readonly #sent = new Map<string, number>();
  #flushing: Promise<void> | null = null;
  readonly metrics: ActivityMetrics = { devicesTouched: 0, lastFlushAt: null };

  constructor(opts: { store: Pick<RetentionStore, 'touchDevices'>; clock: Clock; log: Logger; throttleS?: number }) {
    this.#store = opts.store;
    this.#clock = opts.clock;
    this.#log = opts.log;
    this.#throttleMs = (opts.throttleS ?? 24 * 3600) * 1000;
  }

  /** FCM accepted an alert for this device. */
  record(deviceId: string): void {
    const last = this.#sent.get(deviceId);
    if (last !== undefined && this.#clock.now().getTime() - last < this.#throttleMs) return;
    this.#pending.add(deviceId);
  }

  /** Devices waiting for the next flush (tests). */
  get pendingCount(): number {
    return this.#pending.size;
  }

  /** Refreshes the noted devices; on failure they stay noted for the next flush. Never overlaps itself. */
  flush(): Promise<void> {
    this.#flushing ??= this.#flush().finally(() => { this.#flushing = null; });
    return this.#flushing;
  }

  async #flush(): Promise<void> {
    const now = this.#clock.now().getTime();
    for (const [id, at] of this.#sent) if (now - at >= this.#throttleMs) this.#sent.delete(id);
    if (this.#pending.size === 0) return;
    const ids = [...this.#pending];
    this.#pending.clear();
    for (let i = 0; i < ids.length; i += BATCH) {
      const batch = ids.slice(i, i + BATCH);
      try {
        this.metrics.devicesTouched += await this.#store.touchDevices(batch);
        for (const id of batch) this.#sent.set(id, now);
      } catch (err) {
        for (const id of ids.slice(i)) this.#pending.add(id);
        this.#log.warn('refreshing device activity failed', { devices: ids.length - i, error: errorMessage(err) });
        return;
      }
    }
    this.metrics.lastFlushAt = new Date(now).toISOString();
  }
}
