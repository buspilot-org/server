/**
 * Live data of publishers, asked for only while somebody wants it
 * (server#47):
 *
 * - **Who wants a feed:** a route or stop view of it was built within
 *   `WATCH_S` (an app, a web page or an open stream), or an alert may be due
 *   soon (`waiting`). Nobody: no request at all, and what was read is
 *   dropped. An open stream builds its view only on a change, so before the
 *   interest ends its routes are reported as changed once: a view still open
 *   is built again and keeps the feed.
 * - **How often:** the publisher's own interval, but between MIN_INTERVAL_S
 *   and MAX_INTERVAL_S. Failures wait longer each time, up to
 *   MAX_BACKOFF_S, each file on its own, and `Retry-After` is respected (up
 *   to MAX_RETRY_AFTER_S). The wait also holds when the interest ended and
 *   comes back.
 * - **How many at once:** one feed per host, MAX_PARALLEL in all, counted for
 *   live files and for notices apart; the one waiting longest comes first,
 *   as soon as its host is free.
 * - **Which feeds:** those the configuration names, and only addresses in
 *   the timetable file. Off without a configuration.
 *
 * **Notices** (the alerts file, server#91) are asked for only while a view
 * is open, not for an alert that may be due, and every NOTICE_INTERVAL_S.
 * They count by their own periods (notices.ts), however old the file is,
 * but no longer than NOTICE_KEEP_S after the publisher last answered.
 *
 * What is not fresh is not shown: predictions and positions count for
 * `staleAfterS` from the time the publisher gives them. After that riders
 * see the timetable again, as for a route without live data.
 */
import { createHash } from 'node:crypto';
import type { Clock } from '../core/engine.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { parseRef } from '../ref.ts';
import type { Fetched, Validators } from './fetch.ts';
import { checkUrl } from './fetch.ts';
import type { MatchCounts, PublisherTrip } from './match.ts';
import { MAX_AHEAD_S, Matcher, PUBLISHER_STALE_S } from './match.ts';
import type { Notice, NoticeView } from './notices.ts';
import { activeKey, noticesAtStop, noticesOnRoute, readNotices } from './notices.ts';
import type { RtFeed } from './read.ts';
import { readFeed } from './read.ts';
import type { PublisherFeed, PublisherTimetable } from './timetable.ts';

/** A view keeps its feed wanted for this long (s). */
export const WATCH_S = 180;
/** The routes of a feed are reported as changed this long before the interest ends (s). */
const ASK_AGAIN_S = 60;
export const MIN_INTERVAL_S = 20;
export const MAX_INTERVAL_S = 60;
const DEFAULT_INTERVAL_S = 30;
const MAX_BACKOFF_S = 15 * 60;
const MAX_RETRY_AFTER_S = 24 * 3600;
/**
 * Rounds at once: of live files, and of notices. Each kind asks a host for
 * one file at a time, on its own, so a slow alerts file never keeps the live
 * data of any feed waiting.
 */
const MAX_PARALLEL = { live: 4, notices: 2 } as const;
type Lane = keyof typeof MAX_PARALLEL;
/** How often a publisher's notices are asked for (s): they hold for days or weeks. */
export const NOTICE_INTERVAL_S = 300;
/** Notices are kept this long after the last good answer (s). */
export const NOTICE_KEEP_S = 3600;
export { PUBLISHER_STALE_S };
/** How often `tick` is called (ms). */
export const PUBLISHER_TICK_MS = 5000;

type LiveKind = 'tripUpdates' | 'vehiclePositions';
type FileKind = LiveKind | 'alerts';
const LIVE_FILES: readonly LiveKind[] = ['tripUpdates', 'vehiclePositions'];
const FILES: readonly FileKind[] = [...LIVE_FILES, 'alerts'];
const LANES: Record<Lane, readonly FileKind[]> = { live: LIVE_FILES, notices: ['alerts'] };

/** A feed's notices, and what they were read from. */
interface NoticeState {
  list: Notice[];
  /** The timetable file their routes and trips were found in. */
  timetable: object | null;
  /** Hash of the list: the same again changes nothing. */
  hash: string;
  /** The publisher's last good answer (ms), also "unchanged". */
  answeredAt: number;
  /** What viewers were told: the list and which of it counted. */
  told: string;
}

