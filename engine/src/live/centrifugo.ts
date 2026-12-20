/**
 * SPIKE (server#299), not for production: route views published to
 * Centrifugo instead of sent on the Engine's own streams.
 *
 * - One channel per route and view key (`route:<id>_<hash of the key>`):
 *   viewers with the same view key get the same view (SharedViews relies
 *   on that too). The Engine publishes only channels it issued tokens for,
 *   built for one of their viewers, until the last token expires.
 * - The whole view is published on each change (at most once per
 *   `intervalMs` per route, only when it changed); Centrifugo sends the
 *   clients fossil deltas and keeps the last one for new subscribers.
 * - Access: the Engine signs connection and subscription tokens (HS256,
 *   `CENTRIFUGO_TOKEN_SECRET`) for the routes a viewer may see.
 */
import { createHash, createHmac } from 'node:crypto';
import type { Logger } from '../log.ts';
import type { Change, LiveHub } from './hub.ts';
import type { SharedViews } from './shared-views.ts';
import { routeView, type ViewContext } from './views.ts';

export interface CentrifugoOptions {
  apiUrl: string;
  apiKey: string;
  tokenSecret: string;
  intervalMs?: number;
  tokenTtlS?: number;
}

const b64 = (s: string | Buffer): string => Buffer.from(s).toString('base64url');

export function signJwt(secret: string, payload: Record<string, unknown>): string {
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

export const routeChannel = (routeId: string, viewKey: string): string =>
  `route:${routeId}_${createHash('sha256').update(viewKey).digest('hex').slice(0, 16)}`;

interface Published { routeId: string; uid: string; until: number }

export class CentrifugoPublisher {
  readonly #hub: LiveHub;
  readonly #shared: SharedViews;
  readonly #opts: Required<CentrifugoOptions>;
  readonly #log: Logger;
  readonly #dirty = new Set<string>();
  #all = true;
  readonly #last = new Map<string, string>();
  /** Channels with tokens out: the route, a viewer to build the view for, when the last token expires (ms). */
  readonly #channels = new Map<string, Published>();
  /** Channels issued since the last flush: published at once. */
  readonly #fresh = new Set<string>();
  #timer: NodeJS.Timeout;
  #busy = false;
  metrics = { flushes: 0, publishes: 0, bytes: 0, errors: 0, lastFlushMs: 0 };

  constructor(hub: LiveHub, shared: SharedViews, opts: CentrifugoOptions, log: Logger) {
    this.#hub = hub;
    this.#shared = shared;
    this.#opts = { intervalMs: 1000, tokenTtlS: 3600, ...opts };
    this.#log = log;
    hub.onChange((c: Change) => {
      if (c.all) this.#all = true;
      else for (const id of c.routeIds) this.#dirty.add(id);
    });
    this.#timer = setInterval(() => { void this.#flush(); }, this.#opts.intervalMs);
    this.#timer.unref();
  }

  close(): void {
    clearInterval(this.#timer);
  }

  /** Tokens for the routes this viewer may get from Centrifugo; the rest stay on the Engine's stream. */
  tokens(ctx: ViewContext, uid: string, routeIds: readonly string[]): { connection: string; subscriptions: Record<string, string> } {
    const exp = Math.floor(ctx.now.getTime() / 1000) + this.#opts.tokenTtlS;
    const subscriptions: Record<string, string> = {};
    const key = ctx.dir.access.viewKey(uid, ctx.now);
    for (const id of routeIds) {
      if (ctx.dir.access.routeAccess(uid, id) === 0) continue;
      const channel = routeChannel(id, key);
      subscriptions[channel] = signJwt(this.#opts.tokenSecret, { sub: uid, channel, exp });
      const p = this.#channels.get(channel);
      if (!p) {
        this.#channels.set(channel, { routeId: id, uid, until: exp * 1000 });
        this.#fresh.add(channel);
      } else {
        p.uid = uid;
        p.until = Math.max(p.until, exp * 1000);
      }
    }
    return { connection: signJwt(this.#opts.tokenSecret, { sub: uid, exp }), subscriptions };
  }

  async #flush(): Promise<void> {
    if (this.#busy) return;
    const ctx = this.#hub.context();
    if (!ctx) return;
    const now = ctx.now.getTime();
    const todo: [string, Published][] = [];
    for (const [ch, p] of this.#channels) {
      if (p.until < now) {
        this.#channels.delete(ch);
        this.#last.delete(ch);
        continue;
      }
      if (this.#all || this.#dirty.has(p.routeId) || this.#fresh.has(ch)) todo.push([ch, p]);
    }
    this.#all = false;
    this.#dirty.clear();
    this.#fresh.clear();
    if (todo.length === 0) return;
    this.#busy = true;
    const t0 = performance.now();
    try {
      const commands: object[] = [];
      for (const [ch, p] of todo) {
        const viewer = { uid: p.uid };
        const s = this.#shared.get('route', p.routeId, ctx, viewer, () => routeView(ctx, viewer, p.routeId));
        if (!s) continue;
        const h = s.digest().whole;
        if (this.#last.get(ch) === h) continue;
        this.#last.set(ch, h);
        commands.push({ publish: { channel: ch, data: s.view, delta: true } });
      }
      if (commands.length === 0) return;
      const body = JSON.stringify({ commands });
      const res = await fetch(`${this.#opts.apiUrl}/api/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-Key': this.#opts.apiKey },
        body,
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) throw new Error(`Centrifugo answered ${res.status}`);
      await res.arrayBuffer();
      this.metrics.flushes++;
      this.metrics.publishes += commands.length;
      this.metrics.bytes += body.length;
    } catch (err) {
      this.metrics.errors++;
      // Published again on the next change.
      for (const [ch] of todo) { this.#last.delete(ch); this.#fresh.add(ch); }
      this.#log.warn('Centrifugo publish failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.metrics.lastFlushMs = Math.round(performance.now() - t0);
      this.#busy = false;
    }
  }
}
