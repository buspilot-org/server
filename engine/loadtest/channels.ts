/**
 * Route channels on Centrifugo, as the rider app holds them since 1.0.3
 * (rider-app#169: route_channels.dart, channel_client.dart; server#312).
 *
 * A rider asks the engine for tokens (`GET /v1/live/centrifugo/token`) for
 * the routes of its stream (at most 20), opens one WebSocket connection to
 * Centrifugo with the protobuf protocol (as the Dart client), and subscribes
 * to each route's channel with fossil deltas and recovery, so the channel's
 * last publication arrives first. While the channels work, its topic stream
 * carries no `route:` topics and the poll leaves those routes out.
 *
 * Like the app: tokens are asked again before they expire (`getToken`) and
 * when Centrifugo unsubscribes a channel (access changed), at most once per
 * route and minute; `{"resubscribe": true}` asks for new tokens and moves to
 * the new channel; a `404` from the token endpoint switches the channels off
 * for an hour; without a connection after 10 s the rider uses its stream for
 * routes again, and tries again with a back-off of 5 s doubling to 3 min.
 */
import { Centrifuge, type Subscription, UnauthorizedError } from 'centrifuge/build/protobuf';
import type { Metrics } from './metrics.ts';
import { discard, type Slots } from './util.ts';

export interface ChannelContext {
  engineUrl: string;
  metrics: Metrics;
  slots: Slots;
  signal: AbortSignal;
  stats: ChannelStats;
  /** Throws for a WebSocket URL the run may not connect to (local only, as every other target). */
  checkUrl: (url: string) => void;
}

export interface ChannelStats {
  /** Connections to Centrifugo that are open now. */
  connected: number;
  /** Channels subscribed now. */
  subscribed: number;
  /** Publications received (the first one on subscribe included). */
  publications: number;
  /** Bytes of publication data after deltas were applied. */
  dataBytes: number;
  /** Channels Centrifugo unsubscribed (revocation, or an engine restart). */
  unsubscribed: number;
  /** `{"resubscribe": true}` publications received. */
  resubscribes: number;
  /** Connections that ended while the run went on. */
  disconnects: number;
}

export function newChannelStats(): ChannelStats {
  return { connected: 0, subscribed: 0, publications: 0, dataBytes: 0, unsubscribed: 0, resubscribes: 0, disconnects: 0 };
}

/** The token endpoint's answer (engine README, "Route channels on Centrifugo"). */
export interface ChannelTokens {
  url: string;
  connection: string;
  expiresAt: string;
  routes: Record<string, { channel: string; token: string }>;
}

