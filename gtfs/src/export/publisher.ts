/**
 * When feeds are built (server#44): some minutes after the last change to an
 * operator's timetable (channel buspilot_gtfs), every feed when the service
 * starts and once a day, which moves the 90 days on. One at a time. Files
 * that must go (a route no longer public, publishing switched off) don't
 * wait: they are looked for at each change and before every build.
 */
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { Outcome } from './publish.ts';

/** Every operator: a change that concerns them all, or one we may have missed. */
const ALL = '';
const ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface PublisherSteps {
  /** Calls onChange per notification, onConnect whenever it (re)connects; returns a stop function. */
  listen(onChange: (payload: string) => void, onConnect: () => void): Promise<() => Promise<void>>;
  operators(): Promise<string[]>;
  removeWithdrawn(): Promise<{ rebuild: string[]; failed: boolean }>;
  publish(operatorId: string): Promise<Outcome>;
}

export interface PublisherTimes {
  /** Wait after the last change. */
  delayMs: number;
  /** At most this long after the first one, however often something changes. */
  maxDelayMs: number;
  /** Wait after a failure of ours. */
  retryMs: number;
  /** Until the next daily build. */
  untilDaily: () => number;
}

export class Publisher {
  private readonly steps: PublisherSteps;
  private readonly times: PublisherTimes;
  private readonly log: Logger;
  private readonly waiting = new Map<string, { timer: NodeJS.Timeout; since: number }>();
  /** In the queue and not started: once is enough. */
  private readonly queued = new Set<string>();
  private removalQueued = false;
  private removalRetry: NodeJS.Timeout | undefined;
  private failures = 0;
  private queue: Promise<void> = Promise.resolve();
  private daily: NodeJS.Timeout | undefined;
  private relisten: NodeJS.Timeout | undefined;
  private unlisten: (() => Promise<void>) | undefined;
  private connected = false;
  private stopped = false;

  constructor(steps: PublisherSteps, times: PublisherTimes, log: Logger) {
    this.steps = steps;
    this.times = times;
    this.log = log;
  }

  async start(): Promise<void> {
    this.scheduleDaily();
    await this.connect();
  }

  /** Stops waiting and starts nothing new; resolves when the current step is done. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.daily);
    clearTimeout(this.relisten);
    clearTimeout(this.removalRetry);
    for (const w of this.waiting.values()) clearTimeout(w.timer);
    this.waiting.clear();
    await this.unlisten?.().catch(() => undefined);
    await this.queue;
  }

  /** Resolves when nothing is queued (timers aside). */
  async idle(): Promise<void> {
    let seen;
    do {
      seen = this.queue;
      await seen;
    } while (seen !== this.queue);
  }

  /** Builds every feed now; false if something failed for a reason of ours. */
  async all(): Promise<boolean> {
    const before = this.failures;
    this.enqueue(ALL);
    await this.idle();
    return this.failures === before;
  }

  private async connect(): Promise<void> {
    try {
      this.unlisten = await this.steps.listen((payload) => { this.changed(payload); }, () => {
        // Changes were missed while the connection was down. Unchanged feeds cost little.
        if (this.connected) this.changed(ALL);
        else this.enqueue(ALL);
        this.connected = true;
      });
      if (this.stopped) await this.unlisten();
    } catch (err) {
      if (this.stopped) return;
      this.log.warn('listening for timetable changes failed', { error: errorMessage(err) });
      this.relisten = setTimeout(() => { void this.connect(); }, 60_000);
    }
  }

  private scheduleDaily(): void {
    this.daily = setTimeout(() => {
      this.enqueue(ALL);
      this.scheduleDaily();
    }, this.times.untilDaily());
  }

  private changed(payload: string): void {
    if (this.stopped || (payload !== ALL && !ID.test(payload))) return;
    const since = this.waiting.get(payload)?.since ?? Date.now();
    this.wait(payload, Math.max(0, Math.min(this.times.delayMs, since + this.times.maxDelayMs - Date.now())));
    this.enqueueRemoval();
  }

  private enqueueRemoval(): void {
    if (this.removalQueued) return;
    this.removalQueued = true;
    this.then(ALL, async () => {
      this.removalQueued = false;
      await this.remove();
    });
  }

  /** Removes what must go; those operators get a new file next (`building` is about to anyway). */
  private async remove(building?: string): Promise<void> {
    const { rebuild, failed } = await this.steps.removeWithdrawn();
    for (const id of rebuild) if (id !== building) this.enqueue(id);
    if (!failed) return;
    this.failures++;
    if (this.stopped || this.removalRetry) return;
    this.removalRetry = setTimeout(() => {
      this.removalRetry = undefined;
      this.enqueueRemoval();
    }, this.times.retryMs);
  }

  private wait(id: string, ms: number): void {
    if (this.stopped) return;
    const before = this.waiting.get(id);
    clearTimeout(before?.timer);
    const timer = setTimeout(() => {
      this.waiting.delete(id);
      this.enqueue(id);
    }, ms);
    this.waiting.set(id, { timer, since: before?.since ?? Date.now() });
  }

  private enqueue(id: string): void {
    if (this.queued.has(id)) return;
    this.queued.add(id);
    this.then(id, async () => {
      this.queued.delete(id);
      if (id !== ALL) {
        await this.build(id);
        return;
      }
      await this.remove();
      for (const operator of await this.steps.operators()) this.enqueue(operator);
    });
  }

  /** Adds a step to the queue; one that throws is tried again later. */
  private then(id: string, step: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.stopped) return;
      try {
        await step();
      } catch (err) {
        this.failed(id, err);
      }
    });
  }

  private async build(id: string): Promise<void> {
    await this.remove(id);
    if (await this.steps.publish(id) !== 'retry') return;
    this.failures++;
    this.retry(id);
  }

  private failed(id: string, err: unknown): void {
    this.failures++;
    this.log.error('feed build failed', { operator: id === ALL ? 'all' : id, error: errorMessage(err) });
    this.retry(id);
  }

  /** A change that is already waiting comes sooner and does the same. */
  private retry(id: string): void {
    if (!this.waiting.has(id)) this.wait(id, this.times.retryMs);
  }
}
