/**
 * When feeds are built (server#44): some minutes after the last change to an
 * operator's timetable (channel buspilot_gtfs), every feed when the service
 * starts and once a day, which moves the 90 days on. One at a time. Files
 * that must go (a route no longer public, publishing switched off) don't
 * wait for a build: they are looked for beside it, at each change, before and
 * after every build and every minute, which also covers a lost notification,
 * a plan that ran out and a deletion that failed.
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
  /** Operators without a finished build, for whatever reason. */
  unbuilt: () => Promise<string[]>;
  publish(operatorId: string): Promise<Outcome>;
}

export interface PublisherTimes {
  /** Wait after the last change. */
  delayMs: number;
  /** At most this long after the first one, however often something changes. */
  maxDelayMs: number;
  /** Wait after a build that failed for a reason of ours. */
  retryMs: number;
  /** Between two looks for files that must go. */
  lookMs: number;
  /** A look that takes longer (a dead connection) does not hold up the next one. */
  lookTimeoutMs: number;
  /** Until the next daily build. */
  untilDaily: () => number;
}

export class Publisher {
  private readonly steps: PublisherSteps;
  private readonly times: PublisherTimes;
  private readonly log: Logger;
  /** Off: only removes. */
  private readonly building: boolean;
  private readonly waiting = new Map<string, { timer: NodeJS.Timeout; since: number }>();
  /** In the queue and not started: once is enough. */
  private readonly queued = new Set<string>();
  /** The step running, until its retry is set. */
  private current: string | undefined;
  private looking: Promise<void> | undefined;
  /** Looks asked for; one that began after the last request answers all. */
  private asked = 0;
  private lookTimer: NodeJS.Timeout | undefined;
  private failures = 0;
  private queue: Promise<void> = Promise.resolve();
  private daily: NodeJS.Timeout | undefined;
  private relisten: NodeJS.Timeout | undefined;
  private unlisten: (() => Promise<void>) | undefined;
  private connected = false;
  private stopped = false;

  constructor(steps: PublisherSteps, times: PublisherTimes, log: Logger, building = true) {
    this.building = building;
    this.steps = steps;
    this.times = times;
    this.log = log;
  }

  async start(): Promise<void> {
    this.scheduleDaily();
    this.scheduleLook();
    await this.connect();
  }

  /** Stops waiting and starts nothing new; resolves when the current step is done. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.daily);
    clearTimeout(this.relisten);
    clearTimeout(this.lookTimer);
    for (const w of this.waiting.values()) clearTimeout(w.timer);
    this.waiting.clear();
    await this.unlisten?.().catch(() => undefined);
    await this.queue;
    await this.looking;
  }

  /** Resolves when nothing is queued (timers aside). */
  async idle(): Promise<void> {
    let seen;
    do {
      seen = this.queue;
      await seen;
      await this.looking;
    } while (seen !== this.queue || this.looking);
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
    void this.look();
  }

  private scheduleLook(): void {
    this.lookTimer = setTimeout(() => {
      void this.look().then(() => this.catchUp());
      this.scheduleLook();
    }, this.times.lookMs);
  }

  /** Queues feeds without a finished build that nothing here knows about any more. */
  private async catchUp(): Promise<void> {
    if (this.stopped || !this.building) return;
    try {
      for (const id of await this.steps.unbuilt()) {
        if (id !== this.current && !this.waiting.has(id)) this.enqueue(id);
      }
    } catch (err) {
      this.log.error('looking for feeds to build failed', { error: errorMessage(err) });
    }
  }

  /**
   * Removes what must go; those operators get a new file next. Resolves after
   * a look that began after the call.
   */
  private look(): Promise<void> {
    this.asked++;
    this.looking ??= (async () => {
      let answered: number;
      do {
        answered = this.asked;
        await this.lookOnce();
      } while (answered !== this.asked);
      this.looking = undefined;
    })();
    return this.looking;
  }

  private async lookOnce(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const { rebuild, failed } = await Promise.race([
        this.steps.removeWithdrawn(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { reject(new Error('no answer')); }, this.times.lookTimeoutMs);
        }),
      ]);
      for (const id of rebuild) this.enqueue(id);
      if (failed) this.failures++;
    } catch (err) {
      this.failures++;
      this.log.error('looking for feeds to remove failed', { error: errorMessage(err) });
    } finally {
      clearTimeout(timer);
    }
  }

  private wait(id: string, ms: number): void {
    if (this.stopped || !this.building) return;
    const before = this.waiting.get(id);
    clearTimeout(before?.timer);
    const timer = setTimeout(() => {
      this.waiting.delete(id);
      this.enqueue(id);
    }, ms);
    this.waiting.set(id, { timer, since: before?.since ?? Date.now() });
  }

  private enqueue(id: string): void {
    if (this.queued.has(id) || (id !== ALL && !this.building)) return;
    this.queued.add(id);
    this.then(id, async () => {
      if (id !== ALL) {
        // Still queued: a file removed now is built again right here.
        await this.look();
        this.queued.delete(id);
        await this.build(id);
        return;
      }
      this.queued.delete(id);
      await this.look();
      if (!this.building) return;
      for (const operator of await this.steps.operators()) this.enqueue(operator);
    });
  }

  /** Adds a step to the queue; one that throws is tried again later. */
  private then(id: string, step: () => Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.stopped) return;
      this.current = id;
      try {
        await step();
      } catch (err) {
        this.failed(id, err);
      }
      this.current = undefined;
    });
  }

  private async build(id: string): Promise<void> {
    let outcome: Outcome;
    try {
      outcome = await this.steps.publish(id);
    } finally {
      // A route may have become private during the upload.
      await this.look();
    }
    if (outcome !== 'retry') return;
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
