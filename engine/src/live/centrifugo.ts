/**
 * Route channels on Centrifugo (server#312; decisions in server#306).
 *
 * - **Channels:** one per route and route view key
 *   (`route:<route>_<hash of the key>`, AccessIndex.viewKey with kind
 *   `route`). Viewers with the same key get the same view, so riders with
 *   the same audiences share a channel. A channel carries the route's live
 *   part (`routeView(…, 'live')`, server#311); the day list stays on HTTP.
 *   The hash is salted per Engine process: after an Engine restart every
 *   channel has a new name, so nobody keeps a channel the new process does
 *   not know about.
 * - **Tokens:** the Engine signs a connection token and one subscription
 *   token per channel (HS256, `CENTRIFUGO_TOKEN_SECRET`), valid for
 *   `tokenTtlS` (10 min by default), only for routes the viewer may see.
 *   Clients ask again before they expire.
 * - **Holders:** the Engine remembers who got a token for which channel,
 *   until that token expires. It publishes only channels that have holders.
 * - **Publishing:** at most once per `intervalMs`, only channels whose route
 *   changed (or everything after a reload), and only when the view changed
 *   (the hash without `generatedAt`) or was last published `refreshMs` ago
 *   (so Centrifugo's cached publication never runs out), with `delta: true`:
 *   Centrifugo sends subscribers fossil deltas and keeps the last
 *   publication for new ones.
 * - **Revocation:** whenever a channel wakes, and at least every
 *   `recheckMs`, each holder's access is checked again with AccessIndex
 *   (`P-LIVE-MIRRORS-RLS`): the route must still be visible and the holder's
 *   key must still lead to this channel. Anyone who lost access is
 *   unsubscribed through the server API; publications go out only after
 *   that went through, and not to a channel whose unsubscribe failed. A
 *   revoked holder is unsubscribed again before every later publication on
 *   the channel and on every full check, until its token expires: a client
 *   that subscribes again with its old token on purpose still gets the
 *   channel's publications between those, until the token's expiry ends it
 *   (D-CHANNEL-TOKEN-TTL).
 * - **Engine restarts:** at the first answer from Centrifugo, every `route:`
 *   channel it has that this process did not make (the old process's) gets
 *   one publication `{"v": 1, "resubscribe": true}`, without data: its
 *   clients ask for new tokens.
 * - **Centrifugo restarts:** Centrifugo keeps channels in memory. When its
 *   node id changes, or it answers again after it could not be reached,
 *   every channel is published again at once.
 * - **Fails closed:** while the live directory is not fresh (hub.fresh),
 *   nothing is published and no token is issued (the member endpoints answer
 *   503).
 *
 * Centrifugo never calls the Engine (no proxy): a restart storm of
 * subscriptions costs the Engine nothing.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { Change, LiveHub } from './hub.ts';
import { isUuid } from './ids.ts';
import type { SharedViews } from './shared-views.ts';
import { routeView, type ViewContext } from './views.ts';

export interface CentrifugoOptions {
  /** Centrifugo's HTTP server API, e.g. http://centrifugo:8000 (never exposed). */
  apiUrl: string;
  apiKey: string;
  /** HMAC key for connection and subscription tokens (Centrifugo's `client.token.hmac_secret_key`). */
  tokenSecret: string;
  /** Where clients connect (WebSocket), handed out with the tokens. */
  clientUrl: string;
  /** Token lifetime (s). */
  tokenTtlS?: number;
  /** Publishing interval (ms); 0: no timers (tests call flush and check). */
  intervalMs?: number;
  /** How often Centrifugo's node id is checked (ms). */
  checkMs?: number;
  /** Every holder's access is checked at least this often (ms), whether its route changed or not. */
  recheckMs?: number;
  /** An unchanged view is published again after this long (ms); Centrifugo's `history_ttl` must be longer. */
  refreshMs?: number;
  /** Salt of channel names; random per process by default. */
  salt?: string;
  fetch?: typeof fetch;
}

export interface CentrifugoTokens {
  url: string;
  connection: string;
  /** When the tokens expire (ISO time): ask again before. */
  expiresAt: string;
  /** By route as asked for (id or ref); routes the viewer may not see are left out. */
  routes: Record<string, { channel: string; token: string }>;
}

export interface CentrifugoMetrics {
  publishes: number;
  /** UTF-8 bytes of publication batches sent. */
  publishedBytes: number;
  unsubscribes: number;
  revoked: number;
  republishes: number;
  /** Channels of an earlier Engine process told to resubscribe. */
  retired: number;
  errors: number;
  lastFlushMs: number;
}

/** What a channel of an earlier Engine process gets: no data, ask for new tokens. */
export const RESUBSCRIBE = { v: 1, resubscribe: true } as const;

