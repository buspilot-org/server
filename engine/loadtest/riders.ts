/**
 * Simulated rider apps for the load test, with the requests of the rider
 * app's home screen (rider-app lib/src/data/supabase_api.dart, DataLoader,
 * LiveStreams.withEngine):
 *
 * - every `refreshS` seconds: the catalogue (8 PostgREST requests at once,
 *   with `rpc/my_routes`), then the posts, then today's and yesterday's trip
 *   instances and the live trips, then one engine request per route with
 *   If-None-Match (mostly 304);
 * - the service days (holidays and `rpc/service_days` per operator) at the
 *   start and every 6 hours;
 * - optionally one live stream (SSE) on one of its routes, reconnecting as
 *   the app does: 5 s after the stream ends, 1 s with a new token after 401,
 *   back-off from 5 to 60 s after failures, at least 15 s after 503.
 *
 * Not simulated: sign-in (tokens are signed locally, see tokens.ts), the
 * device row touch at start, map geometry, follow changes.
 */
import { createHash } from 'node:crypto';
import type { Metrics } from './metrics.ts';
import type { RiderTokens } from './tokens.ts';
import { discard, sleep, type Slots } from './util.ts';

export interface RiderContext {
  supabaseUrl: string;
  engineUrl: string;
  publishableKey: string;
  tokens: RiderTokens;
  metrics: Metrics;
  /** Shared limit on requests in flight (not the streams). */
  slots: Slots;
  signal: AbortSignal;
  refreshS: number;
}

