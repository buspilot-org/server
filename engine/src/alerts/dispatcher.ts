/**
 * Alert dispatcher (engine.md, "Alert dispatcher").
 *
 * - Keeps the follows the engine may alert in memory, by stop and by live
 *   trip (reloaded every SUBSCRIPTION_RELOAD_SECONDS).
 * - After each processed position, evaluates the follows of the trip: each
 *   pass of the trip at a followed stop whose follow applies (scope,
 *   routes, schedule: follows.ts), and the planned stop of a followed live
 *   trip (due.ts), and, for each due alert, claims it in `alert_delivery`
 *   (`INSERT … ON CONFLICT DO NOTHING`, keyed by subscription, trip
 *   instance, run, stop_sequence and kind: a loop alerts at each pass; a
 *   live trip released for a scheduled one and started again later is a new
 *   run and is alerted again, server#9). Only the caller that inserted the
 *   row sends; the result is stored on the row. This makes every alert
 *   exactly-once across positions, retries, restarts and several engine
 *   processes. (At most once: if the engine dies between the claim and the
 *   send, that alert is lost rather than sent twice.)
 * - Failed sends are retried with backoff while the alert is still useful,
 *   then marked failed. A target FCM reports as invalid clears
 *   `device.push_token`.
 * - On each cache reload: `cancelled` alerts for trip instances staff
 *   cancelled.
 * - An alert FCM accepted counts as activity of the device (activity.ts):
 *   the 90-day purge keeps devices that still get alerts. Follow notices
 *   and the retention warning do not count.
 * - On each subscription reload: pushes new follow notices (a follow ended
 *   or lost routes, `follow_notice`) once each (`pushed_at`).
 * - Live trips: nothing once `visible_until` has passed (riders no longer
 *   see the trip); `delayed` only against planned arrival times.
 * - Routes without realtime (imported operators, server#94): every
 *   TIMETABLE_EVAL_SECONDS, `evaluateTimetables` works out from the cached
 *   timetable which followed passes are due (timetable.ts) and sends
 *   "approaching" labelled as from the timetable, claimed by subscription,
 *   trip, service date, stop_sequence and kind. No database reads.
 * - The first stop of a trip that has not started (server#133): the trip
 *   stays planned until the bus pulls away, so `evaluatePlannedStarts`
 *   (same timer) sends at the rider's lead time before the planned
 *   departure "the bus is at <stop>, leaves at 08:05" when a bus waits
 *   there (Engine.atStartStop), else "planned to leave <stop> in 5 min".
 *   A bus that comes after the lead time with nothing sent yet: "the bus is
 *   at <stop>" when it comes (`atStartStopChanged`). Both are claimed as
 *   `approaching`: one per follow, trip and pass.
 *
 * - Dry run (ALERTS_DRY_RUN, server#15): no sender. Everything above runs
 *   (claims, checks before each attempt, the text), but instead of sending,
 *   each alert is logged ("alert dry run, not sent") and stored with result
 *   `dry_run` and no `sent_at`; follow notices are claimed and logged the
 *   same way. Follows of devices without a push target are included. It
 *   uses up the alerts in the database like real sends: never run a dry-run
 *   engine against a database that another engine sends real alerts from.
 *
 * Never blocks or fails position processing: all database and FCM work runs
 * in the background, errors are logged. Logs contain IDs and results, never
 * push targets or positions.
 */
import { stopSequences } from '../core/cache.ts';
import { NO_GATE, type LoadGate } from '../core/load-gate.ts';
import type { Clock } from '../core/engine.ts';
import { addSeconds } from '../core/time.ts';
import type { StopProgress, TripInstance, TripProgress, TripRuntime } from '../core/types.ts';
import { anyOrderPlannedEnd, hasTimetable, isFinalStopState } from '../core/types.ts';
import { servedNow } from '../core/itinerary.ts';
import { defaultThresholds } from '../config.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { ImportedTimetable } from '../store/store.ts';

/**
 * Imported operators' timetables for these followed stops, one per operator;
 * none while there is no timetable file. Read lazily (server#211): each is
 * indexed and its rows let go before the next is asked for. Consumed
 * synchronously (the file may be swapped and closed across an await).
 */
export type AlertTimetables = (stopIds: readonly string[]) => Iterable<ImportedTimetable>;
/** After a failed timetable load, the same followed stops are tried again at most this often (ms), unless forced. */
export const TIMETABLE_RETRY_MS = 10 * 60_000;
import type { DueConfig } from './due.ts';
import { LATE_CHECK_S, LateChecks } from './late-checks.ts';
import { dueAlert, firstStopLeadS, isFirstStop, isMuted } from './due.ts';
import type { FollowIndex, Target } from './follows.ts';
import { indexFollows, stillApplies, targetsOf } from './follows.ts';
import { buildNoticePayload, buildPausePayload, buildPayload } from './messages.ts';
import { MAX_DELAY_S } from '../publisher-rt/match.ts';
import type { LivePass, PassLookup, PublisherFeeds, PublisherLookup, TimetableIndex, TimetablePass } from './timetable.ts';
import { duePasses, expectedAt, indexTimetable, livePass, stillDue, tripDateKey, vehicleBefore } from './timetable.ts';
import type { AlertStore, AlertVariant, PushSender, RouteInfo, SendResult, Subscription, TripObserver, TripUpdate } from './types.ts';
import { NOTICE_PAGE, kindOf } from './types.ts';

export interface AlertConfig extends DueConfig {
  /** `cancelled` alerts for trips starting within this time (s). */
  cancelLookaheadS: number;
  /** Waits between send attempts (s); attempts = length + 1. */
  retryDelaysS: number[];
  /** Concurrent FCM requests. */
  maxConcurrentSends: number;
}

export const defaultAlertConfig: Omit<AlertConfig, 'staleAfterS'> = {
  passedMaxAgeS: 10 * 60,
  delayThresholdS: 10 * 60,
  cancelLookaheadS: 24 * 3600,
  retryDelaysS: [2, 10, 30],
  maxConcurrentSends: 8,
};

export interface AlertMetrics {
  subscriptions: number;
  alertsClaimed: number;
  alertsSent: number;
  alertsFailed: number;
  /** Dry run (ALERTS_DRY_RUN): claimed and logged, not sent. Not in alertsSent. */
  alertsDryRun: number;
  /** Not sent because they were no longer useful when an attempt came up (bus left, muted, unsubscribed, trip ended). */
  alertsExpired: number;
  pushTokensCleared: number;
  noticesSent: number;
  noticesFailed: number;
  /** Dry run: follow notices claimed and logged, not sent. */
  noticesDryRun: number;
  lastSubscriptionReloadAt: string | null;
  /** Alerts claimed from the timetable (routes without realtime), also counted in alertsClaimed. */
  timetableAlertsClaimed: number;
  /** Imported operators with timetables at the followed stops (server#94; also one claimed since the file was built, whose imported timetable is ignored). */
  timetableOperators: number;
}

