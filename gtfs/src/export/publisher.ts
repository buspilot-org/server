/**
 * When feeds are built (server#44): some minutes after the last change to an
 * operator's timetable (channel buspilot_gtfs), every feed when the service
 * starts and once a day, which moves the 90 days on. One at a time. A route
 * that is no longer public and a switch turned off don't wait.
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
  withdrawEnded(): Promise<void>;
  showsPrivateRoute(operatorId: string): Promise<boolean>;
  publish(operatorId: string): Promise<Outcome>;
}

export interface PublisherTimes {
  /** Wait after the last change. */
  delayMs: number;
  /** Wait after a failure of ours. */
  retryMs: number;
  /** Until the next daily build. */
  untilDaily: () => number;
}

export class Publisher {
  private readonly steps: PublisherSteps;
  private readonly times: PublisherTimes;
  private readonly log: Logger;
  private readonly waiting = new Map<string, NodeJS.Timeout>();
  private readonly checking = new Set<string>();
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
    for (const t of this.waiting.values()) clearTimeout(t);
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

  /** Builds every feed now; false if one failed for a reason of ours. */
  async all(): Promise<boolean> {
    await this.steps.withdrawEnded();
    let good = true;
    for (const id of await this.steps.operators()) {
      if (this.stopped) break;
      good = (await this.build(id)) && good;
    }
    return good;
  }

  private async connect(): Promise<void> {
    try {
      this.unlisten = await this.steps.listen((payload) => { this.changed(payload); }, () => {
        // Changes were missed while the connection was down. Unchanged feeds cost little.
        if (this.connected) this.wait(ALL, this.times.delayMs);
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
    if (this.stopped) return;
    if (payload !== ALL && !ID.test(payload)) return;
    this.wait(payload, this.times.delayMs);
    if (payload === ALL || this.checking.has(payload)) return;
    this.checking.add(payload);
    this.then(payload, async () => {
      this.checking.delete(payload);
      await this.steps.withdrawEnded();
      if (await this.steps.showsPrivateRoute(payload)) await this.build(payload);
    });
  }

  private wait(id: string, ms: number): void {
    if (this.stopped) return;
    clearTimeout(this.waiting.get(id));
    this.waiting.set(id, setTimeout(() => {
      this.waiting.delete(id);
      this.enqueue(id);
    }, ms));
  }

  private enqueue(id: string): void {
    this.then(id, async () => { await (id === ALL ? this.all() : this.build(id)); });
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

  private async build(id: string): Promise<boolean> {
    try {
      const outcome = await this.steps.publish(id);
      if (outcome === 'retry') this.retry(id);
      return outcome !== 'retry';
    } catch (err) {
      this.failed(id, err);
      return false;
    }
  }

  private failed(id: string, err: unknown): void {
    this.log.error('feed build failed', { operator: id === ALL ? 'all' : id, error: errorMessage(err) });
    this.retry(id);
  }

  /** A change that is already waiting comes sooner and does the same. */
  private retry(id: string): void {
    if (!this.waiting.has(id)) this.wait(id, this.times.retryMs);
  }
}
