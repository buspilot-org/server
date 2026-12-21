/**
 * Route channels on Centrifugo (server#312; decisions in server#306).
 *
 * - **Channels:** one per route and route view key
 *   (`route:<route>_<hash of the key>`, AccessIndex.viewKey with kind
 *   `route`). Viewers with the same key get the same view, so riders with
 *   the same audiences share a channel. A channel carries the route's live
 *   part (`routeView(…, 'live')`, server#311); the day list stays on HTTP.
 * - **Tokens:** the Engine signs a connection token and one subscription
 *   token per channel (HS256, `CENTRIFUGO_TOKEN_SECRET`), valid for
 *   `tokenTtlS` (10 min by default), only for routes the viewer may see.
 *   Clients ask again before they expire.
 * - **Holders:** the Engine remembers who got a token for which channel,
 *   until that token expires. It publishes only channels that have holders.
 * - **Publishing:** at most once per `intervalMs`, only channels whose route
 *   changed (or everything after a reload), and only when the view changed
 *   (the hash without `generatedAt`), with `delta: true`: Centrifugo sends
 *   subscribers fossil deltas and keeps the last publication for new ones.
 * - **Revocation:** whenever a channel wakes, and at least every
 *   `recheckMs`, each holder's access is checked again with AccessIndex
 *   (`P-LIVE-MIRRORS-RLS`): the route must still be visible and the holder's
 *   key must still lead to this channel. Anyone who lost access is
 *   unsubscribed through the server API, before anything new is published.
 *   A revoked holder is unsubscribed again on every later wake of the
 *   channel until its token expires: a client that subscribes again with
 *   its old token is thrown out each time, and the token's expiry ends it.
 * - **Restarts:** Centrifugo keeps channels in memory. When its node id
 *   changes, or it answers again after it could not be reached, every
 *   channel is published again at once.
 * - **Fails closed:** while the live directory is not fresh (hub.fresh),
 *   nothing is published and no token is issued (the member endpoints answer
 *   503).
 *
 * Centrifugo never calls the Engine (no proxy): a restart storm of
 * subscriptions costs the Engine nothing.
 */
import { createHash, createHmac } from 'node:crypto';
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
  publishedBytes: number;
  unsubscribes: number;
  revoked: number;
  republishes: number;
  errors: number;
  lastFlushMs: number;
}

const b64 = (s: string | Buffer): string => Buffer.from(s).toString('base64url');
const hash = (s: string, len: number): string => createHash('sha256').update(s).digest('hex').slice(0, len);