/** The live data of a feed is asked for this long before an alert may be due (s): enough for a first answer, and for a bus a little early. */
const PUBLISHER_AHEAD_S = 5 * 60;
const DAY_S = 24 * 3600;
/** So long a timetable alert waits for the first answer of a feed just asked (after a restart, or a new follow), if there is time (s). */
const PUBLISHER_ANSWER_S = 45;

interface Pending {
  variant: AlertVariant;
  sub: Subscription;
  /** The pass (stop_sequence) of the trip at the followed stop. */
  sequence: number;
  /** Live alerts: the trip instance; null for timetable alerts. */
  instance: TripInstance | null;
  /** Live alerts: the run of the trip instance they are for (server#9); 0 for timetable alerts. */
  run: number;
  /** Timetable alerts: the scheduled pass; null for live alerts. */
  pass: TimetablePass | null;
  eta: Date | null;
  delayS: number | null;
  /** Not sent after this. */
  expiresAt: Date;
  /** The pass is the trip's first stop: the text says when the bus leaves (server#123). */
  firstStop: boolean;
  /** At the first stop: the scheduled (or planned) departure, if known. */
  departure: Date | null;
  /** `passed`: the bus stopped at the stop before it left (server#26). */
  stopped: boolean;
  /** The first stop of a trip that has not started (server#133): from the plan, until the departure. */
  planned?: boolean;
  /** `cancelled`: the trip ran and ended early (server#237): "the bus won't come", not "cancelled". */
  endedEarly?: boolean;
}

/** Runs at most `n` tasks at a time, in FIFO order. */
export class Limiter {
  #active = 0;
  readonly #queue: (() => void)[] = [];
  readonly #n: number;
  constructor(n: number) {
    this.#n = Math.max(1, n);
  }
  async run<T>(task: () => Promise<T>): Promise<T> {
    // A finishing task hands its slot to the next waiter directly, so no
    // task starting in between can take it.
    if (this.#active >= this.#n) await new Promise<void>((resolve) => this.#queue.push(resolve));
    else this.#active++;
    try {
      return await task();
    } finally {
      const next = this.#queue.shift();
      if (next) next();
      else this.#active--;
    }
  }
}

export class AlertDispatcher implements TripObserver {
  readonly #store: AlertStore;
  /** null: dry run, nothing is sent. */
  readonly #sender: PushSender | null;
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #cfg: AlertConfig;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #limiter: Limiter;
  readonly #activity: { record(deviceId: string): void } | null;
  #index: FollowIndex = indexFollows([]);
  /** The loaded follows; by id through the index (`#current`): a map by id cost much memory with many follows (server#322). */
  #subs: readonly Subscription[] = [];
  #routes = new Map<string, RouteInfo>();
  /** Devices with any follow, loaded or not (server#243: which device changes matter), and their targets as loaded (server#502). */
  #followingDevices: ReadonlyMap<string, string | null> = new Map();
  /** Live trips a `live_trip` follow points at. */
  #followedLiveTrips: ReadonlySet<string> = new Set();
  readonly #gate: Pick<LoadGate, 'run'>;
  #subRequests = 0;
  #subReloading: Promise<void> | null = null;
  /** Notices being pushed by this process. */
  readonly #noticesInflight = new Set<string>();
  /** Keys claimed (or being claimed) by this process, per trip instance: `run:subscription:stop_sequence:kind`. */
  readonly #claimed = new Map<string, Set<string>>();
  /** Timetable alerts claimed (or being claimed) by this process: `subscription:trip:service_date:stop_sequence:kind` → forget after. */
  readonly #timetableClaimed = new Map<string, Date>();
  /** Imported operators' timetables (server#94), indexed, by operator: only the index is kept, not the rows (server#211). */
  #timetables: ReadonlyMap<string, TimetableIndex> = new Map();
  #timetableSource: AlertTimetables | null = null;
  /** Publishers' live data (server#47), or null: off. */
  #publisher: PublisherLookup | null = null;
  #publisherFeeds: PublisherFeeds | null = null;
  /**
   * What the publisher last said of the passes looked at, until no delay
   * counts any more. Cancelled, behind the bus or left out stays so when the
   * feed is no longer asked or falls silent: the timetable must not announce
   * the pass after all. A delay only tells until when a cancellation matters.
   */
  readonly #lastSaid = new Map<string, { said: LivePass; until: Date }>();
  readonly #lateChecks = new LateChecks();
  /** Feeds with a pass whose alert is due soon and not sent yet, as of the last evaluation. */
  #feedsWanted: ReadonlySet<string> = new Set();
  /** Since when each of them is wanted without a break. */
  readonly #wantedSince = new Map<string, Date>();
  /** True for an operator with its own (Office) timetable: claimed after the file was built, its imported one is ignored. */
  #ownTimetable: (operatorId: string) => boolean = () => false;
  /** The followed stops the current timetables were loaded for (or failed to load for). */
  #timetableKey = '';
  /** When loading the timetables for `#timetableKey` last failed: tried again only after TIMETABLE_RETRY_MS, unless forced. */
  #timetableFailedAt: number | null = null;
  /** `trip_id:service_date` of the trip instances the engine has: those trips get live alerts, not timetable ones. */
  #instanceTrips = new Set<string>();
  /** Trips that have not started (planned), from the last cache reload until they start (server#133). */
  #planned = new Map<string, { instance: TripInstance; run: number }>();
  /** The bus waiting at a planned trip's first stop, if any (Engine.atStartStop). */
  readonly #atStartStop: (tripInstanceId: string) => { sequence: number } | undefined;
  /** Latest state per trip instance, to drop retries of alerts that are no longer useful. */
  readonly #latest = new Map<string, { status: TripProgress['status']; run: number; stops: readonly StopProgress[] }>();
  /** Push targets FCM rejected, by device, until the next subscription reload. */
  readonly #invalidTargets = new Map<string, string>();
  readonly #inflight = new Set<Promise<void>>();
  readonly metrics: AlertMetrics = {
    subscriptions: 0,
    alertsClaimed: 0,
    alertsSent: 0,
    alertsFailed: 0,
    alertsDryRun: 0,
    alertsExpired: 0,
    pushTokensCleared: 0,
    noticesSent: 0,
    noticesFailed: 0,
    noticesDryRun: 0,
    lastSubscriptionReloadAt: null,
    timetableAlertsClaimed: 0,
    timetableOperators: 0,
  };

