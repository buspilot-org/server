/**
 * Server-Sent Events for the live API (`…/stream`): the same JSON as the
 * polling endpoint, sent again whenever it changes, while the map or route
 * screen is open.
 *
 * - First message at once, then on every change of the route or trip, at
 *   most every `minIntervalMs`, and only if the content changed.
 * - Route streams (`tripsOnly`): after the first message only the trips
 *   whose JSON changed, with `partial: true` and the ids of trips that left
 *   the view in `removed`; the whole view again when the route part changes.
 *   A busy route's view is hundreds of KB (every trip of the day with its
 *   stops), and each stream used to keep a copy of the last one (server#224).
 *   Streams keep hashes only.
 * - A comment line (`: ping`) every `heartbeatS`, so proxies keep the
 *   connection open and clients notice a dead one.
 * - Limits: `maxTotal` open streams in all, `maxPerUser` per user and, when
 *   a trusted proxy header gives the client IP, `maxPerIp` per IP (anonymous
 *   accounts cost nothing, so the per-user limit alone does not stop one
 *   client from taking every slot); more answer 429. They are backstops set
 *   well above normal use (server#294): a user above `warnPerUser` streams
 *   and a total above 80 % of `maxTotal` are only logged, like every
 *   refusal (one line a minute at most, counts only). A client that does not
 *   read for `writeTimeoutS` is dropped.
 * - A stream the client closed behind a proxy is often noticed only when the
 *   next write fails (server#292): a user at their limit first gets their
 *   streams pinged at once, and the new stream waits up to `probeWaitMs` for
 *   a dead one to free its slot, so a reload does not answer 429.
 * - The stream ends with `event: end` and `data: {"reason": …}`:
 *   `token_expired` (at the access token's expiry: reconnect with a fresh
 *   token), `not_found` (access lost, or the route is gone), `trip_ended`
 *   (a trip stream's trip is over and no longer today's), `unavailable` (the
 *   engine could not reload access data for too long; reconnect later), `shutdown`
 *   (engine restart: reconnect after the `retry` delay).
 * - The topic stream (topics.ts, server#253) runs on the same connection
 *   code (`runSse`) and change detection (`ContentDiffer`), one per topic.
 */
import { createHash } from 'node:crypto';
import type { SSEStreamingApi } from 'hono/streaming';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { Change, LiveHub } from './hub.ts';
import type { ViewDigest } from './shared-views.ts';

export interface StreamLimits {
  maxTotal: number;
  maxPerUser: number;
  /** More open streams of one user than this are logged (not refused): normal use is one per app or visible page. */
  warnPerUser: number;
  /** Per client IP; only applied when the IP comes from a trusted proxy header (LIVE_CLIENT_IP_HEADER). */
  maxPerIp: number;
  heartbeatS: number;
  minIntervalMs: number;
  /** Reconnect delay suggested to clients (`retry:`), ms. */
  retryMs: number;
  writeTimeoutS: number;
  /** At the per-user limit: how long a new stream waits for the user's pinged streams to free a slot (ms). */
  probeWaitMs: number;
}

export const defaultStreamLimits: StreamLimits = {
  maxTotal: 2000,
  maxPerUser: 10,
  warnPerUser: 4,
  // Many phones share one address behind a mobile carrier's NAT: a backstop only.
  maxPerIp: 200,
  heartbeatS: 20,
  minIntervalMs: 1000,
  retryMs: 5000,
  writeTimeoutS: 30,
  probeWaitMs: 1500,
};

export type EndReason = 'token_expired' | 'not_found' | 'trip_ended' | 'unavailable' | 'shutdown' | 'slow_client';

interface Slot {
  user: string;
  end(reason: EndReason): void;
  /** Writes a ping now, so that a connection the client closed is noticed. */
  ping?(): void;
  done: Promise<void>;
}

/** Which limit refused a stream. */
export type Refusal = 'user' | 'ip' | 'total';

/** Since the last log line: what is worth a warning. */
interface Notes {
  refused: Record<Refusal, number>;
  /** Users who opened a stream while they already had `warnPerUser` or more (kept only until the report). */
  usersOverWarn: Set<string>;
  /** The most streams open at once. */
  peak: number;
}

function emptyNotes(size: number): Notes {
  return { refused: { user: 0, ip: 0, total: 0 }, usersOverWarn: new Set(), peak: size };
}

export interface ReservedSlot {
  release(): void;
  register(s: Omit<Slot, 'user'>): void;
}