/** Reads the token endpoint's JSON; null when it is not the expected shape or the URL is not ws/wss. */
export function parseChannelTokens(json: unknown): ChannelTokens | null {
  if (json === null || typeof json !== 'object') return null;
  const j = json as Record<string, unknown>;
  if (typeof j.url !== 'string' || typeof j.connection !== 'string' || typeof j.expiresAt !== 'string') return null;
  if (!/^wss?:\/\//.test(j.url)) return null;
  const routes: ChannelTokens['routes'] = {};
  if (j.routes !== null && typeof j.routes === 'object') {
    for (const [id, v] of Object.entries(j.routes as Record<string, unknown>)) {
      const r = v as Record<string, unknown> | null;
      if (r !== null && typeof r.channel === 'string' && typeof r.token === 'string') routes[id] = { channel: r.channel, token: r.token };
    }
  }
  return { url: j.url, connection: j.connection, expiresAt: j.expiresAt, routes };
}

/** True for a publication that asks for new tokens (the engine restarted). */
export function isResubscribe(data: unknown): boolean {
  let v: unknown = data;
  if (v instanceof Uint8Array) {
    try {
      v = JSON.parse(new TextDecoder().decode(v));
    } catch {
      return false;
    }
  }
  return v !== null && typeof v === 'object' && (v as Record<string, unknown>).resubscribe === true;
}

interface Held { channel: string; sub: Subscription; delivered: boolean; on: boolean }

const CONNECT_GRACE_MS = 10_000;
const OFF_FOR_MS = 3_600_000;
const REVOKE_HOLD_MS = 60_000;
const MIN_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 180_000;
const ASK_TIMEOUT_MS = 8_000;
/** Answers this young are shared by the connection's and the channels' `getToken`. */
const ANSWER_REUSE_MS = 5_000;
/** "Route channels off" is printed once per run, not once per rider. */
let refusedLogged = false;

/** One rider's channels: one connection, a subscription per route. */
export class RouteChannels {
  readonly #c: ChannelContext;
  readonly #bearer: (force?: boolean) => string;
  #routes: string[] = [];
  #client: Centrifuge | null = null;
  readonly #subs = new Map<string, Held>();
  #connected = false;
  #failed = false;
  #offUntil = 0;
  #backoffMs = MIN_BACKOFF_MS;
  #retryAt = 0;
  #graceTimer: ReturnType<typeof setTimeout> | null = null;
  readonly #revokedAt = new Map<string, number>();
  #answer: { at: number; routes: string; tokens: ChannelTokens } | null = null;
  #inflight: Promise<ChannelTokens | null> | null = null;
  #inflightKey = '';
  /** The route list each answer was asked for. */
  readonly #keyOf = new WeakMap<ChannelTokens, string>();
  #stopped = false;

  constructor(c: ChannelContext, bearer: (force?: boolean) => string) {
    this.#c = c;
    this.#bearer = bearer;
    c.signal.addEventListener('abort', () => {
      this.stop();
    }, { once: true });
  }

  /** True while the channels carry the routes: the stream drops its route topics. */
  get active(): boolean {
    return !this.#stopped && Date.now() >= this.#offUntil && !this.#failed && this.#routes.length > 0;
  }

  /** True when the route's channel has delivered its view. */
  delivered(route: string): boolean {
    return this.active && this.#subs.get(route)?.delivered === true;
  }

  /** The routes to hold (the stream's route topics); starts, changes or ends the channels. */
  async setRoutes(routes: readonly string[]): Promise<void> {
    if (this.#stopped) return;
    const next = [...routes].slice(0, 20);
    const same = next.length === this.#routes.length && next.every((r, i) => r === this.#routes[i]);
    if (same && (this.#client !== null || Date.now() < this.#retryAt || Date.now() < this.#offUntil)) return;
    this.#routes = next;
    for (const [route, s] of this.#subs) {
      if (!next.includes(route)) this.#drop(route, s);
    }
    if (next.length === 0) {
      this.#close();
      return;
    }
    if (Date.now() < this.#offUntil || Date.now() < this.#retryAt) return;
    const tokens = await this.#ask(next);
    if (tokens === null || this.stopped) return;
    this.#apply(tokens);
  }

  /** True once the run ended (a getter, so checks after an await are not narrowed away). */
  get stopped(): boolean {
    return this.#stopped;
  }

  stop(): void {
    this.#stopped = true;
    this.#close();
  }

  #close(): void {
    for (const [route, s] of this.#subs) this.#drop(route, s);
    this.#clearGrace();
    if (this.#client !== null) {
      const client = this.#client;
      this.#client = null;
      client.removeAllListeners();
      client.disconnect();
      if (this.#connected) this.#c.stats.connected--;
    }
    this.#connected = false;
  }

  #clearGrace(): void {
    if (this.#graceTimer !== null) clearTimeout(this.#graceTimer);
    this.#graceTimer = null;
  }

  #drop(route: string, s: Held): void {
    this.#subs.delete(route);
    s.sub.removeAllListeners();
    if (s.on) this.#c.stats.subscribed--;
    s.on = false;
    s.sub.unsubscribe();
    this.#client?.removeSubscription(s.sub);
  }

  /** Asks the engine for tokens; one request at a time, young answers shared. null: none (the error is recorded). */
  async #ask(routes: readonly string[], force = false): Promise<ChannelTokens | null> {
    const key = routes.join(',');
    if (!force && this.#answer !== null && this.#answer.routes === key && Date.now() - this.#answer.at < ANSWER_REUSE_MS) return this.#answer.tokens;
    if (this.#inflight !== null) {
      // Share only a request for the same routes; otherwise ask again once it is done.
      if (!force && this.#inflightKey === key) return this.#inflight;
      await this.#inflight;
      if (this.stopped) return null;
      return this.#ask(routes, force);
    }
    this.#inflightKey = key;
    const c = this.#c;
    this.#inflight = c.slots.run(async (): Promise<ChannelTokens | null> => {
      const conn = new AbortController();
      const timer = setTimeout(() => {
        conn.abort();
      }, ASK_TIMEOUT_MS);
      try {
        const url = `${c.engineUrl}/v1/live/centrifugo/token?routes=${routes.map(encodeURIComponent).join(',')}`;
        const res = await c.metrics.time('GET /v1/live/centrifugo/token', () => fetch(url, {
          headers: { Authorization: `Bearer ${this.#bearer(force)}`, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.any([c.signal, conn.signal]),
        }), c.signal);
        if (res === null) {
          this.#failSoon();
          return null;
        }
        if (res.status === 404) {
          await discard(res);
          this.#offUntil = Date.now() + OFF_FOR_MS;
          this.#close();
          return null;
        }
        if (res.status !== 200) {
          await discard(res);
          this.#failSoon();
          return null;
        }
        let tokens = parseChannelTokens(await res.json());
        if (tokens !== null) {
          try {
            c.checkUrl(tokens.url);
          } catch (e) {
            // A target the run may not reach: no channels for this rider.
            if (!refusedLogged) process.stdout.write(`Route channels off: ${(e as Error).message}\n`);
            refusedLogged = true;
            this.#offUntil = Infinity;
            tokens = null;
          }
        }
        if (tokens === null) this.#failSoon();
        else {
          this.#answer = { at: Date.now(), routes: key, tokens };
          this.#keyOf.set(tokens, key);
        }
        return tokens;
      } catch {
        this.#failSoon();
        return null;
      } finally {
        clearTimeout(timer);
      }
    }, c.signal).finally(() => {
      this.#inflight = null;
    });
    return this.#inflight;
  }

  /** No tokens: without a connection, the stream takes the routes back and a retry waits. */
  #failSoon(): void {
    if (this.#connected) return;
    this.#failed = true;
    this.#retryAt = Date.now() + this.#backoffMs * (0.8 + Math.random() * 0.4);
    this.#backoffMs = Math.min(MAX_BACKOFF_MS, this.#backoffMs * 2);
  }

  #apply(tokens: ChannelTokens): void {
    // An answer for routes the rider no longer holds: the newer setRoutes asks for its own.
    if (this.#keyOf.get(tokens) !== this.#routes.join(',')) return;
    if (this.#client === null) this.#open(tokens);
    for (const route of this.#routes) {
      const t = tokens.routes[route];
      const held = this.#subs.get(route);
      if (held !== undefined && t !== undefined && held.channel === t.channel) continue;
      if (held !== undefined) this.#drop(route, held);
      if (t !== undefined) this.#subscribe(route, t.channel, t.token);
    }
  }

  #open(tokens: ChannelTokens): void {
    const c = this.#c;
    this.#clearGrace();
    const client = new Centrifuge(tokens.url, {
      token: tokens.connection,
      getToken: async () => {
        const t = await this.#ask(this.#routes);
        if (t === null) throw new Error('no token');
        return t.connection;
      },
      websocket: globalThis.WebSocket,
      name: 'loadtest',
      minReconnectDelay: MIN_BACKOFF_MS,
      maxReconnectDelay: MAX_BACKOFF_MS,
    });
    this.#client = client;
    this.#failed = false;
    this.#graceTimer = setTimeout(() => {
      this.#graceTimer = null;
      if (!this.#connected) this.#failed = true;
    }, CONNECT_GRACE_MS);
    client.on('connected', () => {
      if (!this.#connected) c.stats.connected++;
      this.#connected = true;
      this.#failed = false;
      this.#backoffMs = MIN_BACKOFF_MS;
    });
    client.on('connecting', () => {
      if (this.#connected) {
        c.stats.connected--;
        c.stats.disconnects++;
      }
      this.#connected = false;
    });
    client.on('disconnected', () => {
      // Final (a token refused, or closed for good): the stream takes the routes, a retry waits.
      if (this.#client !== client) return;
      this.#clearGrace();
      if (this.#connected) {
        c.stats.connected--;
        c.stats.disconnects++;
      }
      this.#connected = false;
      this.#client = null;
      for (const [route, s] of this.#subs) this.#drop(route, s);
      this.#failSoon();
    });
    client.connect();
  }

  #subscribe(route: string, channel: string, token: string): void {
    const client = this.#client;
    if (client === null) return;
    const c = this.#c;
    const old = client.getSubscription(channel);
    if (old !== null) client.removeSubscription(old);
    const sub = client.newSubscription(channel, {
      token,
      getToken: async () => {
        const t = await this.#ask(this.#routes);
        const mine = t?.routes[route];
        if (t === null) throw new Error('no token');
        // No longer visible: the subscription ends.
        if (mine === undefined || mine.channel !== channel) throw new UnauthorizedError('gone');
        return mine.token;
      },
      delta: 'fossil',
      since: { offset: 0, epoch: '' },
    });
    const held: Held = { channel, sub, delivered: false, on: false };
    this.#subs.set(route, held);
    sub.on('subscribed', () => {
      if (!held.on) c.stats.subscribed++;
      held.on = true;
    });
    sub.on('subscribing', () => {
      // Resubscribing (after a reconnect): not delivering until subscribed again, so the rider polls it.
      if (held.on) c.stats.subscribed--;
      held.on = false;
      held.delivered = false;
    });
    sub.on('publication', (ctx) => {
      c.stats.publications++;
      const data: unknown = ctx.data;
      if (data instanceof Uint8Array) c.stats.dataBytes += data.byteLength;
      if (isResubscribe(data)) {
        c.stats.resubscribes++;
        held.delivered = false;
        this.#answer = null;
        void this.#ask(this.#routes).then((t) => {
          if (t !== null && !this.#stopped) this.#apply(t);
        });
        return;
      }
      held.delivered = true;
    });
    sub.on('unsubscribed', (ctx) => {
      if (this.#subs.get(route)?.sub !== sub) return;
      // 0: we unsubscribed ourselves.
      if (ctx.code === 0) return;
      c.stats.unsubscribed++;
      this.#drop(route, held);
      const last = this.#revokedAt.get(route) ?? 0;
      this.#revokedAt.set(route, Date.now());
      if (Date.now() - last < REVOKE_HOLD_MS) return;
      this.#answer = null;
      void this.#ask(this.#routes, true).then((t) => {
        if (t !== null && !this.#stopped) this.#apply(t);
      });
    });
    sub.subscribe();
  }
}