interface FileState {
  feed: RtFeed | null;
  validators: Validators;
  failures: number;
  /** The reason last logged: the same one is not logged again until it works. */
  told: string | null;
  /** Not asked before (ms). */
  nextAt: number;
  /** An answer came, good or bad, since somebody wants the feed. */
  answered: boolean;
}

interface FeedState {
  watchedUntil: number;
  /** As `watchedUntil`, but only for views: an alert that may be due needs no notices. */
  viewedUntil: number;
  notices: NoticeState;
  /** The address `files.alerts` belongs to: its file, its validators and how long not to ask. */
  alertsUrl: string | null;
  askedAgain: boolean;
  /** Routes whose views were built with this feed. */
  routes: Set<string>;
  files: Record<FileKind, FileState>;
  /** Which rounds are under way. */
  polling: Record<Lane, boolean>;
  trips: Map<string, PublisherTrip>;
  /** Runs shown as live at the last tick, and which parts of them (`partsOf`): what grew old since is reported as changed. */
  shown: Map<string, string>;
  counts: MatchCounts | null;
}

export interface PollerOptions {
  timetable: PublisherTimetable;
  /** Feed keys to use, or `all` with an address in the timetable file. */
  feeds: 'all' | ReadonlySet<string>;
  fetch: (url: string, validators: Validators) => Promise<Fetched>;
  clock: Clock;
  log: Logger;
  staleAfterS: number;
  /** Routes whose live data changed. */
  onChange: (routeIds: readonly string[]) => void;
  /** Feeds an alert may need now, by key. */
  waiting?: () => Iterable<string>;
}

export interface PollerMetrics { requests: number; unchanged: number; failures: number; bytes: number }

const hostOf = (url: string): string | null => {
  const u = checkUrl(url);
  return typeof u === 'string' ? null : u.hostname;
};

const newFile = (): FileState => ({ feed: null, validators: {}, failures: 0, told: null, nextAt: 0, answered: false });

const newNotices = (): NoticeState => ({ list: [], timetable: null, hash: '', answeredAt: 0, told: '' });

/** What a run has to show: `d` delays or a cancellation, `p` a position. */
const partsOf = (t: PublisherTrip | undefined): string => (t ? `${t.predictedAt ? 'd' : ''}${t.position ? 'p' : ''}` : '');

export class PublisherLive {
  readonly #o: PollerOptions;
  readonly #matcher: Matcher;
  readonly #states = new Map<string, FeedState>();
  readonly #busyHosts: Record<Lane, Set<string>> = { live: new Set(), notices: new Set() };
  /** Rounds under way. */
  readonly #open: Record<Lane, Set<Promise<void>>> = { live: new Set(), notices: new Set() };
  #closed = false;
  readonly metrics: PollerMetrics = { requests: 0, unchanged: 0, failures: 0, bytes: 0 };

  constructor(o: PollerOptions) {
    this.#o = o;
    this.#matcher = new Matcher(o.timetable);
  }

  /** The feed, if its live data may be used. */
  #feed(key: string): PublisherFeed | undefined {
    if (this.#o.feeds !== 'all' && !this.#o.feeds.has(key)) return undefined;
    const f = this.#o.timetable.feeds().get(key);
    return f && FILES.some((k) => f[k] !== null) ? f : undefined;
  }