/** Open streams, their limits and shutdown. */
export class StreamRegistry {
  readonly limits: StreamLimits;
  readonly #open = new Set<Slot>();
  readonly #perUser = new Map<string, number>();
  readonly #perIp = new Map<string, number>();
  #closing = false;
  /** Since the engine started (`/healthz`). */
  readonly metrics = { opened: 0, refused: { user: 0, ip: 0, total: 0 } as Record<Refusal, number> };
  /** Users at their limit whose streams were just pinged (reserveProbing). */
  readonly #probes = new Map<string, Probe>();
  readonly #log: Logger | null;
  #notes = emptyNotes(0);
  readonly #reporter: NodeJS.Timeout | null;

  /** `log`: warnings once every `reportEveryMs` at most, when a limit refused or a warn level was passed. */
  constructor(limits: StreamLimits, log: Logger | null = null, reportEveryMs = 60_000) {
    this.limits = limits;
    this.#log = log;
    this.#reporter = log ? setInterval(() => { this.report(); }, reportEveryMs) : null;
    this.#reporter?.unref();
  }

  /** Logs one warning with the counts since the last one, if a limit refused or a warn level was passed. */
  report(): void {
    const n = this.#notes;
    this.#notes = emptyNotes(this.#open.size);
    const refused = n.refused.user + n.refused.ip + n.refused.total;
    const nearTotal = n.peak >= this.limits.maxTotal * 0.8;
    if (refused === 0 && n.usersOverWarn.size === 0 && !nearTotal) return;
    this.#log?.warn('live stream limits', {
      refusedPerUser: n.refused.user, refusedPerIp: n.refused.ip, refusedTotal: n.refused.total,
      usersOverWarn: n.usersOverWarn.size, peak: n.peak, maxTotal: this.limits.maxTotal,
    });
  }

  get size(): number {
    return this.#open.size;
  }

  /** Reserves a slot for a user (and client IP, if known), or null when a limit is reached (or the engine is shutting down). */
  reserve(user: string, clientIp: string | null = null): ReservedSlot | null {
    const r = this.#try(user, clientIp);
    if (typeof r !== 'string') return r;
    this.#refused(r);
    return null;
  }

  #refused(r: Refusal | 'closing'): void {
    if (r === 'closing') return;
    this.metrics.refused[r]++;
    this.#notes.refused[r]++;
  }

  /** A slot, or which limit refused it (not counted: the caller counts its answer). */
  #try(user: string, clientIp: string | null): ReservedSlot | Refusal | 'closing' {
    const ip = clientIp === null ? null : ipKey(clientIp);
    if (this.#closing) return 'closing';
    if (this.#open.size >= this.limits.maxTotal) return 'total';
    const mine = this.#perUser.get(user) ?? 0;
    if (mine >= this.limits.maxPerUser) return 'user';
    if (ip !== null && (this.#perIp.get(ip) ?? 0) >= this.limits.maxPerIp) return 'ip';
    if (mine >= this.limits.warnPerUser) this.#notes.usersOverWarn.add(user);
    this.#perUser.set(user, mine + 1);
    if (ip !== null) this.#perIp.set(ip, (this.#perIp.get(ip) ?? 0) + 1);
    let slot: Slot | null = null;
    // Counted at once, so concurrent requests cannot pass the limits.
    const placeholder: Slot = { user, end: () => undefined, done: Promise.resolve() };
    this.#open.add(placeholder);
    this.metrics.opened++;
    this.#notes.peak = Math.max(this.#notes.peak, this.#open.size);
    let released = false;
    return {
      register: (s) => {
        this.#open.delete(placeholder);
        slot = { user, ...s };
        this.#open.add(slot);
      },
      release: () => {
        if (released) return;
        released = true;
        this.#open.delete(slot ?? placeholder);
        decrement(this.#perUser, user);
        if (ip !== null) decrement(this.#perIp, ip);
        const probe = this.#probes.get(user);
        if (probe) wakeAll(probe);
      },
    };
  }

  /**
   * Like `reserve`, but a user at their own limit first gets their open
   * streams pinged: one the client has closed is usually noticed only when a
   * write fails (behind a proxy, at the next heartbeat), and the new stream
   * waits up to `probeWaitMs` for such a slot to be freed (server#292).
   * One probe per user at a time: concurrent requests share its pings and
   * its deadline, are woken when a slot of the user is released (nothing
   * waits on the streams themselves), and at most `maxPerUser` of them wait.
   */
  async reserveProbing(user: string, clientIp: string | null = null): Promise<ReservedSlot | null> {
    const first = this.#try(user, clientIp);
    if (typeof first !== 'string') return first;
    if (first !== 'user') {
      this.#refused(first);
      return null;
    }
    const refuse = (): null => {
      this.#refused('user');
      return null;
    };
    // Running streams only: a slot still being set up (no ping yet) is no dead stream.
    const mine = [...this.#open].filter((s) => s.user === user && s.ping !== undefined);
    let probe = this.#probes.get(user);
    if (!probe) {
      if (mine.length === 0) return refuse();
      const started: Probe = { over: false, waiters: new Set() };
      probe = started;
      this.#probes.set(user, started);
      setTimeout(() => {
        started.over = true;
        if (this.#probes.get(user) === started) this.#probes.delete(user);
        wakeAll(started);
      }, this.limits.probeWaitMs).unref();
      for (const s of mine) s.ping?.();
    }
    if (probe.waiters.size >= this.limits.maxPerUser) return refuse();
    const p = probe;
    for (;;) {
      // Tried before each wait: a ping can free a slot at once. Only the answer is counted.
      const r = this.#try(user, clientIp);
      if (typeof r !== 'string') return r;
      if (r !== 'user' || p.over || this.#isClosing()) {
        this.#refused(r);
        return null;
      }
      await new Promise<void>((resolve) => { p.waiters.add(resolve); });
    }
  }

  /** (A method: the flag can change during an await, which narrowing does not see.) */
  #isClosing(): boolean {
    return this.#closing;
  }

  /** Ends every stream (`event: end`, reason shutdown) and waits until they are closed, at most `timeoutMs`. */
  async closeAll(timeoutMs = 3000): Promise<void> {
    this.#closing = true;
    if (this.#reporter) clearInterval(this.#reporter);
    this.report();
    const slots = [...this.#open];
    for (const s of slots) s.end('shutdown');
    await Promise.race([
      Promise.allSettled(slots.map((s) => s.done)),
      new Promise((r) => setTimeout(r, timeoutMs).unref()),
    ]);
  }
}

/** A probe of a user's streams: until when new streams wait, and who waits. */
interface Probe {
  /** The wait is over (probeWaitMs passed). */
  over: boolean;
  waiters: Set<() => void>;
}

function wakeAll(probe: Probe): void {
  const waiters = [...probe.waiters];
  probe.waiters.clear();
  for (const w of waiters) w();
}

/** IPv6 addresses count per /64 (one client usually has a whole /64); IPv4 as is. */
export function ipKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head = '', tail = ''] = ip.toLowerCase().split('::');
  const h = head === '' ? [] : head.split(':');
  const t = tail === '' ? [] : tail.split(':');
  const groups = [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

function decrement(m: Map<string, number>, key: string): void {
  const n = (m.get(key) ?? 1) - 1;
  if (n <= 0) m.delete(key);
  else m.set(key, n);
}

/**
 * A built view; `digest` when its hashes are computed once for several
 * streams (SharedViews, server#250). Treat `view` as read only.
 */
export interface BuiltView {
  readonly view: object;
  digest?(): ViewDigest;
}

export interface StreamSpec {
  /** SSE event name of the content messages (`route`, `trip`). */
  event: string;
  /** Builds (or takes from SharedViews) the current content; null = no longer visible. */
  build(): BuiltView | null;
  /** False while the data may not be used (stale directory): checked with every heartbeat too. */
  isLive?(): boolean;
  /** Why build() returned null (not_found: access lost or gone; unavailable; trip_ended). */
  goneReason?(): EndReason;
  /** Whether a change concerns this stream. */
  relevant(c: Change): boolean;
  /**
   * The content has `trips` (each with an `id`): after the first message,
   * send only changed trips (`partial: true`, `removed`).
   */
  tripsOnly?: boolean;
  /** When the viewer's access token expires (ms since epoch). */
  expiresAt: number;
  /**
   * Closes the connection at once (destroys the socket). Used when the
   * client does not read: its pending writes would otherwise keep the
   * socket, its buffers and server.close() waiting.
   */
  drop(): void;
}

export function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('base64url');
}

/**
 * Sends a view only when it changed (compared without `generatedAt`). With
 * `tripsOnly` (route views), after the first message only the trips whose
 * JSON changed, with `partial: true` and the ids of trips that left the view
 * in `removed`; the whole view again when the route part changes. Keeps
 * hashes only (server#224). One per stream, or per topic of a topic stream.
 */
export class ContentDiffer {
  readonly #tripsOnly: boolean;
  /** Hash of the last content sent (without generatedAt; for tripsOnly without trips). */
  #lastHash = '';
  /** tripsOnly: hash per trip id of the last content sent. */
  #lastTrips: Map<string, string> | null = null;

  constructor(tripsOnly = false) {
    this.#tripsOnly = tripsOnly;
  }

  /**
   * What to send for this content, or null if nothing changed. `digest`:
   * the content's hashes, computed once for every stream that shares it
   * (server#250); without it they are computed here.
   */
  next(content: object, digest?: ViewDigest): object | null {
    return this.#tripsOnly ? this.#tripChanges(content, digest) : this.#wholeChange(content, digest);
  }

  /** The content if it changed (compared without the timestamp), else null. */
  #wholeChange(content: object, digest?: ViewDigest): object | null {
    let h = digest?.whole;
    if (h === undefined) {
      const rest: Record<string, unknown> = { ...content };
      delete rest.generatedAt;
      h = hashOf(rest);
    }
    if (h === this.#lastHash) return null;
    this.#lastHash = h;
    return content;
  }

  /** The whole content first and when the route part changed; then only changed and removed trips; null if nothing changed. */
  #tripChanges(content: object, digest?: ViewDigest): object | null {
    const head: Record<string, unknown> = { ...content };
    const trips = Array.isArray(head.trips) ? head.trips as { id?: unknown }[] : [];
    delete head.generatedAt;
    delete head.trips;
    const headHash = digest?.head ?? hashOf(head);
    const next = new Map<string, string>();
    const changed: unknown[] = [];
    for (let i = 0; i < trips.length; i++) {
      const t = trips[i];
      const pre = digest?.trips[i];
      const h = pre?.[1] ?? hashOf(t);
      // Trip views always have an id (views.ts); the hash only guards the type.
      const id = pre?.[0] ?? (typeof t?.id === 'string' ? t.id : h);
      next.set(id, h);
      if (this.#lastTrips?.get(id) !== h) changed.push(t);
    }
    const before = this.#lastTrips;
    this.#lastTrips = next;
    const whole = before === null || headHash !== this.#lastHash;
    this.#lastHash = headHash;
    if (whole) return content;
    const removed = [...before.keys()].filter((id) => !next.has(id));
    if (changed.length === 0 && removed.length === 0) return null;
    // A publisher's notices can be long, and are in the head: unchanged, so not told again with every bus that moves.
    const rest: Record<string, unknown> = { ...content };
    delete rest.notices;
    return { ...rest, partial: true, trips: changed, ...(removed.length > 0 ? { removed } : {}) };
  }
}

/** One SSE message: `event: <event>` and its data as JSON. */
export interface SseMessage {
  event: string;
  data: unknown;
}

/** What `pull()` gives: messages to send now, then, if set, the end of the stream. */
export interface SsePull {
  messages: SseMessage[];
  end?: EndReason;
}

/** The content side of an SSE connection; `runSse` does the connection side. */
export interface SseSource {
  /** What to send now; called after a wake-up (at most every `minIntervalMs`). May throw: logged, nothing sent. */
  pull(): SsePull;
  /** Calls `wake` whenever something the stream shows may have changed; returns the unsubscribe function. */
  subscribe(wake: () => void): () => void;
  /** False while the data may not be used (stale directory): checked with every heartbeat too. */
  isLive?(): boolean;
  /** When the viewer's access token expires (ms since epoch). */
  expiresAt: number;
  /**
   * Closes the connection at once (destroys the socket). Used when the
   * client does not read: its pending writes would otherwise keep the
   * socket, its buffers and server.close() waiting.
   */
  drop(): void;
}

function format(messages: readonly SseMessage[]): string {
  return messages.map((m) => `event: ${m.event}\ndata: ${JSON.stringify(m.data)}\n\n`).join('');
}

/** Runs one SSE stream of a single route or trip until the client goes away or the stream ends. */
export async function runStream(
  stream: SSEStreamingApi,
  spec: StreamSpec,
  first: BuiltView,
  hub: LiveHub,
  slot: ReservedSlot,
  limits: StreamLimits,
  log: Logger,
): Promise<void> {
  const differ = new ContentDiffer(spec.tripsOnly);
  const message = (built: BuiltView): SseMessage[] => {
    const data = differ.next(built.view, built.digest?.());
    return data === null ? [] : [{ event: spec.event, data }];
  };
  const firstMessages = message(first);
  await runSse(stream, {
    pull: () => {
      const built = spec.build();
      if (built === null) return { messages: [], end: spec.goneReason?.() ?? 'not_found' };
      return { messages: message(built) };
    },
    subscribe: (wake) => hub.onChange((c) => { if (spec.relevant(c)) wake(); }),
    ...(spec.isLive ? { isLive: () => spec.isLive?.() ?? true } : {}),
    expiresAt: spec.expiresAt,
    drop: () => { spec.drop(); },
  }, firstMessages, slot, limits, log);
}

/**
 * Runs one SSE connection until the client goes away or the stream ends:
 * `retry:`, the first messages (built when the request came in), then what
 * `source.pull()` gives after each wake-up, at most every `minIntervalMs`;
 * a heartbeat, the token expiry, slow clients and shutdown.
 */
export async function runSse(
  stream: SSEStreamingApi,
  source: SseSource,
  first: readonly SseMessage[],
  slot: ReservedSlot,
  limits: StreamLimits,
  log: Logger,
): Promise<void> {
  let finished = false;
  /** (A function: finish() may set `finished` during an await.) */
  const isFinished = (): boolean => finished;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => { resolveDone = r; });
  let lastSentAt = 0;
  let pending: NodeJS.Timeout | null = null;
  let writing = false;
  let dirty = false;
  const timers: NodeJS.Timeout[] = [];

  /** Writes with a deadline: a client that stops reading is dropped. */
  const write = async (text: string): Promise<boolean> => {
    writing = true;
    let timer: NodeJS.Timeout | undefined;
    try {
      const ok = await Promise.race([
        stream.write(text).then(() => true),
        new Promise<false>((r) => { timer = setTimeout(() => { r(false); }, limits.writeTimeoutS * 1000); }),
      ]);
      if (!ok) void finish('slow_client');
      return ok;
    } finally {
      clearTimeout(timer);
      writing = false;
      // A change that came in during the write.
      if (dirty && !finished) schedule();
    }
  };

  const send = async (messages: readonly SseMessage[]): Promise<void> => {
    if (messages.length === 0) return;
    lastSentAt = Date.now();
    await write(format(messages));
  };

  const flush = async (): Promise<void> => {
    if (pending) clearTimeout(pending);
    pending = null;
    if (finished) return;
    if (writing) {
      dirty = true;
      return;
    }
    dirty = false;
    let result: SsePull;
    try {
      result = source.pull();
    } catch (err) {
      log.error('live stream build failed', { error: errorMessage(err) });
      return;
    }
    await send(result.messages);
    if (result.end !== undefined) await finish(result.end);
  };

  function schedule(): void {
    if (pending || finished) return;
    const wait = Math.max(0, lastSentAt + limits.minIntervalMs - Date.now());
    pending = setTimeout(() => { void flush(); }, wait);
  }

  async function finish(reason: EndReason | null): Promise<void> {
    if (finished) return;
    finished = true;
    if (pending) clearTimeout(pending);
    for (const t of timers) clearInterval(t);
    unsubscribe();
    slot.release();
    let dropped = reason === 'slow_client';
    if (reason !== null && !dropped && !stream.aborted) {
      // A client that does not take the end message within a second is dropped.
      const sent = await Promise.race([
        stream.write(`event: end\ndata: ${JSON.stringify({ reason })}\n\n`).then(() => true),
        new Promise<false>((r) => setTimeout(() => { r(false); }, 1000).unref()),
      ]);
      dropped = !sent;
    }
    if (dropped) {
      try {
        source.drop();
      } catch (err) {
        log.warn('dropping a live stream connection failed', { error: errorMessage(err) });
      }
    }
    resolveDone();
  }

  const unsubscribe = source.subscribe(schedule);
  slot.register({
    end: (reason) => { void finish(reason); },
    ping: () => { if (!writing && !finished) void write(': ping\n\n'); },
    done,
  });
  stream.onAbort(() => { void finish(null); });

  // Timers before the first write: finish() (abort, shutdown, slow client)
  // can run during it and must find them to clear them.
  timers.push(setInterval(() => {
    if (finished) return;
    // An idle stream (a parked bus) must end too when the data goes stale.
    if (source.isLive && !source.isLive()) {
      void finish('unavailable');
      return;
    }
    if (!writing) void write(': ping\n\n');
  }, limits.heartbeatS * 1000));
  const untilExpiry = Math.min(source.expiresAt - Date.now(), 2 ** 31 - 1);
  timers.push(setTimeout(() => { void finish('token_expired'); }, Math.max(0, untilExpiry)));
  if (await write(`retry: ${limits.retryMs}\n\n`) && !isFinished()) await send(first);
  await done;
}