export function signJwt(secret: string, payload: Record<string, unknown>): string {
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

/**
 * The channel of a route and route view key. A ref (imported route) can be
 * longer than a channel name may be, so it is hashed too.
 */
export function routeChannel(routeId: string, viewKey: string): string {
  return `route:${isUuid(routeId) ? routeId : `r${hash(routeId, 32)}`}_${hash(viewKey, 16)}`;
}

interface Holder {
  /** When the holder's last token expires (ms). */
  until: number;
  /** Lost access: unsubscribed on every wake of the channel until `until`. */
  revoked: boolean;
  /** The last unsubscribe went through. */
  told: boolean;
}

interface Channel { routeId: string; holders: Map<string, Holder> }

type Command =
  | { kind: 'unsubscribe'; channel: string; user: string }
  | { kind: 'publish'; channel: string; data: object; hash: string };

type Hub = Pick<LiveHub, 'context' | 'fresh' | 'onChange'>;

export class CentrifugoPublisher {
  readonly #hub: Hub;
  readonly #shared: SharedViews;
  readonly #opts: Required<Omit<CentrifugoOptions, 'fetch'>>;
  readonly #fetch: typeof fetch;
  readonly #log: Logger;
  readonly #channels = new Map<string, Channel>();
  /** Hash of the last view published per channel. */
  readonly #last = new Map<string, string>();
  readonly #dirty = new Set<string>();
  /** Channels with their first holder since the last flush. */
  readonly #fresh = new Set<string>();
  #all = true;
  #republish = false;
  #recheckedAt = 0;
  /** Centrifugo's node ids at the last check; null: not known yet. */
  #nodes: string | null = null;
  #unreachable = false;
  #busy = false;
  readonly #timers: NodeJS.Timeout[] = [];
  readonly #unlisten: () => void;
  readonly metrics: CentrifugoMetrics = { publishes: 0, publishedBytes: 0, unsubscribes: 0, revoked: 0, republishes: 0, errors: 0, lastFlushMs: 0 };

  constructor(hub: Hub, shared: SharedViews, opts: CentrifugoOptions, log: Logger) {
    this.#hub = hub;
    this.#shared = shared;
    this.#opts = { tokenTtlS: 600, intervalMs: 1000, checkMs: 5000, recheckMs: 30_000, ...opts };
    this.#fetch = opts.fetch ?? fetch;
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
      const channel = routeChannel(id, key);
      out[asked] = { channel, token: signJwt(this.#opts.tokenSecret, { sub: uid, channel, iat, exp }) };
      let ch = this.#channels.get(channel);
      if (!ch) {
        ch = { routeId: id, holders: new Map() };
        this.#channels.set(channel, ch);
        this.#fresh.add(channel);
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
    return routeChannel(routeId, ctx.dir.access.viewKey(uid, ctx.now, 'route')) === channel;
  }

  /** Checks access, unsubscribes those who lost it, publishes what changed. */
  async flush(): Promise<void> {
    if (this.#busy) return;
    const ctx = this.#hub.context();
    if (!ctx || !this.#hub.fresh) return;
    const t0 = performance.now();
    const now = ctx.now.getTime();
    const full = this.#all || this.#republish || now - this.#recheckedAt >= this.#opts.recheckMs;
    if (full) this.#recheckedAt = now;
    const dirty = new Set(this.#dirty);
    const fresh = new Set(this.#fresh);
    this.#all = false;
    this.#republish = false;
    this.#dirty.clear();
    this.#fresh.clear();
    const commands: Command[] = [];
    const publishes: Command[] = [];
    for (const [name, ch] of this.#channels) {
      for (const [uid, h] of ch.holders) if (h.until <= now) ch.holders.delete(uid);
      if (ch.holders.size === 0) {
        this.#channels.delete(name);
        this.#last.delete(name);
        continue;
      }
      const woke = full || dirty.has(ch.routeId) || fresh.has(name);
      let viewer: string | null = null;
      for (const [uid, h] of ch.holders) {
        if (woke && !h.revoked && !this.#holds(ctx, uid, ch.routeId, name)) {
          h.revoked = true;
          h.told = false;
          this.metrics.revoked++;
        }
        if (h.revoked) {
          if (woke || !h.told) commands.push({ kind: 'unsubscribe', channel: name, user: uid });
        } else {
          viewer ??= uid;
        }
      }
      if (!woke || viewer === null) continue;
      const v = { uid: viewer };
      const s = this.#shared.get('route', ch.routeId, ctx, v, () => routeView(ctx, v, ch.routeId, 'live'), 'live');
      if (!s) continue;
      const h = s.digest().whole;
      if (this.#last.get(name) !== h) publishes.push({ kind: 'publish', channel: name, data: s.view, hash: h });
    }
    // Unsubscribes first: nobody who lost access gets the next view.
    commands.push(...publishes);
    if (commands.length === 0) return;
    this.#busy = true;
    try {
      await this.#send(commands);
    } finally {
      this.metrics.lastFlushMs = Math.round(performance.now() - t0);
      this.#busy = false;
    }
  }

  async #send(commands: readonly Command[]): Promise<void> {
    const body = JSON.stringify({
      commands: commands.map((c) => c.kind === 'publish'
        ? { publish: { channel: c.channel, data: c.data, delta: true } }
        : { unsubscribe: { channel: c.channel, user: c.user } }),
    });
    let replies: unknown[];
    try {
      const res = await this.#api('batch', body) as { replies?: unknown[] };
      replies = res.replies ?? [];
    } catch (err) {
      this.metrics.errors++;
      // Centrifugo may have restarted: once it answers again, everything is published again.
      if (!this.#unreachable) this.#log.warn('Centrifugo could not be reached', { error: errorMessage(err) });
      this.#unreachable = true;
      for (const c of commands) this.#failed(c);
      return;
    }
    this.metrics.publishedBytes += body.length;
    commands.forEach((c, i) => {
      const r = replies[i] as { error?: { message?: string } } | undefined;
      if (r === undefined || r.error) {
        this.metrics.errors++;
        this.#log.warn('Centrifugo refused a command', { command: c.kind, channel: c.channel, error: r?.error?.message ?? 'no reply' });
        this.#failed(c);
      } else if (c.kind === 'publish') {
        this.#last.set(c.channel, c.hash);
        this.metrics.publishes++;
      } else {
        const h = this.#channels.get(c.channel)?.holders.get(c.user);
        if (h) h.told = true;
        this.metrics.unsubscribes++;
      }
    });
  }

  /** Tried again on the next flush. */
  #failed(c: Command): void {
    if (c.kind === 'publish') {
      this.#last.delete(c.channel);
      this.#fresh.add(c.channel);
    } else {
      const h = this.#channels.get(c.channel)?.holders.get(c.user);
      if (h) h.told = false;
    }
  }

  /**
   * Checks Centrifugo's node ids: a new id (a restart) or an answer after it
   * could not be reached publishes every channel again at once.
   */
  async check(): Promise<void> {
    let nodes: string;
    try {
      const res = await this.#api('info', '{}') as { result?: { nodes?: { uid?: string }[] } };
      nodes = (res.result?.nodes ?? []).map((n) => n.uid ?? '').sort().join(',');
    } catch (err) {
      if (!this.#unreachable) this.#log.warn('Centrifugo could not be reached', { error: errorMessage(err) });
      this.#unreachable = true;
      return;
    }
    const restarted = this.#unreachable || (this.#nodes !== null && this.#nodes !== nodes);
    this.#nodes = nodes;
    this.#unreachable = false;
    if (!restarted) return;
    this.#log.info('Centrifugo restarted or is back: publishing every channel again', { channels: this.#channels.size });
    this.metrics.republishes++;
    this.#last.clear();
    this.#republish = true;
    for (const ch of this.#channels.values()) for (const h of ch.holders.values()) h.told = false;
    await this.flush();
  }

  async #api(method: 'batch' | 'info', body: string): Promise<unknown> {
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