const b64 = (s: string | Buffer): string => Buffer.from(s).toString('base64url');
const hash = (s: string, len: number): string => createHash('sha256').update(s).digest('hex').slice(0, len);

export function signJwt(secret: string, payload: Record<string, unknown>): string {
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

/**
 * The channel of a route and route view key under `salt`. A ref (imported
 * route) can be longer than a channel name may be, so it is hashed too.
 */
export function routeChannel(routeId: string, viewKey: string, salt: string): string {
  return `route:${isUuid(routeId) ? routeId : `r${hash(routeId, 32)}`}_${hash(`${salt}\n${viewKey}`, 16)}`;
}

interface Holder {
  /** When the holder's last token expires (ms). */
  until: number;
  /** Lost access: unsubscribed again until `until`. */
  revoked: boolean;
  /** The last unsubscribe went through. */
  told: boolean;
}

interface Channel { routeId: string; holders: Map<string, Holder> }

interface Unsubscribe { channel: string; user: string }
interface Publish { channel: string; data: object; hash: string }

type Hub = Pick<LiveHub, 'context' | 'fresh' | 'onChange'>;

const WARN_EVERY_MS = 60_000;

export class CentrifugoPublisher {
  readonly #hub: Hub;
  readonly #shared: SharedViews;
  readonly #opts: Required<Omit<CentrifugoOptions, 'fetch' | 'salt'>>;
  readonly #fetch: typeof fetch;
  readonly #log: Logger;
  readonly #salt: string;
  readonly #channels = new Map<string, Channel>();
  /** Hash and time (ms) of the last view published per channel. */
  readonly #last = new Map<string, { hash: string; at: number }>();
  readonly #dirty = new Set<string>();
  /** Channels with their first holder, or a failed publication, since the last flush. */
  readonly #added = new Set<string>();
  #all = true;
  #republish = false;
  #recheckedAt = 0;
  /** Centrifugo's node ids at the last check; null: not known yet. */
  #nodes: string | null = null;
  #unreachable = false;
  /** The old process's channels were told to resubscribe. */
  #retired = false;
  /** Moves when Centrifugo restarted: answers to commands sent before are ignored. */
  #gen = 0;
  #flushing = false;
  #checking = false;
  readonly #warned = new Map<string, number>();
  readonly #timers: NodeJS.Timeout[] = [];
  readonly #unlisten: () => void;
  readonly metrics: CentrifugoMetrics = { publishes: 0, publishedBytes: 0, unsubscribes: 0, revoked: 0, republishes: 0, retired: 0, errors: 0, lastFlushMs: 0 };

  constructor(hub: Hub, shared: SharedViews, opts: CentrifugoOptions, log: Logger) {
    this.#hub = hub;
    this.#shared = shared;
    const { fetch: f, salt, ...rest } = opts;
    this.#opts = { tokenTtlS: 600, intervalMs: 1000, checkMs: 5000, recheckMs: 30_000, refreshMs: 300_000, ...rest };
    this.#fetch = f ?? fetch;
    this.#salt = salt ?? randomBytes(12).toString('base64url');
    this.#log = log;
    this.#unlisten = hub.onChange((c: Change) => {
      if (c.all) this.#all = true;
      else for (const id of c.routeIds) this.#dirty.add(id);
    });
    if (this.#opts.intervalMs > 0) {
      const flush = setInterval(() => { void this.flush(); }, this.#opts.intervalMs);
      const check = setInterval(() => { void this.check(); }, this.#opts.checkMs);
      flush.unref();
      check.unref();
      this.#timers.push(flush, check);
    }
  }

  close(): void {
    for (const t of this.#timers) clearInterval(t);
    this.#unlisten();
  }

  /** For the health endpoint. */
  get state(): { channels: number; holders: number; reachable: boolean } {
    let holders = 0;
    for (const ch of this.#channels.values()) holders += ch.holders.size;
    return { channels: this.#channels.size, holders, reachable: this.#nodes !== null && !this.#unreachable };
  }

  /** The channel a viewer with this route view key gets in this process. */
  channelOf(routeId: string, viewKey: string): string {
    return routeChannel(routeId, viewKey, this.#salt);
  }

  /**
   * Tokens for the routes this viewer may see now (`routes`: as asked for
   * and the Postgres id). The viewer becomes a holder of each channel.
   */
  tokens(ctx: ViewContext, uid: string, routes: readonly { asked: string; id: string }[]): CentrifugoTokens {
    const iat = Math.floor(ctx.now.getTime() / 1000);
    const exp = iat + this.#opts.tokenTtlS;
    const key = ctx.dir.access.viewKey(uid, ctx.now, 'route');
    const out: Record<string, { channel: string; token: string }> = {};
    for (const { asked, id } of routes) {
      if (!ctx.dir.routes.has(id) || ctx.dir.access.routeAccess(uid, id) === 0) continue;
      const channel = this.channelOf(id, key);
      out[asked] = { channel, token: signJwt(this.#opts.tokenSecret, { sub: uid, channel, iat, exp }) };
      let ch = this.#channels.get(channel);
      if (!ch) {
        ch = { routeId: id, holders: new Map() };
        this.#channels.set(channel, ch);
        this.#added.add(channel);
      }
      const before = ch.holders.get(uid);
      // Access was just checked: a holder revoked earlier holds it again.
      ch.holders.set(uid, { until: Math.max(exp * 1000, before?.until ?? 0), revoked: false, told: false });
    }
    return {
      url: this.#opts.clientUrl,
      connection: signJwt(this.#opts.tokenSecret, { sub: uid, iat, exp }),
      expiresAt: new Date(exp * 1000).toISOString(),
      routes: out,
    };
  }

  /** Whether `uid` may still hold `channel`: the route is visible and the viewer's key still leads there. */
  #holds(ctx: ViewContext, uid: string, routeId: string, channel: string): boolean {
    if (!ctx.dir.routes.has(routeId) || ctx.dir.access.routeAccess(uid, routeId) === 0) return false;
    return this.channelOf(routeId, ctx.dir.access.viewKey(uid, ctx.now, 'route')) === channel;
  }

  /** Checks access, unsubscribes those who lost it, then publishes what changed. */
  async flush(): Promise<void> {
    if (this.#flushing) return;
    const ctx = this.#hub.context();
    if (!ctx || !this.#hub.fresh) return;
    const t0 = performance.now();
    const now = ctx.now.getTime();
    const full = this.#all || this.#republish || now - this.#recheckedAt >= this.#opts.recheckMs;
    if (full) this.#recheckedAt = now;
    const dirty = new Set(this.#dirty);
    const added = new Set(this.#added);
    this.#all = false;
    this.#republish = false;
    this.#dirty.clear();
    this.#added.clear();
    const unsubscribes: Unsubscribe[] = [];
    const publishes: Publish[] = [];
    for (const [name, ch] of this.#channels) {
      for (const [uid, h] of ch.holders) if (h.until <= now) ch.holders.delete(uid);
      if (ch.holders.size === 0) {
        this.#channels.delete(name);
        this.#last.delete(name);
        continue;
      }
      const woke = full || dirty.has(ch.routeId) || added.has(name);
      let viewer: string | null = null;
      for (const [uid, h] of ch.holders) {
        if (woke && !h.revoked && !this.#holds(ctx, uid, ch.routeId, name)) {
          h.revoked = true;
          h.told = false;
          this.metrics.revoked++;
        }
        if (!h.revoked) viewer ??= uid;
      }
      let publish: Publish | null = null;
      if (woke && viewer !== null) {
        const v = { uid: viewer };
        const s = this.#shared.get('route', ch.routeId, ctx, v, () => routeView(ctx, v, ch.routeId, 'live'), 'live');
        const h = s?.digest().whole;
        const last = this.#last.get(name);
        if (s && h !== undefined && (last?.hash !== h || now - last.at >= this.#opts.refreshMs)) publish = { channel: name, data: s.view, hash: h };
      }
      if (publish) publishes.push(publish);
      // Revoked holders: before every publication, on full checks, and until an unsubscribe went through.
      for (const [uid, h] of ch.holders) {
        if (h.revoked && (publish !== null || full || !h.told)) unsubscribes.push({ channel: name, user: uid });
      }
    }
    if (unsubscribes.length === 0 && publishes.length === 0) return;
    this.#flushing = true;
    try {
      const blocked = await this.#unsubscribe(unsubscribes);
      // Nobody who lost access gets the next view: not on a channel whose unsubscribe failed.
      const go = publishes.filter((p) => !blocked.has(p.channel));
      for (const p of publishes) if (blocked.has(p.channel)) this.#added.add(p.channel);
      await this.#publish(go, now);
    } finally {
      this.metrics.lastFlushMs = Math.round(performance.now() - t0);
      this.#flushing = false;
    }
  }

  /** Sends the unsubscribes; returns the channels where one failed. */
  async #unsubscribe(list: readonly Unsubscribe[]): Promise<Set<string>> {
    const blocked = new Set<string>();
    if (list.length === 0) return blocked;
    const replies = await this.#batch(list.map((u) => ({ unsubscribe: { channel: u.channel, user: u.user } })));
    list.forEach((u, i) => {
      const h = this.#channels.get(u.channel)?.holders.get(u.user);
      if (replies?.[i] === true) {
        if (h) h.told = true;
        this.metrics.unsubscribes++;
      } else {
        if (h) h.told = false;
        blocked.add(u.channel);
      }
    });
    return blocked;
  }

  async #publish(list: readonly Publish[], now: number): Promise<void> {
    if (list.length === 0) return;
    const gen = this.#gen;
    const replies = await this.#batch(list.map((p) => ({ publish: { channel: p.channel, data: p.data, delta: true } })), true);
    list.forEach((p, i) => {
      if (replies?.[i] !== true) {
        this.#last.delete(p.channel);
        this.#added.add(p.channel);
      } else if (gen === this.#gen && this.#channels.has(p.channel)) {
        // Not after a Centrifugo restart meanwhile (everything goes out again) or for a dropped channel.
        this.#last.set(p.channel, { hash: p.hash, at: now });
        this.metrics.publishes++;
      }
    });
  }

  /** One batch: per command true when Centrifugo carried it out; null when the batch failed. */
  async #batch(commands: readonly object[], count = false): Promise<boolean[] | null> {
    const body = JSON.stringify({ commands });
    let replies: unknown[];
    try {
      const res = await this.#api('batch', body) as { replies?: unknown[] };
      replies = res.replies ?? [];
    } catch (err) {
      this.metrics.errors++;
      // Centrifugo may have restarted: once it answers again, everything is published again.
      this.#warn('Centrifugo could not be reached', errorMessage(err));
      this.#unreachable = true;
      return null;
    }
    if (count) this.metrics.publishedBytes += Buffer.byteLength(body);
    return commands.map((c, i) => {
      const r = replies[i] as { error?: { message?: string } } | undefined;
      if (r !== undefined && !r.error) return true;
      this.metrics.errors++;
      this.#warn('Centrifugo refused a command', r?.error?.message ?? 'no reply', { command: Object.keys(c)[0] ?? '' });
      return false;
    });
  }

  /**
   * Checks Centrifugo's node ids: a new id (a restart) or an answer after it
   * could not be reached publishes every channel again at once. At the first
   * answer, tells the channels of an earlier Engine process to resubscribe.
   */
  async check(): Promise<void> {
    if (this.#checking) return;
    this.#checking = true;
    try {
      await this.#check();
    } finally {
      this.#checking = false;
    }
  }

  async #check(): Promise<void> {
    let nodes: string;
    try {
      const res = await this.#api('info', '{}') as { result?: { nodes?: { uid?: string }[] } };
      nodes = (res.result?.nodes ?? []).map((n) => n.uid ?? '').sort().join(',');
    } catch (err) {
      this.#warn('Centrifugo could not be reached', errorMessage(err));
      this.#unreachable = true;
      return;
    }
    const restarted = this.#unreachable || (this.#nodes !== null && this.#nodes !== nodes);
    this.#nodes = nodes;
    this.#unreachable = false;
    if (!this.#retired) await this.#retire();
    if (!restarted) return;
    this.#log.info('Centrifugo restarted or is back: publishing every channel again', { channels: this.#channels.size });
    this.metrics.republishes++;
    this.#gen++;
    this.#last.clear();
    this.#republish = true;
    for (const ch of this.#channels.values()) for (const h of ch.holders.values()) h.told = false;
    await this.flush();
  }

  /** The old process's channels (names under another salt): one data-free publication each. */
  async #retire(): Promise<void> {
    let names: string[];
    try {
      const res = await this.#api('channels', JSON.stringify({ pattern: 'route:*' })) as { result?: { channels?: Record<string, unknown> } };
      names = Object.keys(res.result?.channels ?? {}).filter((n) => n.startsWith('route:') && !this.#channels.has(n));
    } catch (err) {
      this.#warn('Centrifugo could not list channels', errorMessage(err));
      return;
    }
    if (names.length > 0) {
      const replies = await this.#batch(names.map((channel) => ({ publish: { channel, data: RESUBSCRIBE } })));
      if (replies === null || replies.includes(false)) return;
      this.metrics.retired += names.length;
      this.#log.info('channels of an earlier engine told to resubscribe', { channels: names.length });
    }
    this.#retired = true;
  }

  /** At most one warning per message a minute: a lasting refusal must not flood the log. */
  #warn(message: string, error: string, fields: Record<string, string> = {}): void {
    const key = `${message}\n${error}`;
    const now = Date.now();
    if (now - (this.#warned.get(key) ?? -Infinity) < WARN_EVERY_MS) return;
    this.#warned.set(key, now);
    this.#log.warn(message, { error, ...fields });
  }

  async #api(method: 'batch' | 'info' | 'channels', body: string): Promise<unknown> {
    const res = await this.#fetch(`${this.#opts.apiUrl}/api/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': this.#opts.apiKey },
      body,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`Centrifugo answered ${String(res.status)}`);
    return await res.json();
  }
}