  constructor(opts: {
    store: AlertStore;
    /** null: dry run (ALERTS_DRY_RUN): claims and logs each alert, never sends. */
    sender: PushSender | null;
    clock: Clock;
    log: Logger;
    config: AlertConfig;
    sleep?: (ms: number) => Promise<void>;
    /** Told about each device FCM accepted an alert for (delivered alerts count as activity, server#99). */
    activity?: { record(deviceId: string): void };
    /** The bus waiting at the first stop of a planned trip (Engine.atStartStop); without it, planned trips only get "planned to leave". */
    atStartStop?: (tripInstanceId: string) => { sequence: number } | undefined;
    /** One large load at a time with the engine's cache and the live API (server#324). */
    loadGate?: Pick<LoadGate, 'run'>;
  }) {
    this.#store = opts.store;
    this.#gate = opts.loadGate ?? NO_GATE;
    this.#sender = opts.sender;
    this.#clock = opts.clock;
    this.#log = opts.log;
    this.#cfg = opts.config;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#limiter = new Limiter(opts.config.maxConcurrentSends);
    this.#activity = opts.activity ?? null;
    this.#atStartStop = opts.atStartStop ?? (() => undefined);
  }

  /** Dry run: alerts are claimed and logged, never sent. */
  get dryRun(): boolean {
    return this.#sender === null;
  }