  #want(key: string, untilMs: number): FeedState {
    let s = this.#states.get(key);
    if (!s) {
      s = {
        watchedUntil: 0, viewedUntil: 0, notices: newNotices(), alertsUrl: null, askedAgain: false, routes: new Set(),
        files: { tripUpdates: newFile(), vehiclePositions: newFile(), alerts: newFile() },
        polling: { live: false, notices: false }, trips: new Map(), shown: new Map(), counts: null,
      };
      this.#states.set(key, s);
    }
    if (untilMs > s.watchedUntil) {
      s.watchedUntil = untilMs;
      s.askedAgain = false;
    }
    return s;
  }

  /** Runs of the route with live data that counts now. Asking for them keeps the feed wanted. */
  ofRoute(routeId: string): PublisherTrip[] {
    return this.#view(routeId, (t) => t.pattern.routeId === routeId, routeId);
  }

  /** As `ofRoute`, for a stop. */
  atStop(stopId: string): PublisherTrip[] {
    return this.#view(stopId, (t) => t.pattern.stops.some((s) => s.stopId === stopId));
  }

  /** A run by its trip's ref and service date (`runId`), without asking for its feed. */
  run(id: string): PublisherTrip | undefined {
    const key = id.slice(0, id.indexOf(':'));
    const t = this.#states.get(key)?.trips.get(id);
    return t && this.#fresh(t);
  }

  /** Its trip updates are fresh, whatever they mention. */
  speaks(key: string): boolean {
    const at = this.#states.get(key)?.files.tripUpdates.feed?.header.timestamp;
    return at !== undefined && at * 1000 >= this.#o.clock.now().getTime() - this.#o.staleAfterS * 1000;
  }

  /** It gives trip updates, and they may be used. */
  tellsDelays(key: string): boolean {
    return typeof this.#feed(key)?.tripUpdates === 'string';
  }

  /** Its trip updates are asked for, or will be at the next tick, and no answer has come yet. */
  awaits(key: string): boolean {
    if (!this.tellsDelays(key)) return false;
    const s = this.#states.get(key);
    const f = s?.files.tripUpdates;
    return !s || !f || (!f.answered && (s.polling.live || f.nextAt <= this.#o.clock.now().getTime()));
  }

  #view(ref: string, wanted: (t: PublisherTrip) => boolean, routeId?: string): PublisherTrip[] {
    const s = this.#viewed(ref);
    if (!s) return [];
    if (routeId !== undefined) s.routes.add(routeId);
    return [...s.trips.values()].filter(wanted).flatMap((t) => this.#fresh(t) ?? []);
  }

  /** The state of the feed of this route or stop, which somebody looks at now; undefined: not a publisher's. */
  #viewed(ref: string): FeedState | undefined {
    const key = ref.includes(':') ? parseRef(ref)?.feedKey : undefined;
    if (key === undefined || !this.#feed(key)) return undefined;
    const until = this.#o.clock.now().getTime() + WATCH_S * 1000;
    const s = this.#want(key, until);
    s.viewedUntil = Math.max(s.viewedUntil, until);
    return s;
  }

  /** The publisher's notices about the route now (server#91). Asking for them keeps the feed wanted. */
  noticesOfRoute(routeId: string): NoticeView[] {
    const s = this.#viewed(routeId);
    const ref = parseRef(routeId);
    if (!s || !ref) return [];
    s.routes.add(routeId);
    const now = this.#o.clock.now().getTime();
    return noticesOnRoute(this.#kept(s, now), routeId, now, () => this.#o.timetable.tripCount(ref.feedKey, ref.gtfsId));
  }

  /** As `noticesOfRoute`, for a stop and those of its routes the viewer may see. */
  noticesAtStop(stopId: string, routeIds: readonly string[]): NoticeView[] {
    const s = this.#viewed(stopId);
    const now = this.#o.clock.now().getTime();
    return s ? noticesAtStop(this.#kept(s, now), stopId, routeIds, now) : [];
  }

  /** The feed's notices, unless its publisher has not answered for too long. */
  #kept(s: FeedState, now: number): readonly Notice[] {
    return now - s.notices.answeredAt <= NOTICE_KEEP_S * 1000 ? s.notices.list : [];
  }

  /** Tells the views when a notice came, changed, began, ended or was taken back. */
  #tellNotices(s: FeedState, now: number): void {
    const kept = this.#kept(s, now);
    const key = kept.length === 0 ? '' : `${s.notices.hash} ${activeKey(kept, now)}`;
    if (key === s.notices.told) return;
    s.notices.told = key;
    if (s.routes.size > 0) this.#o.onChange([...s.routes]);
  }

  #readNotices(feed: PublisherFeed, s: FeedState): void {
    const file = s.files.alerts.feed;
    const n = s.notices;
    const { timetable } = this.#o;
    n.list = file ? readNotices(feed.key, file, timetable) : [];
    n.timetable = timetable.file;
    n.hash = n.list.length === 0 ? '' : createHash('sha256').update(JSON.stringify(n.list, (_, v: unknown) => (v instanceof Set || v instanceof Map ? [...v] : v))).digest('base64url');
  }

  /** What still counts of a run; undefined: nothing. */
  #fresh(t: PublisherTrip): PublisherTrip | undefined {
    const oldest = this.#o.clock.now().getTime() - this.#o.staleAfterS * 1000;
    // Delays and position come from two files, and either can fall silent alone.
    const predicted = t.predictedAt !== null && t.predictedAt.getTime() >= oldest;
    const position = t.position !== null && t.position.at.getTime() >= oldest ? t.position : null;
    if (!predicted && position === null) return undefined;
    if (predicted) return position === t.position ? t : { ...t, position };
    return { ...t, position, predictedAt: null, predicted: false, cancelled: false, stops: t.stops.map((s) => ({ ...s, arrivalDelayS: null, departureDelayS: null, skipped: false })) };
  }

  /** Starts the requests that are due; called every few seconds. */
  tick(): void {
    if (this.#closed) return;
    const now = this.#o.clock.now().getTime();
    for (const key of this.#o.waiting?.() ?? []) if (this.#feed(key)) this.#want(key, now + ASK_AGAIN_S * 1000);
    for (const [key, s] of this.#states) {
      const feed = this.#feed(key);
      if (!feed || now >= s.watchedUntil) {
        if (!s.polling.live && !s.polling.notices) this.#rest(key, s, now);
        continue;
      }
      if (!s.askedAgain && s.routes.size > 0 && now >= s.watchedUntil - ASK_AGAIN_S * 1000) {
        s.askedAgain = true;
        const routes = [...s.routes];
        s.routes.clear();
        this.#o.onChange(routes);
      }
      this.#expire(s);
      this.#newTimetable(feed, s, now);
      this.#tellNotices(s, now);
    }
    this.#start();
  }

  /** Resolves when nothing is being asked (for tests). */
  async idle(): Promise<void> {
    while (this.#open.live.size + this.#open.notices.size > 0) await Promise.all([...this.#open.live, ...this.#open.notices]);
  }

  /**
   * Nobody wants the feed: what was read is dropped, and only how long not
   * to ask is kept. The notices found stay until they may be asked for
   * again, so whoever looks before that sees them; the file they came from,
   * which can be large, does not.
   */
  #rest(key: string, s: FeedState, now: number): void {
    if (FILES.every((k) => s.files[k].nextAt <= now)) {
      this.#states.delete(key);
      return;
    }
    s.trips = new Map();
    s.shown = new Map();
    s.routes.clear();
    s.counts = null;
    for (const k of LIVE_FILES) {
      s.files[k].feed = null;
      s.files[k].validators = {};
      s.files[k].answered = false;
    }
    s.files.alerts.feed = null;
    if (this.#kept(s, now).length === 0) {
      s.notices = newNotices();
      s.files.alerts.validators = {};
    }
  }

  /** A new timetable file: the routes and trips of the notices are looked up again, and its address for them counts. */
  #newTimetable(feed: PublisherFeed, s: FeedState, now: number): void {
    if (s.polling.notices) return;
    const n = s.notices;
    const f = s.files.alerts;
    if (s.alertsUrl !== null && s.alertsUrl !== feed.alerts) {
      f.feed = null;
      f.validators = {};
      if (feed.alerts === null) {
        // How long not to ask stays, should the address come back.
        s.notices = { ...newNotices(), told: n.told };
        return;
      }
      // Asked at once, unless its host is to be left alone (only the last host is remembered). Until then those found
      // stay, as below.
      if (f.failures === 0 || hostOf(s.alertsUrl) !== hostOf(feed.alerts)) {
        f.failures = 0;
        f.nextAt = now;
      }
      s.alertsUrl = feed.alerts;
      n.timetable = this.#o.timetable.file;
      return;
    }
    if (n.timetable === null || n.timetable === this.#o.timetable.file) return;
    if (f.feed !== null) {
      this.#readNotices(feed, s);
      return;
    }
    // Not kept (`#rest`): asked for again, whole, unless the publisher is to be left alone. Until then those found
    // stay: they name routes and trips by their GTFS ids, and what is gone matches nothing.
    n.timetable = this.#o.timetable.file;
    f.validators = {};
    if (f.failures === 0) f.nextAt = now;
  }

  #due(lane: Lane, feed: PublisherFeed, s: FeedState, now: number): FileKind[] {
    if (s.polling[lane] || now >= s.watchedUntil) return [];
    // Another address since the last tick: `#newTimetable` first, or the old one's validators would go to it.
    if (lane === 'notices' && s.alertsUrl !== null && s.alertsUrl !== feed.alerts) return [];
    return LANES[lane].filter((k) => feed[k] !== null && s.files[k].nextAt <= now && (k !== 'alerts' || now < s.viewedUntil));
  }

  /** Asks the feeds that are due and have a free host, the longest waiting first, and the next ones as hosts become free. */
  #start(): void {
    if (this.#closed) return;
    const now = this.#o.clock.now().getTime();
    for (const lane of ['live', 'notices'] as const) {
      const due: { feed: PublisherFeed; s: FeedState; files: FileKind[]; since: number }[] = [];
      for (const [key, s] of this.#states) {
        const feed = this.#feed(key);
        const files = feed ? this.#due(lane, feed, s, now) : [];
        if (feed && files.length > 0) due.push({ feed, s, files, since: Math.min(...files.map((k) => s.files[k].nextAt)) });
      }
      due.sort((a, b) => a.since - b.since);
      for (const { feed, s, files } of due) this.#poll(lane, feed, s, files);
    }
  }

  /** Reports the routes of runs whose live data, or position, grew too old to be shown. */
  #expire(s: FeedState): void {
    const routes = new Set<string>();
    for (const [id, had] of s.shown) {
      const t = s.trips.get(id);
      const has = partsOf(t && this.#fresh(t));
      if (!t || has === had) continue;
      routes.add(t.pattern.routeId);
      s.shown.set(id, has);
    }
    if (routes.size > 0) this.#o.onChange([...routes]);
  }

  /** One round of a feed's files, if there is a place free now. */
  #poll(lane: Lane, feed: PublisherFeed, s: FeedState, files: readonly FileKind[]): void {
    const hosts = new Set(files.flatMap((k) => {
      const url = feed[k] === null ? null : checkUrl(feed[k]);
      return url === null || typeof url === 'string' ? [] : [url.hostname];
    }));
    const open = this.#open[lane], busy = this.#busyHosts[lane];
    if (open.size >= MAX_PARALLEL[lane] || [...hosts].some((h) => busy.has(h))) return;
    for (const h of hosts) busy.add(h);
    s.polling[lane] = true;
    const round = (lane === 'live' ? this.#liveRound(feed, s, files) : this.#noticeRound(feed, s))
      .catch((err: unknown) => { this.#o.log.error('live data of a publisher failed', { feed: feed.key, error: errorMessage(err) }); })
      .finally(() => {
        for (const h of hosts) busy.delete(h);
        s.polling[lane] = false;
        open.delete(round);
        // Not awaited: on a busy host one round follows another without end.
        this.#start();
      });
    open.add(round);
  }

  async #liveRound(feed: PublisherFeed, s: FeedState, files: readonly FileKind[]): Promise<void> {
    const interval = Math.min(MAX_INTERVAL_S, Math.max(MIN_INTERVAL_S, feed.intervalS ?? DEFAULT_INTERVAL_S));
    const { read } = await this.#ask(feed, s, files, interval);
    // The files' answers count together, at the end: what was read must not be known before the runs are.
    for (const kind of files) Object.assign(s.files[kind], { answered: true }, read.get(kind));
    if (read.size > 0 && !this.#closed) this.#apply(feed, s);
  }

  async #noticeRound(feed: PublisherFeed, s: FeedState): Promise<void> {
    s.alertsUrl = feed.alerts;
    const { read, good } = await this.#ask(feed, s, ['alerts'], NOTICE_INTERVAL_S);
    if (this.#closed) return;
    // Another address meanwhile, or none: this answer no longer counts, and the next tick sees to it.
    if (this.#feed(feed.key)?.alerts !== feed.alerts) return;
    Object.assign(s.files.alerts, { answered: true }, read.get('alerts'));
    if (good) s.notices.answeredAt = this.#o.clock.now().getTime();
    // A new timetable meanwhile, and an unchanged file: the next tick sees to it.
    if (read.size > 0) this.#readNotices(feed, s);
    this.#tellNotices(s, this.#o.clock.now().getTime());
  }

  /** Asks for these files, one after the other. `good`: all answered, if only "unchanged". */
  async #ask(feed: PublisherFeed, s: FeedState, files: readonly FileKind[], interval: number): Promise<{ read: Map<FileKind, { feed: RtFeed; validators: Validators }>; good: boolean }> {
    const read = new Map<FileKind, { feed: RtFeed; validators: Validators }>();
    let good = true;
    // Set before the answers, so the interval counts from request to request.
    const startedAt = this.#o.clock.now().getTime();
    for (const kind of files) {
      const url = feed[kind];
      if (url === null || this.#closed) continue;
      const f = s.files[kind];
      f.nextAt = startedAt + interval * 1000;
      this.metrics.requests++;
      const got = await this.#o.fetch(url, f.validators);
      const answeredAt = this.#o.clock.now().getTime();
      if (got.kind === 'unchanged') {
        this.metrics.unchanged++;
        this.#works(feed, kind, f);
        continue;
      }
      let reason: string | null = null;
      if (got.kind === 'body') {
        this.metrics.bytes += got.body.length;
        try {
          const file = readFeed(got.body);
          // Such a clock would make every stop look passed, and an old file fresh for hours.
          // Notices count by their own periods: the file's clock says nothing about them.
          if (kind !== 'alerts' && (file.header.timestamp ?? 0) * 1000 > answeredAt + MAX_AHEAD_S * 1000) reason = 'its clock is ahead';
          else read.set(kind, { feed: file, validators: got.validators });
        } catch (err) {
          reason = errorMessage(err);
        }
      } else reason = got.reason;
      if (reason === null) {
        this.#works(feed, kind, f);
        continue;
      }
      good = false;
      this.metrics.failures++;
      f.failures++;
      const backoffS = Math.min(MAX_BACKOFF_S, interval * 2 ** (f.failures - 1));
      f.nextAt = Math.max(startedAt + backoffS * 1000, answeredAt + Math.min(MAX_RETRY_AFTER_S, got.kind === 'failed' ? got.retryAfterS ?? 0 : 0) * 1000);
      if (f.told !== reason) this.#o.log.warn('live data of a publisher not usable: riders see what is known without it', { feed: feed.key, file: kind, reason });
      f.told = reason;
    }
    return { read, good };
  }

  #works(feed: PublisherFeed, file: FileKind, f: FileState): void {
    if (f.told !== null) this.#o.log.info('live data of a publisher is back', { feed: feed.key, file });
    f.failures = 0;
    f.told = null;
  }

  #apply(feed: PublisherFeed, s: FeedState): void {
    const { trips, counts } = this.#matcher.match(feed.key, feed.timezone, { tripUpdates: s.files.tripUpdates.feed, vehiclePositions: s.files.vehiclePositions.feed }, this.#o.clock.now());
    const routes = new Set<string>();
    // Also routes that lost their last live trip.
    for (const t of [...s.trips.values(), ...trips.values()]) routes.add(t.pattern.routeId);
    s.trips = trips;
    s.counts = counts;
    s.shown = new Map([...trips].map(([id, t]) => [id, partsOf(this.#fresh(t))]));
    if (routes.size > 0) this.#o.onChange([...routes]);
  }

  /** For /healthz, which is public: totals only. Which feeds are asked now would tell where somebody is looking. */
  get totals(): PollerMetrics & { feeds: number; trips: number; unknownTrips: number; notices: number } {
    const states = this.state;
    return { ...this.metrics, feeds: states.length, trips: states.reduce((n, s) => n + s.trips, 0), unknownTrips: states.reduce((n, s) => n + (s.counts?.unknownTrips ?? 0), 0), notices: states.reduce((n, s) => n + s.notices, 0) };
  }

  /** For the log: the feeds asked now, and how well they match. */
  get state(): { feed: string; trips: number; notices: number; failures: number; counts: MatchCounts | null }[] {
    const now = this.#o.clock.now().getTime();
    return [...this.#states].filter(([, s]) => s.watchedUntil > now).map(([feed, s]) => ({ feed, trips: s.trips.size, notices: s.notices.list.length, failures: Math.max(...FILES.map((k) => s.files[k].failures)), counts: s.counts }));
  }

  close(): void {
    this.#closed = true;
    this.#states.clear();
  }
}