/** The auth user ID of seeded rider `n` (seed.ts: md5('lt:rider:' || n)). */
export function riderId(n: number): string {
  const h = createHash('md5').update(`lt:rider:${n}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** YYYY-MM-DD in Japan, `daysBack` days before `now`. */
export function tokyoDate(now: Date, daysBack = 0): string {
  return new Date(now.getTime() + 9 * 3600_000 - daysBack * 86_400_000).toISOString().slice(0, 10);
}

const SERVICE_DAYS_EVERY_MS = 6 * 3600_000;
const TIMEOUT_MS = 15_000;

const CATALOG: readonly { label: string; path: string; method?: 'POST'; own?: boolean }[] = [
  { label: 'operator', path: 'operator?select=id,name,timezone,languages,branding,default_visibility,source,operator_link(id,label,url,sort_order)' },
  {
    label: 'rpc/my_routes', method: 'POST',
    path: 'rpc/my_routes?select=id,operator_id,name,short_name,color,text_color,visibility,sort_order,' +
      'trip_pattern(id,name,shape_id,direction,pattern_stop(stop_sequence,stop_id,arrival_offset,departure_offset,stop(name)),' +
      'trip(id,start_time,service_calendar_id,headsign))',
  },
  { label: 'audience_route', path: 'audience_route?select=route_id,can_see_map' },
  { label: 'service_calendar', path: 'service_calendar?select=id,operator_id,name,weekdays,start_date,end_date,skip_national_holidays,calendar_exception(start_date,end_date,type,reason)' },
  { label: 'membership', path: 'membership?select=id,operator_id,audience_id,revoked_at,audience(name)', own: true },
  {
    label: 'subscription', own: true,
    path: 'subscription?select=id,operator_id,scope,stop_id,trip_id,trip_instance_id,stop_sequence,schedule,weekdays,on_date,trigger,' +
      'trigger_value,notify_passed,muted_until,subscription_route(route_id,route_ref),feed_key,stop_ref,trip_ref,audience_id,stop(name)',
  },
  { label: 'public_route_member', path: 'public_route_member?select=route_id,route_ref', own: true },
  { label: 'follow_notice', path: 'follow_notice?select=*&read_at=is.null&order=created_at', own: true },
];

export class Rider {
  readonly id: string;
  readonly #n: number;
  readonly #c: RiderContext;
  #token = { token: '', exp: 0 };
  readonly #etags = new Map<string, string>();
  routes: string[] = [];
  #operators: string[] = [];
  #serviceDaysAt = 0;

  constructor(n: number, c: RiderContext) {
    this.id = riderId(n);
    this.#n = n;
    this.#c = c;
  }

  token(force = false): string {
    const nowS = Math.floor(Date.now() / 1000);
    if (force || this.#token.exp - 60 <= nowS) this.#token = this.#c.tokens.token(this.id, nowS);
    return this.#token.token;
  }

  async #rest(label: string, path: string, method: 'GET' | 'POST' = 'GET', body?: unknown): Promise<unknown> {
    const c = this.#c;
    // The body is read inside the slot: its socket is busy until then.
    return c.slots.run(async () => {
      const res = await c.metrics.time(`rest ${label}`, () => fetch(`${c.supabaseUrl}/rest/v1/${path}`, {
        method,
        headers: {
          apikey: c.publishableKey, Authorization: `Bearer ${this.token()}`, Accept: 'application/json',
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        redirect: 'error',
        signal: AbortSignal.any([c.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      }), c.signal);
      if (res === null) return null;
      if (!res.ok) {
        await discard(res);
        return null;
      }
      try {
        return await res.json();
      } catch {
        return null;
      }
    }, c.signal);
  }

  async #engine(label: string, path: string): Promise<void> {
    const c = this.#c;
    const url = `${c.engineUrl}${path}`;
    const etag = this.#etags.get(url);
    await c.slots.run(async () => {
      const res = await c.metrics.time(`engine ${label}`, () => fetch(url, {
        headers: { Authorization: `Bearer ${this.token()}`, Accept: 'application/json', ...(etag ? { 'If-None-Match': etag } : {}) },
        redirect: 'error',
        signal: AbortSignal.any([c.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      }), c.signal);
      if (res === null) return;
      const next = res.headers.get('etag');
      await res.arrayBuffer().catch(() => undefined);
      if (res.status === 200 && next) this.#etags.set(url, next);
      else if (res.status !== 304) this.#etags.delete(url);
    }, c.signal);
  }

  /** One home refresh, as the app does it every 30 s. */
  async refresh(): Promise<void> {
    const own = `&device_id=eq.${this.id}`;
    const results = await Promise.all(CATALOG.map((q) => this.#rest(q.label, q.path + (q.own ? own : ''), q.method ?? 'GET')));
    const list = (i: number): Record<string, unknown>[] => (Array.isArray(results[i]) ? results[i] as Record<string, unknown>[] : []);
    this.routes = list(1).map((r) => r.id).filter((x): x is string => typeof x === 'string');
    const members = [...new Set(list(4).filter((m) => m.revoked_at == null).map((m) => m.operator_id).filter((x): x is string => typeof x === 'string'))];
    this.#operators = [...new Set([...members, ...list(1).map((r) => r.operator_id).filter((x): x is string => typeof x === 'string')])];
    const filters = [
      ...(members.length ? [`operator_id.in.(${members.join(',')})`] : []),
      ...(this.routes.length ? [`route_id.in.(${this.routes.join(',')})`] : []),
    ];
    if (filters.length) {
      await this.#rest('post', `post?select=id,operator_id,route_id,category,title,body,published_at&or=(${filters.join(',')})&order=published_at.desc&limit=100`);
    }
    const now = new Date();
    if (Date.now() - this.#serviceDaysAt > SERVICE_DAYS_EVERY_MS) {
      const from = tokyoDate(now, 1);
      const to = tokyoDate(now, -60);
      await Promise.all([
        this.#rest('national_holiday', `national_holiday?select=date,name&date=gte.${from}&date=lte.${to}`),
        ...this.#operators.map((op) => this.#rest('rpc/service_days', 'rpc/service_days?select=calendar_id,service_date', 'POST', { p_from: from, p_to: to, p_operator_id: op })),
      ]);
      this.#serviceDaysAt = Date.now();
    }
    const today = tokyoDate(now);
    const yesterday = tokyoDate(now, 1);
    await Promise.all([
      this.routes.length === 0 ? null : this.#rest('trip_instance',
        'trip_instance?select=id,trip_id,pattern_id,route_id,service_date,kind,status,off_route_since,progress_at,title,updated_at,' +
        `stop_event(stop_sequence,state,eta,arrived_at,departed_at,passed_at,updated_at)&route_id=in.(${this.routes.join(',')})&service_date=in.(${today},${yesterday})`),
      this.#operators.length === 0 ? null : this.#rest('trip_instance live',
        'trip_instance?select=id,operator_id,route_id,pattern_id,trip_id,service_date,kind,status,off_route_since,progress_at,title,visible_until,updated_at,' +
        'trip_instance_stop(stop_sequence,stop_id,planned_arrival,planned_departure,stop(name)),trip_instance_audience(audience_id),' +
        'stop_event(stop_sequence,state,eta,arrived_at,departed_at,passed_at,updated_at)' +
        `&kind=eq.live&pattern_id=is.null&operator_id=in.(${this.#operators.join(',')})` +
        `&or=(visible_until.gt.${now.toISOString()},and(visible_until.is.null,service_date.in.(${today})))`),
    ]);
    await Promise.all(this.routes.map((r) => this.#engine('GET /v1/live/routes/:id', `/v1/live/routes/${r}`)));
  }

  /** The home screen until the run ends: a refresh every refreshS seconds. */
  async home(delayS: number): Promise<void> {
    const c = this.#c;
    await sleep(delayS * 1000, c.signal);
    while (!c.signal.aborted) {
      const started = Date.now();
      await this.refresh();
      // The app's timer: the next refresh 30 s after this one started (with a little jitter).
      const waitMs = c.refreshS * 1000 * (0.95 + Math.random() * 0.1) - (Date.now() - started);
      await sleep(Math.max(1000, waitMs), c.signal);
    }
  }

  /**
   * One live stream on one of the rider's routes until the run ends, with
   * the app's reconnects. `engine stream connect` times the answer to the
   * request (15 s at most); `engine stream dropped` counts streams that ended
   * with an error while open.
   */
  async stream(delayS: number, stats: StreamStats): Promise<void> {
    const c = this.#c;
    await sleep(delayS * 1000, c.signal);
    const aborted = (): boolean => c.signal.aborted;
    let backoffS = 5;
    let force = false;
    while (!aborted()) {
      const route = this.routes.length === 0 ? undefined : this.routes[this.#n % this.routes.length];
      if (route === undefined) {
        await sleep(5000, c.signal);
        continue;
      }
      let waitS = 5;
      const t0 = performance.now();
      const connect = new AbortController();
      const connectTimer = setTimeout(() => {
        connect.abort();
      }, 15_000);
      let res: Response;
      try {
        res = await fetch(`${c.engineUrl}/v1/live/routes/${route}/stream`, {
          headers: { Authorization: `Bearer ${this.token(force)}`, Accept: 'text/event-stream' },
          redirect: 'error',
          signal: AbortSignal.any([c.signal, connect.signal]),
        });
      } catch {
        clearTimeout(connectTimer);
        if (aborted()) break;
        c.metrics.record('engine stream connect', 'error', performance.now() - t0);
        await sleep(backoffS * 1000, c.signal);
        backoffS = Math.min(60, backoffS * 2);
        continue;
      }
      clearTimeout(connectTimer);
      force = false;
      c.metrics.record('engine stream connect', res.status, performance.now() - t0);
      if (res.status === 200 && res.body !== null) {
        stats.open++;
        backoffS = 5;
        try {
          const decoder = new TextDecoder();
          let pending = '';
          for await (const chunk of res.body) {
            const bytes = chunk as Uint8Array;
            stats.bytes += bytes.byteLength;
            pending += decoder.decode(bytes, { stream: true });
            // An event ends with an empty line; count those with data.
            let end = pending.indexOf('\n\n');
            while (end >= 0) {
              if (/^data:/m.test(pending.slice(0, end))) stats.events++;
              pending = pending.slice(end + 2);
              end = pending.indexOf('\n\n');
            }
          }
          if (!aborted()) stats.ended++;
        } catch {
          if (!aborted()) {
            stats.ended++;
            c.metrics.record('engine stream dropped', 'error', performance.now() - t0);
            waitS = backoffS;
            backoffS = Math.min(60, backoffS * 2);
          }
        } finally {
          stats.open--;
        }
      } else {
        await discard(res);
        if (res.status === 401) {
          force = true;
          waitS = 1;
        } else {
          waitS = res.status === 503 ? Math.max(15, backoffS) : backoffS;
          backoffS = Math.min(60, backoffS * 2);
        }
      }
      await sleep(waitS * 1000, c.signal);
    }
  }
}

export interface StreamStats {
  open: number;
  events: number;
  bytes: number;
  /** Streams that ended while the run went on (engine closed or dropped them). */
  ended: number;
}