  async reloadSubscriptions(): Promise<void> {
    // Several callers (start, the timer, changes): one load at a time, and a
    // call during a load gets one more after it (it may have read the
    // database before the change), as the engine's reload does.
    this.#subRequests++;
    if (this.#subReloading) return this.#subReloading;
    const run: Promise<void> = (async () => {
      for (;;) {
        const seen = this.#subRequests;
        await this.#gate.run(() => this.#reloadSubscriptionsOnce());
        // Done in the same step as the check: a call after it starts a new run.
        if (this.#subRequests === seen) {
          this.#subReloading = null;
          break;
        }
      }
    })().finally(() => { if (this.#subReloading === run) this.#subReloading = null; });
    this.#subReloading = run;
    return run;
  }

  async #reloadSubscriptionsOnce(): Promise<void> {
    const { subscriptions: subs, routes, followingDevices } = await this.#store.loadSubscriptions({ withoutPushTarget: this.dryRun });
    this.#index = indexFollows(subs);
    this.#lateChecks.reloaded(this.#subs, subs);
    this.#subs = subs;
    this.#followingDevices = new Map([
      ...subs.map((s): [string, null] => [s.deviceId, null]),
      ...(followingDevices ?? []).map((d): [string, string] => [d.deviceId, d.target]),
    ]);
    this.#followedLiveTrips = new Set(subs.flatMap((s) => (s.scope === 'live_trip' && s.tripInstanceId !== null ? [s.tripInstanceId] : [])));
    this.#routes = new Map(routes.map((r) => [r.id, r]));
    this.#invalidTargets.clear();
    this.metrics.subscriptions = subs.length;
    this.metrics.lastSubscriptionReloadAt = this.#clock.now().toISOString();
    this.refreshTimetables();
    this.#sendNotices();
    this.#sendPausePushes();
  }

  /** Which device and live trip changes may change the loaded follows (alerts/subscription-changes.ts). */
  followedNow(): { devices: Pick<ReadonlySet<string>, 'has'>; liveTrips: ReadonlySet<string> } {
    return { devices: this.#followingDevices, liveTrips: this.#followedLiveTrips };
  }

  /** Whether one of the devices has another push target or language than the loaded follows (server#502). */
  async targetsChanged(deviceIds: readonly string[]): Promise<boolean> {
    const now = await this.#store.loadDeviceTargets(deviceIds);
    return now.some((d) => this.#followingDevices.has(d.deviceId) && this.#followingDevices.get(d.deviceId) !== d.target);
  }

  /** Pushes new follow notices now (a notice was written; also done after every reload). */
  sendNotices(): void {
    this.#sendNotices();
  }

  /**
   * Pushes that the live times of followed stops are paused (server#260),
   * after every reload: the database marks the follows, which asks for one.
   * Claimed, then sent once without retries, like the notices (the app shows
   * the note anyway).
   */
  #sendPausePushes(): void {
    this.#track((async () => {
      for (const p of await this.#store.loadPausePushes()) {
        this.#track((async () => {
          const untilNightS = await this.#store.claimPausePush(p.deviceId, p.operatorId);
          if (untilNightS === null) return;
          const payload = buildPausePayload(p, untilNightS, this.#clock.now());
          const sender = this.#sender;
          if (sender === null) {
            this.metrics.noticesDryRun++;
            this.#log.info('pause notice dry run, not sent', { operatorId: p.operatorId, title: payload.notification.title, body: payload.notification.body });
            return;
          }
          const res = await this.#limiter.run(() => sender.send({ target: p.pushToken, payload }));
          if (res.ok) {
            this.metrics.noticesSent++;
            this.#log.info('pause notice sent', { operatorId: p.operatorId });
          } else {
            this.metrics.noticesFailed++;
            this.#log.warn('pause notice send failed', { operatorId: p.operatorId, code: res.code });
            if (res.invalidTarget) await this.#store.clearPushToken(p.deviceId, p.pushToken);
          }
        })());
      }
    })());
  }

  /**
   * Pushes follow notices not pushed yet, each once: claimed by setting
   * `pushed_at` (also across processes), then sent once without retries
   * (the rider app shows the notice anyway).
   */
  #sendNotices(): void {
    const work = (async () => {
      const notices = await this.#store.loadNotices();
      let claimed = 0;
      const page: Promise<void>[] = [];
      for (const n of notices) {
        if (this.#noticesInflight.has(n.id)) continue;
        this.#noticesInflight.add(n.id);
        const one = (async () => {
          try {
            if (!(await this.#store.claimNotice(n.id))) return;
            claimed++;
            const sender = this.#sender;
            if (sender === null) {
              this.metrics.noticesDryRun++;
              const { title, body } = buildNoticePayload(n).notification;
              this.#log.info('follow notice dry run, not sent', { noticeId: n.id, reason: n.reason, title, body });
              return;
            }
            const res = await this.#limiter.run(() => sender.send({ target: n.pushToken, payload: buildNoticePayload(n) }));
            if (res.ok) {
              this.metrics.noticesSent++;
              this.#log.info('follow notice sent', { noticeId: n.id, reason: n.reason });
            } else {
              this.metrics.noticesFailed++;
              this.#log.warn('follow notice send failed', { noticeId: n.id, code: res.code });
              if (res.invalidTarget) await this.#store.clearPushToken(n.deviceId, n.pushToken);
            }
          } finally {
            this.#noticesInflight.delete(n.id);
          }
        })();
        page.push(one);
        this.#track(one);
      }
      // A new timetable can write more at once than one load returns.
      if (notices.length >= NOTICE_PAGE) {
        await Promise.allSettled(page);
        if (claimed > 0) this.#sendNotices();
      }
    })();
    this.#track(work);
  }

  /** Resolves once all claims and sends started so far are done (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight]);
  }

  tripUpdated(u: TripUpdate): void {
    try {
      const run = u.progress.run;
      this.#latest.set(u.instance.id, { status: u.progress.status, run, stops: u.progress.stops });
      // A live trip a scheduled one took over goes back to planned (takeover), as a new run: alerted from the plan again.
      if (u.progress.status === 'planned') this.#planned.set(u.instance.id, { instance: u.instance, run });
      else this.#planned.delete(u.instance.id);
      const targets = this.#targetsOf(u.instance);
      const now = this.#clock.now();
      if (targets.length === 0 || hidden(u.instance, now)) return;
      const sequences = stopSequences(u.instance);
      const from = u.instance.itinerary?.anyOrderFrom;
      const anyOrder = from === undefined ? undefined : sequences.slice(from);
      for (const { sub, sequence } of targets) {
        // The first stop counts to the departure and says 出発 only when the plan
        // has one (a live trip on a pattern without a planned start has no times:
        // its ETA is an arrival).
        const departure = isFirstStop(sequences, sequence) ? scheduledDeparture(u.instance, sequence) : null;
        const firstStop = departure !== null;
        const due = dueAlert({
          sub,
          sequence,
          sequences,
          tripStatus: u.progress.status,
          stops: u.progress.stops,
          etas: u.etas,
          ...(anyOrder === undefined ? {} : { anyOrder }),
          ...(u.latest === undefined ? {} : { latest: u.latest }),
          scheduledArrival: scheduledArrival(u.instance, sequence),
          scheduledDeparture: departure,
          offRoute: u.progress.offRouteSince !== null,
          fixAt: u.fixAt,
          now,
          approachingClaimed: this.#isClaimed(u.instance.id, run, sub, sequence, 'approaching'),
        }, this.#cfg);
        if (due === null) continue;
        const expiresAt = due.variant === 'passed'
          ? addSeconds(due.leftAt ?? now, this.#cfg.passedMaxAgeS)
          // Approaching, arrived, delayed: useful until the bus leaves the stop (checked before each attempt), at most 30 min.
          : addSeconds(now, 30 * 60);
        this.#dispatch({
          variant: due.variant, sub, sequence, instance: u.instance, run, pass: null, eta: due.eta, delayS: due.delayS, expiresAt,
          firstStop, departure, stopped: due.stopped ?? false,
        });
      }
    } catch (err) {
      this.#log.error('alert evaluation failed', { tripInstanceId: u.instance.id, error: errorMessage(err) });
    }
  }

  /** After a cache reload: forget trips that left the cache, send `cancelled` alerts. */
  tripsReloaded(trips: Iterable<TripRuntime>): void {
    try {
      const seen = new Set<string>();
      const instanceTrips = new Set<string>();
      const planned = new Map<string, { instance: TripInstance; run: number }>();
      const now = this.#clock.now();
      for (const tr of trips) {
        seen.add(tr.instance.id);
        if (tr.progress.status === 'planned') planned.set(tr.instance.id, { instance: tr.instance, run: tr.progress.run });
        if (tr.instance.tripId !== null) instanceTrips.add(tripDateKey(tr.instance.tripId, tr.instance.serviceDate));
        // Trips completed by the tick or taken over from the database: retries see it.
        if (this.#latest.has(tr.instance.id)) this.#latest.set(tr.instance.id, { status: tr.progress.status, run: tr.progress.run, stops: tr.progress.stops });
        if (tr.progress.status === 'cancelled') this.#cancelled(tr.instance, tr.progress, now);
      }
      for (const id of [...this.#claimed.keys()]) if (!seen.has(id)) this.#claimed.delete(id);
      for (const id of [...this.#latest.keys()]) if (!seen.has(id)) this.#latest.delete(id);
      this.#instanceTrips = instanceTrips;
      this.#planned = planned;
    } catch (err) {
      this.#log.error('alert evaluation failed', { error: errorMessage(err) });
    }
  }

  /**
   * Some trips changed in the database (the change log, server#283): as
   * tripsReloaded, for these trips only. A cancelled one sends its
   * `cancelled` alerts now (claims keep them to one per pass).
   */
  tripsChanged(trips: readonly TripRuntime[], removed: readonly string[]): void {
    try {
      const now = this.#clock.now();
      for (const tr of trips) {
        if (tr.progress.status === 'planned') this.#planned.set(tr.instance.id, { instance: tr.instance, run: tr.progress.run });
        else this.#planned.delete(tr.instance.id);
        if (tr.instance.tripId !== null) this.#instanceTrips.add(tripDateKey(tr.instance.tripId, tr.instance.serviceDate));
        if (this.#latest.has(tr.instance.id)) this.#latest.set(tr.instance.id, { status: tr.progress.status, run: tr.progress.run, stops: tr.progress.stops });
        if (tr.progress.status === 'cancelled') this.#cancelled(tr.instance, tr.progress, now);
      }
      for (const id of removed) {
        this.#claimed.delete(id);
        this.#latest.delete(id);
        this.#planned.delete(id);
      }
    } catch (err) {
      this.#log.error('alert evaluation failed', { error: errorMessage(err) });
    }
  }

  /** Replaces the timetables: each is indexed as it comes, so only one operator's rows are in memory at a time (server#211). */
  timetablesReloaded(timetables: Iterable<ImportedTimetable>): void {
    const indexes = new Map<string, TimetableIndex>();
    for (const t of timetables) indexes.set(t.operatorId, indexTimetable(t));
    this.#timetables = indexes;
    this.metrics.timetableOperators = indexes.size;
  }

  /**
   * Imported timetables come from the timetable file (server#173): only for
   * the stops riders follow, asked again when those change
   * (reloadSubscriptions) or the file does (`refreshTimetables(true)`).
   */
  useTimetables(source: AlertTimetables, ownTimetable?: (operatorId: string) => boolean): void {
    this.#timetableSource = source;
    if (ownTimetable) this.#ownTimetable = ownTimetable;
    this.refreshTimetables(true);
  }

  /** Timetable alerts follow the delays publishers give (server#47). */
  usePublisher(lookup: PublisherLookup, feeds: PublisherFeeds | null = null): void {
    this.#publisher = lookup;
    this.#publisherFeeds = feeds;
  }

  /** What is known of a pass: what the publisher says now, else what it settled before. */
  #said(tripRef: string, serviceDate: string, sequence: number, was?: (delayS: number) => void): LivePass | null {
    const key = `${tripRef}@${serviceDate}#${String(sequence)}`;
    const run = this.#publisher?.(tripRef, serviceDate);
    let now = livePass(run, sequence);
    const last = this.#lastSaid.get(key)?.said ?? null;
    if (now === null) {
      if (last?.kind === 'expected') was?.(last.delayS);
      if (last === null || last.kind === 'expected') return null;
      // Taken back: the run is listed again without it, or fresh trip updates no longer have the
      // cancellation. A bus that went past just disappears from them: that stays, unless its vehicle
      // is seen before the stop (it may have named the last stop of the trip before).
      const takenBack = run ? run.predictedAt !== null || (last.kind === 'none' && last.behind && vehicleBefore(run, sequence)) : last.kind === 'cancelled' && this.#publisherFeeds?.speaks(feedKeyOf(tripRef)) === true;
      if (!takenBack) return last;
      this.#lastSaid.delete(key);
      return null;
    }
    if (now.kind === 'cancelled' && last !== null && last.kind !== 'none') now = { kind: 'cancelled', delayS: last.delayS };
    this.#lastSaid.set(key, { said: now, until: addSeconds(this.#clock.now(), MAX_DELAY_S + DAY_S) });
    return now;
  }

  /** Feeds whose live data the alerts of the next minutes need (feed keys). */
  feedsWanted(): ReadonlySet<string> {
    return this.#feedsWanted;
  }

  refreshTimetables(force = false): void {
    const source = this.#timetableSource;
    if (!source) return;
    const stops = [...new Set(this.#subs
      .filter((s) => s.scope !== 'live_trip' && s.scope !== 'audience')
      .map((s) => s.stopId))].sort();
    const key = stops.join(',');
    const failedAt = this.#timetableFailedAt;
    if (!force && key === this.#timetableKey && (failedAt === null || this.#clock.now().getTime() - failedAt < TIMETABLE_RETRY_MS)) return;
    // Let the previous timetables go first, so the old and the new are not in memory together (server#211).
    this.#timetables = new Map();
    this.metrics.timetableOperators = 0;
    try {
      this.timetablesReloaded(source(stops));
      this.#timetableKey = key;
      this.#timetableFailedAt = null;
    } catch (err) {
      // The previous timetables are gone (let go before loading): no timetable alerts until a load succeeds,
      // tried again when the file or the followed stops change, else after TIMETABLE_RETRY_MS.
      this.#timetableKey = key;
      this.#timetableFailedAt = this.#clock.now().getTime();
      this.#log.error('timetables for alerts not loaded', { error: errorMessage(err) });
    }
  }

  #timetableIndex(operatorId: string): TimetableIndex | undefined {
    return this.#ownTimetable(operatorId) ? undefined : this.#timetables.get(operatorId);
  }

  /**
   * Timetable-based alerts (server#94): the follows of imported operators'
   * stops whose next scheduled pass is due now. In memory only (no database
   * reads); a due pass is claimed once by this process.
   */
  evaluateTimetables(): void {
    try {
      const now = this.#clock.now();
      for (const [key, until] of this.#timetableClaimed) if (until < now) this.#timetableClaimed.delete(key);
      for (const [key, s] of this.#lastSaid) if (s.until < now) this.#lastSaid.delete(key);
      const wanted = new Set<string>();
      const maybeLate = new Set<string>();
      this.#feedsWanted = wanted;
      if (this.#timetables.size === 0) return;
      for (const sub of this.#subs) {
        if (sub.scope === 'live_trip' || !this.#timetables.has(sub.operatorId)) continue;
        const idx = this.#timetableIndex(sub.operatorId);
        if (idx === undefined) continue;
        // How late the bus just looked up was when the publisher last mentioned it (s).
        let wasLateS = 0;
        const publisher: PassLookup | undefined = this.#publisher === null ? undefined : (ref, date, sequence) => {
          wasLateS = 0;
          return this.#said(ref, date, sequence, (s) => { wasLateS = s; });
        };
        const feeds = sub.feedKey === undefined || isMuted(sub, now) || this.#publisherFeeds?.tellsDelays(sub.feedKey) !== true ? null : this.#publisherFeeds;
        // Buses past their planned time that nothing is known of now (server#501).
        const found = { open: false, coming: false };
        const passes = duePasses(sub, idx, now, this.#instanceTrips, publisher, publisher ? PUBLISHER_AHEAD_S : 0, feeds === null ? undefined : (tripId, serviceDate, sequence, atMs) => {
          // It may have become later still since.
          const expected = wasLateS > 0 && atMs + (wasLateS + LATE_CHECK_S) * 1000 > now.getTime();
          if ((!expected && this.#lateChecks.settled(sub, atMs)) || this.#timetableClaimed.has(passKey(sub, { tripId, serviceDate }, sequence, 'approaching'))) return;
          if (expected) found.coming = true;
          else found.open = true;
        });
        if (feeds === null) this.#lateChecks.paused(sub);
        else if (sub.feedKey !== undefined) {
          const ask = this.#lateChecks.evaluated(sub, found.open, feeds.speaks(sub.feedKey), now);
          if (ask || found.coming) maybeLate.add(sub.feedKey);
        }
        for (const pass of passes) {
          // Also after "cancelled" or "left out": the publisher may take it back while the bus is still to come.
          if (sub.feedKey !== undefined && publisher && !this.#timetableClaimed.has(passKey(sub, pass, pass.sequence, 'approaching'))) wanted.add(sub.feedKey);
          if (pass.triggerAt <= now && pass.live?.kind !== 'none' && !this.#awaitsAnswer(sub, pass, now)) this.#dispatch(pendingPass(sub, pass));
        }
      }
      // After those with an alert due soon: feeds are asked in this order.
      for (const key of maybeLate) wanted.add(key);
      for (const key of this.#wantedSince.keys()) if (!wanted.has(key)) this.#wantedSince.delete(key);
      for (const key of wanted) if (!this.#wantedSince.has(key)) this.#wantedSince.set(key, now);
    } catch (err) {
      this.#log.error('timetable alert evaluation failed', { error: errorMessage(err) });
    }
  }

  /** The timetable would speak, but the feed was only just asked and may know better. */
  #awaitsAnswer(sub: Subscription, pass: TimetablePass, now: Date): boolean {
    if (pass.live !== null || sub.feedKey === undefined || this.#publisherFeeds?.awaits(sub.feedKey) !== true) return false;
    const waitedS = (now.getTime() - (this.#wantedSince.get(sub.feedKey) ?? now).getTime()) / 1000;
    return waitedS < PUBLISHER_ANSWER_S && pass.at > addSeconds(now, 2 * PUBLISHER_ANSWER_S);
  }

  /**
   * The first stop of trips that have not started (server#133): every
   * TIMETABLE_EVAL_SECONDS, the follows whose lead time before the planned
   * departure is reached. In memory only.
   */
  evaluatePlannedStarts(): void {
    try {
      const now = this.#clock.now();
      for (const planned of this.#planned.values()) this.#plannedStart(planned.instance, planned.run, now);
    } catch (err) {
      this.#log.error('first stop alert evaluation failed', { error: errorMessage(err) });
    }
  }

  /** A bus came to (or left) a planned trip's first stop: one that comes after the lead time is told at once. */
  atStartStopChanged(instance: TripInstance): void {
    try {
      const current = this.#planned.get(instance.id);
      if (current !== undefined) this.#plannedStart(current.instance, current.run, this.#clock.now());
    } catch (err) {
      this.#log.error('first stop alert evaluation failed', { tripInstanceId: instance.id, error: errorMessage(err) });
    }
  }

  #plannedStart(instance: TripInstance, run: number, now: Date): void {
    if (hidden(instance, now)) return;
    const sequences = stopSequences(instance);
    for (const { sub, sequence } of this.#targetsOf(instance)) {
      if (!isFirstStop(sequences, sequence) || isMuted(sub, now)) continue;
      const departure = scheduledDeparture(instance, sequence);
      if (departure === null || departure <= now) continue;
      if (departure.getTime() - now.getTime() > firstStopLeadS(sub) * 1000) continue;
      const here = this.#atStartStop(instance.id)?.sequence === sequence;
      this.#dispatch({
        variant: here ? 'arrived' : 'approaching', sub, sequence, instance, run, pass: null, eta: here ? null : departure, delayS: null,
        expiresAt: departure, firstStop: true, departure, stopped: false, planned: true,
      });
    }
  }

  #targetsOf(instance: TripInstance): Target[] {
    return targetsOf(this.#index, instance);
  }

  #cancelled(instance: TripInstance, progress: TripProgress, now: Date): void {
    if ((instance.startAt.getTime() - now.getTime()) / 1000 > this.#cfg.cancelLookaheadS || hidden(instance, now)) return;
    this.#latest.set(instance.id, { status: progress.status, run: progress.run, stops: progress.stops });
    // One cancelled alert per follow and trip: on a loop, only the first pass not yet served.
    const told = new Set<string>();
    // Of the last stops in any order, the one the bus stands at is served: nobody waits there in vain (server#516).
    const here = instance.itinerary === null ? null : servedNow(instance.itinerary, progress.stops, defaultThresholds);
    for (const { sub, sequence } of this.#targetsOf(instance)) {
      if (here?.has(sequence) === true) continue;
      const state = progress.stops.find((s) => s.sequence === sequence)?.state;
      if (told.has(sub.id) || state === undefined || isFinalStopState(state) || isMuted(sub, now)) continue;
      told.add(sub.id);
      // A trip that ran: every stop not yet served (it may run late). A trip
      // that never started: not once the bus would have been there already
      // (a live trip without planned times: until the end of its service day).
      const scheduled = scheduledArrival(instance, sequence) ?? instance.endAt;
      const started = progress.startedAt !== null;
      if (!started && scheduled <= now) continue;
      let expiresAt = started && scheduled < addSeconds(now, 30 * 60) ? addSeconds(now, 30 * 60) : scheduled;
      if (instance.visibleUntil !== null && instance.visibleUntil < expiresAt) expiresAt = instance.visibleUntil;
      this.#dispatch({
        variant: 'cancelled', sub, sequence, instance, run: progress.run, pass: null, eta: null, delayS: null, expiresAt,
        firstStop: false, departure: null, stopped: false, endedEarly: started,
      });
    }
  }

  #key(run: number, sub: Subscription, sequence: number, kind: string): string {
    return `${run}:${sub.id}:${sequence}:${kind}`;
  }

  #isClaimed(tripInstanceId: string, run: number, sub: Subscription, sequence: number, kind: string): boolean {
    return this.#claimed.get(tripInstanceId)?.has(this.#key(run, sub, sequence, kind)) ?? false;
  }

  #dispatch(p: Pending): void {
    const kind = kindOf(p.variant);
    const { pass } = p;
    let claimed: { add(): void; remove(): void; has(): boolean };
    if (pass !== null) {
      const key = passKey(p.sub, pass, p.sequence, kind);
      claimed = {
        // Kept until the pass is over: the database refuses it again anyway.
        // With live data the bus can still become later: until no delay counts any more.
        add: () => { this.#timetableClaimed.set(key, pass.live === null && this.#publisher === null ? p.expiresAt : addSeconds(pass.at, MAX_DELAY_S)); },
        remove: () => { this.#timetableClaimed.delete(key); },
        has: () => this.#timetableClaimed.has(key),
      };
    } else if (p.instance !== null) {
      const tripId = p.instance.id;
      const key = this.#key(p.run, p.sub, p.sequence, kind);
      let set = this.#claimed.get(tripId);
      if (!set) {
        set = new Set();
        this.#claimed.set(tripId, set);
      }
      const s = set;
      claimed = { add: () => { s.add(key); }, remove: () => { s.delete(key); }, has: () => s.has(key) };
    } else {
      return;
    }
    if (claimed.has()) return;
    claimed.add();
    const fields = this.#fields(p);
    const work = (async () => {
      let id: string | null;
      try {
        id = await this.#store.claimDelivery({
          operatorId: p.sub.operatorId, subscriptionId: p.sub.id, tripInstanceId: p.instance?.id ?? null, run: p.run,
          ...(pass ? { timetable: { tripId: pass.tripId, serviceDate: pass.serviceDate, ...(p.sub.byRef && pass.tripRef ? { tripRef: pass.tripRef } : {}) } } : {}),
          stopSequence: p.sequence, kind,
        });
      } catch (err) {
        // Not claimed: the next position (or timetable evaluation) tries again.
        claimed.remove();
        this.#log.warn('alert claim failed', { ...fields, subscriptionId: p.sub.id, kind, error: errorMessage(err) });
        return;
      }
      if (id === null) return; // Sent before (another process, or before a restart).
      this.metrics.alertsClaimed++;
      if (pass) this.metrics.timetableAlertsClaimed++;
      await this.#deliver(id, p);
    })();
    this.#track(work);
  }

  /** IDs for the log: the trip instance, or the timetable trip and service date. */
  #fields(p: Pending): Record<string, string> {
    return p.pass
      ? { tripId: p.pass.tripId, serviceDate: p.pass.serviceDate, source: p.pass.live === null ? 'timetable' : 'publisher' }
      : { tripInstanceId: p.instance?.id ?? '' };
  }

  #track(work: Promise<void>): void {
    const tracked = work.catch((err: unknown) => {
      this.#log.error('alert delivery failed', { error: errorMessage(err) });
    }).finally(() => this.#inflight.delete(tracked));
    this.#inflight.add(tracked);
  }

  /**
   * The follow as loaded now, or undefined if it is gone: looked up among the
   * follows of its stop (or live trip), which a follow never changes.
   */
  #current(sub: Subscription): Subscription | undefined {
    const list = sub.scope === 'live_trip'
      ? (sub.tripInstanceId === null ? undefined : this.#index.byTripInstance.get(sub.tripInstanceId))
      : this.#index.byStop.get(sub.stopId);
    return list?.find((s) => s.id === sub.id);
  }

  /**
   * Checked right before each attempt (also after waiting for a send slot or
   * a retry): the alert is still useful. Not expired; the follow still
   * exists, still applies to the trip (scope, routes, schedule), may still
   * be alerted and is not muted (it is taken fresh from the last reload,
   * with its current push target); for approaching, arrived and
   * delayed, the trip is still active and the bus has not left the stop. An
   * approaching alert whose bus has arrived meanwhile becomes "the bus is at
   * your stop" (same key).
   */
  #check(p: Pending, now: Date): Pending | null {
    // A bus with live data may have become later since: stillDue decides below.
    if (p.pass === null && now > p.expiresAt) return null;
    const sub = this.#current(p.sub);
    if (sub === undefined) return null;
    if (p.pass !== null) {
      // Timetable alerts: the pass is still in the timetable and still ahead (timetable.ts).
      // What the publisher says now: a new delay, cancelled, or the bus is past the stop.
      const said = this.#publisher && p.pass.tripRef !== undefined ? this.#said(p.pass.tripRef, p.pass.serviceDate, p.pass.sequence) : null;
      if (said?.kind === 'none' || (p.variant === 'cancelled') !== (said?.kind === 'cancelled')) return null;
      const pass = { ...p.pass, live: said };
      return stillDue(pass, sub, this.#timetableIndex(sub.operatorId), now) ? pendingPass(sub, pass) : null;
    }
    if (p.instance === null || !stillApplies(sub, p.instance, p.sequence)) return null;
    if (isMuted(sub, now) || (p.variant === 'passed' && !sub.notifyPassed)) return null;
    if (hidden(p.instance, now)) return null;
    if (p.planned === true) {
      // Still planned (the bus has not left) and before the departure; the bus there or not decides the text.
      // The departure as now loaded (a reload may have changed the plan).
      // The same run: one that started (and was released again) meanwhile has its own alerts.
      const planned = this.#planned.get(p.instance.id);
      const instance = planned?.run === p.run ? planned.instance : undefined;
      const departure = instance === undefined ? null : scheduledDeparture(instance, p.sequence);
      if (instance === undefined || departure === null || departure <= now) return null;
      const here = this.#atStartStop(instance.id)?.sequence === p.sequence;
      const current = { ...p, sub, instance, departure, expiresAt: departure };
      return here ? { ...current, variant: 'arrived', eta: null } : { ...current, variant: 'approaching', eta: departure };
    }
    if (p.variant === 'passed' || p.variant === 'cancelled') return { ...p, sub, instance: p.instance };
    const trip = this.#latest.get(p.instance.id);
    // Not for a released run: the trip running now (if it runs) is another run (server#9).
    if (trip?.status !== 'active' || trip.run !== p.run) return null;
    const state = trip.stops.find((s) => s.sequence === p.sequence)?.state;
    if (state === 'upcoming' || state === 'approaching') return p.variant === 'arrived' ? null : { ...p, sub };
    if (state !== 'arrived') return null;
    if (p.variant === 'approaching') return { ...p, sub, variant: 'arrived', eta: null };
    return p.variant === 'arrived' ? { ...p, sub } : null;
  }

  async #deliver(id: string, first: Pending): Promise<void> {
    const delays = this.#cfg.retryDelaysS;
    let p = first;
    const fields = { alertId: id, ...this.#fields(p), kind: p.variant };
    for (let attempt = 0; ; attempt++) {
      const res = await this.#limiter.run(async (): Promise<SendResult | 'expired' | 'invalid_token' | 'dry_run'> => {
        const now = this.#clock.now();
        const current = this.#check(p, now);
        if (current === null) return 'expired';
        p = current;
        // Never set in a dry run (nothing is sent).
        if (this.#invalidTargets.get(p.sub.deviceId) === p.sub.pushToken) return 'invalid_token';
        const payload = this.#payload(p, id, now);
        if (payload === null) return 'expired';
        if (this.#sender === null) {
          // The text the rider would have got; never the push target.
          const { title, body } = payload.notification;
          this.#log.info('alert dry run, not sent', { ...fields, kind: p.variant, subscriptionId: p.sub.id, stopSequence: p.sequence, title, body });
          return 'dry_run';
        }
        return this.#sender.send({ target: p.sub.pushToken, payload });
      });
      if (res === 'dry_run') {
        this.metrics.alertsDryRun++;
        await this.#finish(id, null, 'dry_run');
        return;
      }
      if (res === 'expired') {
        this.metrics.alertsExpired++;
        await this.#finish(id, null, 'expired');
        this.#log.info('alert no longer useful, not sent', { ...fields, attempts: attempt });
        return;
      }
      if (res === 'invalid_token') {
        await this.#finish(id, null, 'invalid_token');
        return;
      }
      if (res.ok) {
        this.metrics.alertsSent++;
        this.#activity?.record(p.sub.deviceId);
        await this.#finish(id, this.#clock.now(), 'sent');
        this.#log.info('alert sent', { ...fields, kind: p.variant });
        return;
      }
      if (res.invalidTarget) {
        const target = p.sub.pushToken;
        this.metrics.alertsFailed++;
        this.#invalidTargets.set(p.sub.deviceId, target);
        await this.#finish(id, null, 'invalid_token');
        try {
          await this.#store.clearPushToken(p.sub.deviceId, target);
          this.metrics.pushTokensCleared++;
        } catch (err) {
          this.#log.warn('clearing an invalid push token failed', { ...fields, error: errorMessage(err) });
        }
        this.#log.info('alert not sent: push target invalid, cleared', { ...fields, code: res.code });
        return;
      }
      const wait = delays[attempt];
      if (!res.retryable || wait === undefined) {
        this.metrics.alertsFailed++;
        await this.#finish(id, null, `failed: ${res.code}`);
        // Not retryable: usually configuration (wrong project, key without permission) or a malformed message.
        const level = res.retryable ? 'warn' : 'error';
        this.#log[level]('alert send failed', { ...fields, code: res.code, attempts: attempt + 1 });
        return;
      }
      await this.#sleep(Math.max(wait, res.retryAfterS ?? 0) * 1000);
    }
  }

  #payload(p: Pending, deliveryId: string, now: Date): ReturnType<typeof buildPayload> | null {
    const ttlS = (p.expiresAt.getTime() - now.getTime()) / 1000;
    const common = {
      variant: p.variant, sub: p.sub, sequence: p.sequence, eta: p.eta, delayS: p.delayS, deliveryId, now, ttlS,
      firstStop: p.firstStop, departure: p.departure, stopped: p.stopped, planned: p.planned === true,
      endedEarly: p.endedEarly === true,
    };
    if (p.pass !== null) {
      // A follow by ref (server#174): the stop's and route's names from the timetable file.
      const idx = p.sub.byRef ? this.#timetableIndex(p.sub.operatorId) : undefined;
      const stopName = idx?.stopNames.get(p.sub.stopId);
      return buildPayload({
        ...common, ...(stopName === undefined ? {} : { sub: { ...p.sub, stopName } }),
        route: this.#routes.get(p.pass.routeId) ?? idx?.routes.get(p.pass.routeId) ?? null,
        // A file key, not a pattern the app can look up: none for a follow by ref.
        patternId: p.sub.byRef === true ? null : p.pass.patternId,
        tripInstanceId: null, tripId: p.pass.tripId, serviceDate: p.pass.serviceDate, fromTimetable: p.pass.live === null, scheduledArrival: p.pass.arrival,
        ...(p.pass.tripRef === undefined ? {} : { tripRef: p.pass.tripRef }),
        ...(p.pass.routeRef === undefined ? {} : { routeRef: p.pass.routeRef }),
        tripKind: 'scheduled', tripTitle: null, tripStart: p.pass.tripStart,
      });
    }
    const inst = p.instance;
    if (inst === null) return null;
    return buildPayload({
      ...common, route: inst.routeId === null ? null : this.#routes.get(inst.routeId) ?? null, patternId: inst.pattern?.id ?? null,
      tripInstanceId: inst.id, tripId: inst.tripId, serviceDate: inst.serviceDate, fromTimetable: false,
      tripKind: inst.kind, tripTitle: inst.title, tripStart: inst.startAt,
    });
  }

  async #finish(id: string, sentAt: Date | null, result: string): Promise<void> {
    try {
      await this.#store.finishDelivery(id, sentAt, result);
    } catch (err) {
      this.#log.warn('storing an alert result failed', { alertId: id, result, error: errorMessage(err) });
    }
  }
}

/** The feed key of a ref (`<feed key>:<GTFS id>`). */
function feedKeyOf(ref: string): string {
  return ref.slice(0, ref.indexOf(':'));
}

function passKey(sub: Subscription, pass: Pick<TimetablePass, 'tripId' | 'serviceDate'>, sequence: number, kind: string): string {
  return `${sub.id}:${pass.tripId}:${pass.serviceDate}:${String(sequence)}:${kind}`;
}

/** The alert for a pass: from the timetable, or as the publisher's live data says. */
function pendingPass(sub: Subscription, pass: TimetablePass): Pending {
  const cancelled = pass.live?.kind === 'cancelled';
  const at = expectedAt(pass);
  const firstStop = pass.departure !== null;
  return {
    // Cancelled: once per follow and trip, also where a loop passes the stop twice.
    variant: cancelled ? 'cancelled' : 'approaching', sub, sequence: cancelled ? pass.firstSequence : pass.sequence, instance: null, run: 0, pass,
    eta: cancelled ? null : at, delayS: null, expiresAt: at, firstStop, departure: pass.departure, stopped: false,
  };
}

/** A live trip past visible_until: riders no longer see it, so no alerts. */
function hidden(instance: TripInstance, now: Date): boolean {
  return instance.visibleUntil !== null && instance.visibleUntil <= now;
}

/**
 * When the bus should leave a stop by the plan: scheduled trips and live
 * trips with a planned start from the schedule, other live trips from the
 * planned departure (falling back to the planned arrival). A live trip on a
 * pattern without a planned start has no plan: null. Used at a
 * trip's first stop (server#123).
 */
export function scheduledDeparture(instance: TripInstance, sequence: number): Date | null {
  if (hasTimetable(instance)) {
    const ps = instance.pattern?.stops.find((p) => p.sequence === sequence);
    return ps === undefined ? null : addSeconds(instance.startAt, ps.departureOffsetS);
  }
  const planned = instance.itinerary?.stops.find((p) => p.sequence === sequence);
  return planned?.plannedDeparture ?? planned?.plannedArrival ?? null;
}

/**
 * When the bus should be at a stop by the plan: scheduled trips and live
 * trips with a planned start from the schedule, other live trips from the
 * planned arrival (falling back to the planned departure). A live trip on a
 * pattern without a planned start has no plan: null. Stops in any order: the
 * latest planned time of them all, since none is late before that.
 */
export function scheduledArrival(instance: TripInstance, sequence: number): Date | null {
  if (hasTimetable(instance)) {
    const ps = instance.pattern?.stops.find((p) => p.sequence === sequence);
    return ps === undefined ? null : addSeconds(instance.startAt, ps.arrivalOffsetS);
  }
  const itinerary = instance.itinerary;
  if (itinerary?.anyOrderFrom !== undefined) {
    const anyOrder = itinerary.stops.slice(itinerary.anyOrderFrom);
    if (anyOrder.some((p) => p.sequence === sequence)) return anyOrderPlannedEnd(anyOrder);
  }
  const planned = itinerary?.stops.find((p) => p.sequence === sequence);
  return planned?.plannedArrival ?? planned?.plannedDeparture ?? null;
}
