/**
 * Simulated rider apps for the load test, with the requests of the rider
 * app as of rider-app 1.0.1+20 (lib/src/data/supabase_api.dart, live_api.dart,
 * state/app_state.dart, catalog_updates.dart, data_loader.dart,
 * live_streams.dart, topic_feed.dart):
 *
 * - at start: the device row (upsert), then a full catalog load: the
 *   operators' sources, `/v1/live/catalog-versions`, two waves of PostgREST
 *   reads, the service days and the trip list;
 * - one topic stream (`/v1/live/stream?topics=me,route:…,operator:…`, at most
 *   20 route topics) with the app's reconnect rules. `route` and `trip`
 *   events are applied locally (no request); an `operator` event whose
 *   versions moved runs a delta (`rpc/catalog_changes` per part, then the
 *   changed rows by id); a `me` event whose hashes moved re-reads the trips,
 *   the follows, or everything (`access`). Catalog work runs one at a time,
 *   with later changes merged, as the app's refresh queue does;
 * - every `refreshS` seconds the app's poll: an engine request only for
 *   routes that are not streamed (with the stream live, those beyond the 20
 *   route topics, usually none; without it, every route), and the Supabase
 *   reads the app makes while the stream is down or the engine fails
 *   (the live trips of its operators, the trip states of failed routes), at
 *   most every 60 s. A full catalog load when the catalog is older than 6 h
 *   (20 min without the stream).
 *
 * Riders without a stream (`--stream-share` below 1) behave as the app does
 * while its stream is down. Not simulated: sign-in (tokens are signed
 * locally, see tokens.ts), push, the version policy read, map geometry, the
 * public area files (see run.ts, installs), tours, follow changes by the
 * rider, and screens: the stream's topics are the catalog's routes.
 */
import { createHash } from 'node:crypto';
import { Centrifuge } from 'centrifuge';
import WebSocket from 'ws';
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
  /** SPIKE server#299: route topics on Centrifugo (ws base URL); absent: all on the Engine's stream. */
  centrifugoUrl?: string;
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

/** The service days the app asks for (service_days.dart): the 1st of this month in Japan and 399 days on. */
export function serviceDaysRange(now: Date): { from: string; to: string } {
  const from = `${tokyoDate(now).slice(0, 7)}-01`;
  const to = new Date(Date.parse(`${from}T00:00:00Z`) + 399 * 86_400_000).toISOString().slice(0, 10);
  return { from, to };
}

/** The topics of one stream, as the app builds them (topics.dart): `me`, up to 20 routes, the operators. */
export function streamTopics(routes: readonly string[], operators: readonly string[], gone: ReadonlySet<string> = new Set()): string[] {
  const routeTopics = routes.map((r) => `route:${r.toLowerCase()}`).filter((t) => !gone.has(t)).slice(0, MAX_VIEW_TOPICS);
  const operatorTopics = [...operators].map((o) => `operator:${o.toLowerCase()}`).filter((t) => !gone.has(t)).sort();
  return ['me', ...routeTopics, ...operatorTopics].slice(0, 100);
}

/** One server-sent event: its name and parsed JSON data (null when not JSON). */
export interface SseEvent { name: string; data: Record<string, unknown> | null }

/** Splits a stream's text into complete events with data; returns them, the last `retry:` in ms, and the rest. */
export function parseSse(text: string): { events: SseEvent[]; retryMs: number | null; rest: string } {
  const events: SseEvent[] = [];
  let retryMs: number | null = null;
  let rest = text;
  let end = rest.indexOf('\n\n');
  while (end >= 0) {
    const block = rest.slice(0, end);
    rest = rest.slice(end + 2);
    end = rest.indexOf('\n\n');
    let name = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') name = value;
      else if (field === 'data') data.push(value);
      else if (field === 'retry' && /^\d+$/.test(value)) retryMs = Number(value);
    }
    if (data.length === 0) continue;
    let json: Record<string, unknown> | null = null;
    try {
      const v = JSON.parse(data.join('\n')) as unknown;
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) json = v as Record<string, unknown>;
    } catch {
      json = null;
    }
    events.push({ name, data: json });
  }
  return { events, retryMs, rest };
}

const MAX_VIEW_TOPICS = 20;
const FULL_LOAD_STREAM_MS = 6 * 3600_000;
const FULL_LOAD_NO_STREAM_MS = 20 * 60_000;
const SERVICE_DAYS_EVERY_MS = 6 * 3600_000;
const SUPABASE_LIVE_EVERY_MS = 60_000;
const REST_TIMEOUT_MS = 15_000;
const ENGINE_TIMEOUT_MS = 8_000;
const STREAM_IDLE_MS = 45_000;
const MAX_DELTA_IDS = 500;
const DELTA_RETRY_MS = [60_000, 120_000] as const;
const MIN_BACKOFF_S = 5;
const MAX_BACKOFF_S = 180;
const PARTS = ['timetable', 'places', 'posts'] as const;

const PATTERN_STOP_COLUMNS = 'stop_sequence,stop_id,arrival_offset,departure_offset,stop(name)';
const TRIP_COLUMNS = 'id,start_time,service_calendar_id,headsign';
const PATTERN_COLUMNS = `id,name,shape_id,direction,pattern_stop(${PATTERN_STOP_COLUMNS}),trip(${TRIP_COLUMNS})`;
const ROUTE_COLUMNS = `id,operator_id,name,short_name,color,text_color,visibility,sort_order,trip_pattern(${PATTERN_COLUMNS})`;
const SUBSCRIPTION_COLUMNS = 'id,operator_id,scope,stop_id,trip_id,trip_instance_id,stop_sequence,schedule,weekdays,on_date,trigger,' +
  'trigger_value,notify_passed,muted_until,subscription_route(route_id,route_ref),feed_key,stop_ref,trip_ref,audience_id,stop(name)';
const OPERATOR_COLUMNS = 'id,name,timezone,languages,branding,default_visibility,source,operator_link(id,label,url,sort_order)';
const CALENDAR_COLUMNS = 'id,operator_id,name,weekdays,start_date,end_date,skip_national_holidays,calendar_exception(id,start_date,end_date,type,reason)';
const POST_COLUMNS = 'id,operator_id,route_id,category,title,body,published_at,expires_at';
const INSTANCE_COLUMNS = 'id,trip_id,pattern_id,route_id,service_date,kind,status,off_route_since,title';

/** The read by id of a table named in a catalog change list (catalog_updates.dart, supabase_api.dart). */
const ROWS_BY_ID: Readonly<Record<string, { label: string; path: (ids: string) => string; method?: 'POST' }>> = {
  post: { label: 'post by id', path: (ids) => `post?select=${POST_COLUMNS}&id=in.(${ids})` },
  route: { label: 'rpc/my_routes by id', method: 'POST', path: (ids) => `rpc/my_routes?select=${ROUTE_COLUMNS}&id=in.(${ids})` },
  stop: { label: 'stop by id', path: (ids) => `stop?select=id,name&id=in.(${ids})` },
  trip_pattern: { label: 'trip_pattern by id', path: (ids) => `trip_pattern?select=route_id,${PATTERN_COLUMNS}&id=in.(${ids})` },
  pattern_stop: { label: 'pattern_stop by pattern', path: (ids) => `pattern_stop?select=pattern_id,${PATTERN_STOP_COLUMNS}&pattern_id=in.(${ids})` },
  trip: { label: 'trip by id', path: (ids) => `trip?select=pattern_id,${TRIP_COLUMNS}&id=in.(${ids})` },
};
/** Changes in these tables move the follows' routes and stops: the follows are read again. */
const FOLLOW_TABLES = new Set(['route', 'trip_pattern', 'pattern_stop', 'trip']);

/** The answer of one request: `ok` false when there was none or it was an error. */
interface Answer { ok: boolean; status: number | null; body: unknown }

type Json = Record<string, unknown>;
const list = (v: unknown): Json[] => (Array.isArray(v) ? v as Json[] : []);
const isString = (x: unknown): x is string => typeof x === 'string';
const jitter = (s: number): number => s * (0.8 + Math.random() * 0.4);

export class Rider {
  readonly id: string;
  readonly #c: RiderContext;
  #token = { token: '', exp: 0 };
  readonly #etags = new Map<string, string>();
  routes: string[] = [];
  #operators: string[] = [];
  #routeOperators: string[] = [];
  #members: string[] = [];
  #serviceDaysAt = 0;
  #catalogAt = 0;
  #supabaseLiveAt = 0;
  /** True while the stream is connected and has delivered data. */
  #streamLive = false;
  readonly #gone = new Set<string>();
  /** SPIKE server#299: route topics delivered by Centrifugo, left out of the Engine's stream. */
  readonly #onCentrifugo = new Set<string>();
  #centrifugoTried = false;
  #skip(): Set<string> {
    return new Set([...this.#gone, ...this.#onCentrifugo]);
  }

  // Catalog work, one at a time (the app's refresh queue): what the stream asked for.
  #worker: Promise<void> | null = null;
  #wantFull = false;
  #wantTrips = false;
  #wantFollows = false;
  readonly #held = new Map<string, Record<string, number>>();
  readonly #told = new Map<string, Record<string, number>>();
  #me: Record<string, string> | null = null;
  #deltaFailures = 0;
  #deltaRetryAt = 0;

  constructor(n: number, c: RiderContext) {
    this.id = riderId(n);
    this.#c = c;
  }

  token(force = false): string {
    const nowS = Math.floor(Date.now() / 1000);
    if (force || this.#token.exp - 60 <= nowS) this.#token = this.#c.tokens.token(this.id, nowS);
    return this.#token.token;
  }

  async #rest(label: string, path: string, method: 'GET' | 'POST' = 'GET', body?: unknown, prefer?: string): Promise<Answer> {
    const c = this.#c;
    // The body is read inside the slot: its socket is busy until then.
    const answer = await c.slots.run(async (): Promise<Answer> => {
      const res = await c.metrics.time(`rest ${label}`, () => fetch(`${c.supabaseUrl}/rest/v1/${path}`, {
        method,
        headers: {
          apikey: c.publishableKey, Authorization: `Bearer ${this.token()}`, Accept: 'application/json',
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
          ...(prefer ? { Prefer: prefer } : {}),
        },
        ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
        redirect: 'error',
        signal: AbortSignal.any([c.signal, AbortSignal.timeout(REST_TIMEOUT_MS)]),
      }), c.signal);
      if (res === null) return { ok: false, status: null, body: null };
      if (!res.ok) {
        await discard(res);
        return { ok: false, status: res.status, body: null };
      }
      try {
        return { ok: true, status: res.status, body: await res.json() };
      } catch {
        return { ok: false, status: res.status, body: null };
      }
    }, c.signal);
    return answer ?? { ok: false, status: null, body: null };
  }

  /** An engine read with If-None-Match; the status, or null without an answer. */
  async #engine(label: string, path: string): Promise<number | null> {
    const c = this.#c;
    const url = `${c.engineUrl}${path}`;
    const etag = this.#etags.get(url);
    const status = await c.slots.run(async () => {
      const res = await c.metrics.time(`engine ${label}`, () => fetch(url, {
        headers: { Authorization: `Bearer ${this.token()}`, Accept: 'application/json', ...(etag ? { 'If-None-Match': etag } : {}) },
        redirect: 'error',
        signal: AbortSignal.any([c.signal, AbortSignal.timeout(ENGINE_TIMEOUT_MS)]),
      }), c.signal);
      if (res === null) return null;
      const next = res.headers.get('etag');
      await res.arrayBuffer().catch(() => undefined);
      if (res.status === 200 && next) this.#etags.set(url, next);
      else if (res.status !== 304) this.#etags.delete(url);
      return res.status;
    }, c.signal);
    return status ?? null;
  }

  /** The device row at start (the app skips it for 12 h after a write). */
  async touchDevice(n: number): Promise<void> {
    await this.#rest('device upsert', 'device?on_conflict=id&select=push_token', 'POST',
      { id: this.id, platform: n % 3 === 0 ? 'ios' : 'android', language: 'ja', last_seen_at: new Date().toISOString() },
      'resolution=merge-duplicates,return=representation');
  }

  /** A full catalog load (supabase_api.dart fetchCatalog). */
  async #fullLoad(): Promise<void> {
    const sources = await this.#rest('operator sources', 'operator?select=id,source');
    const office = new Set(list(sources.body).filter((o) => o.source !== 'import').map((o) => o.id).filter(isString)
      .map((o) => o.toLowerCase()));
    for (const o of [...this.#operators, ...this.#told.keys()]) office.add(o.toLowerCase());
    if (office.size > 0) {
      await this.#engine('GET /v1/live/catalog-versions', `/v1/live/catalog-versions?operators=${[...office].sort().slice(0, 100).join(',')}`);
    }
    const own = `&device_id=eq.${this.id}`;
    const [routes, , members] = await Promise.all([
      this.#rest('rpc/my_routes', `rpc/my_routes?select=${ROUTE_COLUMNS}`, 'POST'),
      this.#rest('audience_route', 'audience_route?select=route_id,can_see_map'),
      this.#rest('membership', `membership?select=id,operator_id,audience_id,revoked_at,audience(name)${own}`),
      this.#follows(),
      this.#rest('public_route_member', `public_route_member?select=route_id,route_ref${own}`),
    ]);
    if (routes.ok) {
      this.routes = list(routes.body).map((r) => r.id).filter(isString);
      this.#routeOperators = [...new Set(list(routes.body).map((r) => r.operator_id).filter(isString))].sort();
    }
    if (members.ok) this.#members = [...new Set(list(members.body).filter((m) => m.revoked_at == null).map((m) => m.operator_id).filter(isString))];
    this.#operators = [...new Set([...this.#members, ...this.#routeOperators])].sort();
    const ops = this.#operators.join(',');
    const filters = [
      ...(this.#members.length ? [`operator_id.in.(${this.#members.join(',')})`] : []),
      ...(this.routes.length ? [`route_id.in.(${this.routes.join(',')})`] : []),
    ];
    await Promise.all([
      this.#operators.length ? this.#rest('operator', `operator?select=${OPERATOR_COLUMNS}&id=in.(${ops})`) : null,
      this.#operators.length ? this.#rest('service_calendar', `service_calendar?select=${CALENDAR_COLUMNS}&operator_id=in.(${ops})`) : null,
      filters.length ? this.#rest('post', `post?select=${POST_COLUMNS}&or=(${filters.join(',')})&order=published_at.desc&limit=100`) : null,
    ]);
    if (Date.now() - this.#serviceDaysAt > SERVICE_DAYS_EVERY_MS) await this.#serviceDays();
    await this.#tripList();
    // The catalog now holds what the stream told.
    for (const [op, v] of this.#told) this.#held.set(op, { ...v });
    this.#catalogAt = Date.now();
    this.#deltaFailures = 0;
    this.#deltaRetryAt = 0;
  }

  #follows(): Promise<unknown> {
    const own = `&device_id=eq.${this.id}`;
    return Promise.all([
      this.#rest('subscription', `subscription?select=${SUBSCRIPTION_COLUMNS}${own}`),
      this.#rest('follow_notice', `follow_notice?select=*${own}&read_at=is.null&order=created_at`),
    ]);
  }

  async #serviceDays(): Promise<void> {
    const { from, to } = serviceDaysRange(new Date());
    await Promise.all([
      this.#rest('national_holiday', `national_holiday?select=date,name&date=gte.${from}&date=lte.${to}`),
      ...this.#routeOperators.map((op) => this.#rest('rpc/service_days', 'rpc/service_days?select=calendar_id,service_date', 'POST',
        { p_from: from, p_to: to, p_operator_id: op })),
    ]);
    this.#serviceDaysAt = Date.now();
  }

  #liveTripsPath(now: Date): string {
    return 'trip_instance?select=id,operator_id,route_id,pattern_id,trip_id,service_date,kind,status,off_route_since,progress_at,title,visible_until,updated_at,' +
      'trip_instance_stop(stop_sequence,stop_id,planned_arrival,planned_departure,stop(name)),trip_instance_audience(audience_id),' +
      'stop_event(stop_sequence,state,eta,arrived_at,departed_at,passed_at,updated_at)' +
      `&kind=eq.live&pattern_id=is.null&operator_id=in.(${this.#operators.join(',')})` +
      `&or=(visible_until.gt.${now.toISOString()},and(visible_until.is.null,service_date.in.(${tokyoDate(now)})))`;
  }

  /** The trip list (supabase_api.dart): today's and yesterday's instances, and the live trips. */
  async #tripList(): Promise<void> {
    const now = new Date();
    await Promise.all([
      this.routes.length === 0 ? null : this.#rest('trip_instance',
        `trip_instance?select=${INSTANCE_COLUMNS}&route_id=in.(${this.routes.join(',')})&service_date=in.(${tokyoDate(now)},${tokyoDate(now, 1)})`),
      this.#operators.length === 0 ? null : this.#rest('trip_instance live', this.#liveTripsPath(now)),
    ]);
    this.#supabaseLiveAt = Date.now();
  }

  /**
   * One delta for one operator's moved parts (catalog_updates.dart): true
   * when done, false when it must be retried. Sets #wantFull when the change
   * list cannot be used.
   */
  async #delta(op: string, held: Record<string, number>, told: Record<string, number>): Promise<boolean> {
    const changed = new Map<string, Set<string>>();
    let total = 0;
    let follows = false;
    let calendars = false;
    let serviceDays = false;
    for (const part of PARTS) {
      if (told[part] === undefined || told[part] === held[part]) continue;
      const r = await this.#rest('rpc/catalog_changes', 'rpc/catalog_changes', 'POST', { p_operator: op, p_part: part, p_since: held[part] ?? 0 });
      if (!r.ok) return false;
      const body = r.body as { reset?: unknown; changed?: unknown; deleted?: unknown; holidays?: unknown } | null;
      if (body === null || typeof body !== 'object' || body.reset === true) {
        this.#wantFull = true;
        return true;
      }
      if (body.holidays === true) serviceDays = true;
      for (const [kind, map] of [['changed', body.changed], ['deleted', body.deleted]] as const) {
        if (map === null || typeof map !== 'object') continue;
        for (const [table, ids] of Object.entries(map as Record<string, unknown>)) {
          if (!Array.isArray(ids) || ids.length === 0) continue;
          total += ids.length;
          if (FOLLOW_TABLES.has(table)) follows = true;
          if (table === 'service_calendar' || table === 'calendar_exception') calendars = true;
          if (kind === 'deleted') continue;
          const set = changed.get(table) ?? new Set<string>();
          for (const id of ids) if (isString(id)) set.add(id);
          changed.set(table, set);
        }
      }
    }
    if (total > MAX_DELTA_IDS) {
      this.#wantFull = true;
      return true;
    }
    const operatorRow = (changed.get('operator')?.size ?? 0) + (changed.get('operator_link')?.size ?? 0) > 0;
    await Promise.all([
      operatorRow ? this.#rest('operator', `operator?select=${OPERATOR_COLUMNS}&id=in.(${op})`) : null,
      calendars ? this.#rest('service_calendar', `service_calendar?select=${CALENDAR_COLUMNS}&operator_id=in.(${op})`) : null,
    ]);
    for (const [table, ids] of changed) {
      const read = ROWS_BY_ID[table];
      if (read === undefined) continue;
      const all = [...ids];
      for (let i = 0; i < all.length; i += 100) {
        await this.#rest(read.label, read.path(all.slice(i, i + 100).join(',')), read.method ?? 'GET');
      }
    }
    if (follows) this.#wantFollows = true;
    if (calendars || serviceDays) await this.#serviceDays();
    return true;
  }

  /** Runs the catalog work the stream or the poll asked for, one at a time; later asks are merged. */
  #kick(): void {
    this.#worker ??= this.#work().finally(() => {
      this.#worker = null;
    });
  }

  async #work(): Promise<void> {
    const c = this.#c;
    while (!c.signal.aborted) {
      if (this.#wantFull) {
        this.#wantFull = false;
        this.#wantTrips = false;
        this.#wantFollows = false;
        await this.#fullLoad();
        continue;
      }
      const due = [...this.#told].filter(([op, v]) => PARTS.some((p) => v[p] !== undefined && v[p] !== this.#held.get(op)?.[p]));
      if (due.length > 0 && Date.now() >= this.#deltaRetryAt) {
        await this.#deltas(due);
        continue;
      }
      if (this.#wantTrips || this.#wantFollows) {
        const trips = this.#wantTrips;
        const follows = this.#wantFollows;
        this.#wantTrips = false;
        this.#wantFollows = false;
        await Promise.all([trips ? this.#tripList() : null, follows ? this.#follows() : null]);
        continue;
      }
      return;
    }
  }

  /** The deltas due; a failure is retried after 1 min, then 2 min (by the poll), and after 3 in a row a full load. */
  async #deltas(due: readonly (readonly [string, Record<string, number>])[]): Promise<void> {
    let failed = false;
    for (const [op, told] of due) {
      const target = { ...told };
      if (await this.#delta(op, this.#held.get(op) ?? {}, target)) this.#held.set(op, target);
      else failed = true;
      if (this.#wantFull) return;
    }
    if (!failed) {
      this.#deltaFailures = 0;
      this.#deltaRetryAt = 0;
      return;
    }
    this.#deltaFailures++;
    if (this.#deltaFailures >= 3) this.#wantFull = true;
    else this.#deltaRetryAt = Date.now() + (DELTA_RETRY_MS[this.#deltaFailures - 1] ?? 120_000);
  }

  /** What the app does on one stream event (`end` is handled by the stream). */
  onEvent(e: SseEvent): void {
    if (e.data === null) return;
    const topic = typeof e.data.topic === 'string' ? e.data.topic.toLowerCase() : '';
    if (e.name === 'gone') {
      // The topic leaves the list (the stream reconnects without it).
      this.#gone.add(topic);
      if (e.data.reason === 'trip_ended') this.#wantTrips = true;
      else this.#wantFull = true;
      this.#kick();
      return;
    }
    if (e.data.v !== 1) return;
    if (e.name === 'operator') {
      const versions = e.data.versions;
      if (!topic.startsWith('operator:') || versions === null || typeof versions !== 'object') return;
      const op = topic.slice('operator:'.length);
      const next: Record<string, number> = {};
      for (const p of PARTS) {
        const v = (versions as Record<string, unknown>)[p];
        if (typeof v === 'number') next[p] = v;
      }
      this.#told.set(op, next);
      // The first versions after a full load are what that load read.
      if (!this.#held.has(op)) this.#held.set(op, { ...next });
      this.#kick();
    } else if (e.name === 'me') {
      const next: Record<string, string> = {};
      for (const k of ['access', 'trips', 'follows']) {
        const h = e.data[k];
        if (typeof h === 'string') next[k] = h;
      }
      const held = this.#me;
      this.#me = next;
      if (held === null) return;
      if (next.access !== held.access) this.#wantFull = true;
      if (next.trips !== held.trips) this.#wantTrips = true;
      if (next.follows !== held.follows) this.#wantFollows = true;
      this.#kick();
    }
    // `route` and `trip` events are applied locally.
  }

  /** One poll (app_state.dart poll, data_loader.dart loadLive), as the app does it every 30 s on screen. */
  async poll(): Promise<void> {
    if (this.#worker !== null) return;
    const maxAge = this.#streamLive ? FULL_LOAD_STREAM_MS : FULL_LOAD_NO_STREAM_MS;
    if (Date.now() - this.#catalogAt > maxAge) {
      this.#wantFull = true;
      this.#kick();
      return;
    }
    // A delta waiting for its retry.
    if (this.#deltaRetryAt > 0 && Date.now() >= this.#deltaRetryAt) {
      this.#kick();
      return;
    }
    // Streamed routes get no request; without the stream, every route does.
    const polled = this.#streamLive ? this.routes.slice(MAX_VIEW_TOPICS) : this.routes;
    const statuses = await Promise.all(polled.map((r) => this.#engine('GET /v1/live/routes/:id', `/v1/live/routes/${r}`)));
    const failed = polled.filter((_, i) => {
      const s = statuses[i];
      return s === null || s === undefined || s >= 500;
    }).sort();
    if (Date.now() - this.#supabaseLiveAt < SUPABASE_LIVE_EVERY_MS) return;
    const now = new Date();
    // Live trips without a route pattern: only Supabase lists them, read while the stream is down.
    const liveTrips = !this.#streamLive && this.#members.length > 0 && this.#operators.length > 0;
    if (!liveTrips && failed.length === 0) return;
    await Promise.all([
      liveTrips ? this.#rest('trip_instance live', this.#liveTripsPath(now)) : null,
      failed.length === 0 ? null : this.#rest('trip_instance states',
        `trip_instance?select=${INSTANCE_COLUMNS},stop_event(stop_sequence,state,eta,arrived_at,departed_at,passed_at)` +
        `&route_id=in.(${failed.join(',')})&service_date=in.(${tokyoDate(now)},${tokyoDate(now, 1)})&status=neq.planned`),
    ]);
    this.#supabaseLiveAt = Date.now();
  }

  /** The app in the foreground until the run ends: the start, then a poll every refreshS seconds. */
  async home(n: number, delayS: number): Promise<void> {
    const c = this.#c;
    const aborted = (): boolean => c.signal.aborted;
    await sleep(delayS * 1000, c.signal);
    if (aborted()) return;
    await this.touchDevice(n);
    this.#wantFull = true;
    this.#kick();
    await this.#worker;
    while (!aborted()) {
      // The app's timer: a poll every refreshS seconds (with a little jitter).
      await sleep(c.refreshS * 1000 * (0.95 + Math.random() * 0.1), c.signal);
      if (!aborted()) await this.poll();
    }
  }

  /**
   * The topic stream until the run ends, with the app's reconnects
   * (topic_feed.dart). Back-off: 5 s doubling to 3 min, reset by data.
   * After an `end` event: `token_expired` 1 s with a new token, `shutdown`
   * the server's `retry:`, `not_found` no reconnect, others the back-off but
   * at least 15 s. After an error answer: `429` the longer of `Retry-After`
   * and the back-off, `404` no reconnect, others `Retry-After` or the
   * back-off (`401` with a new token). A stream that closes without `end`:
   * the server's `retry:` if it had data, else the back-off but at least
   * that. 45 s without a byte (the engine pings every 20 s) is a dead link.
   * Every wait but the `429` one has ±20 % jitter. The stream reconnects
   * at once when a catalog load or `gone` changes its topics.
   *
   * `engine stream connect` times the answer to the request (8 s at most);
   * `engine stream dropped` counts streams that broke while open.
   */
  async stream(delayS: number, stats: StreamStats): Promise<void> {
    const c = this.#c;
    await sleep(delayS * 1000, c.signal);
    const aborted = (): boolean => c.signal.aborted;
    let backoffS = MIN_BACKOFF_S;
    let retryS = 5;
    let force = false;
    const nextBackoff = (min = MIN_BACKOFF_S): number => {
      const d = Math.max(backoffS, min);
      backoffS = Math.min(MAX_BACKOFF_S, d * 2);
      return d;
    };
    const wait = (s: number): Promise<unknown> => sleep(s * 1000, c.signal);
    while (!aborted()) {
      // The stream opens once the first catalog load has found the topics
      // (and, in the Centrifugo spike, the route channels are known).
      if (this.#catalogAt === 0 || (c.centrifugoUrl !== undefined && !this.#centrifugoTried)) {
        await wait(1);
        continue;
      }
      const key = streamTopics(this.routes, this.#operators, this.#skip()).join(',');
      const t0 = performance.now();
      const conn = new AbortController();
      let timer = setTimeout(() => {
        conn.abort();
      }, ENGINE_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(`${c.engineUrl}/v1/live/stream?topics=${encodeURIComponent(key)}`, {
          headers: { Authorization: `Bearer ${this.token(force)}`, Accept: 'text/event-stream' },
          redirect: 'error',
          signal: AbortSignal.any([c.signal, conn.signal]),
        });
      } catch {
        clearTimeout(timer);
        if (aborted()) break;
        c.metrics.record('engine stream connect', 'error', performance.now() - t0);
        await wait(jitter(nextBackoff()));
        continue;
      }
      clearTimeout(timer);
      force = false;
      c.metrics.record('engine stream connect', res.status, performance.now() - t0);
      if (res.status !== 200 || res.body === null) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const after = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null;
        await discard(res);
        if (res.status === 404) break;
        if (res.status === 401) force = true;
        if (res.status === 429) await wait(Math.max(after ?? 0, nextBackoff()));
        else await wait(jitter(after ?? nextBackoff()));
        continue;
      }
      stats.open++;
      let gotData = false;
      let endReason: string | null = null;
      let broke = false;
      let replaced = false;
      const arm = (): void => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          conn.abort();
        }, STREAM_IDLE_MS);
      };
      arm();
      try {
        const decoder = new TextDecoder();
        let pending = '';
        for await (const chunk of res.body) {
          arm();
          const bytes = chunk as Uint8Array;
          stats.bytes += bytes.byteLength;
          pending += decoder.decode(bytes, { stream: true });
          const parsed = parseSse(pending);
          pending = parsed.rest;
          if (parsed.retryMs !== null) retryS = parsed.retryMs / 1000;
          for (const e of parsed.events) {
            stats.events++;
            if (e.name === 'end') {
              endReason = typeof e.data?.reason === 'string' ? e.data.reason : 'unknown';
              continue;
            }
            if (e.name !== 'gone') {
              gotData = true;
              this.#streamLive = true;
              backoffS = MIN_BACKOFF_S;
            }
            this.onEvent(e);
          }
          if (endReason !== null) break;
          // A catalog load or `gone` changed the topics: a new stream with the new list.
          if (streamTopics(this.routes, this.#operators, this.#skip()).join(',') !== key) {
            replaced = true;
            break;
          }
        }
      } catch {
        broke = !aborted();
      } finally {
        clearTimeout(timer);
        conn.abort();
        stats.open--;
        this.#streamLive = false;
      }
      if (aborted()) break;
      if (replaced) continue;
      stats.ended++;
      if (broke) {
        c.metrics.record('engine stream dropped', 'error', performance.now() - t0);
        await wait(jitter(nextBackoff()));
      } else if (endReason === 'token_expired') {
        force = true;
        await wait(jitter(1));
      } else if (endReason === 'not_found') {
        this.#wantFull = true;
        this.#kick();
        break;
      } else if (endReason === 'shutdown') {
        await wait(jitter(retryS));
      } else if (endReason !== null) {
        await wait(jitter(nextBackoff(15)));
      } else {
        await wait(jitter(gotData ? retryS : nextBackoff(retryS)));
      }
    }
  }

  /**
   * SPIKE server#299: the rider's route topics from Centrifugo (WebSocket,
   * fossil deltas) for the whole run; the client reconnects by itself.
   */
  async centrifugo(delayS: number, stats: StreamStats): Promise<void> {
    const c = this.#c;
    const base = c.centrifugoUrl;
    if (base === undefined) return;
    await sleep(delayS * 1000, c.signal);
    while (this.#catalogAt === 0 && !c.signal.aborted) await sleep(1000, c.signal);
    if (c.signal.aborted) return;
    const routes = this.routes.slice(0, MAX_VIEW_TOPICS);
    const fetchTokens = async (): Promise<{ connection: string; subscriptions: Record<string, string> } | null> => {
      const t0 = performance.now();
      try {
        const res = await fetch(`${c.engineUrl}/v1/live/centrifugo/token?routes=${routes.join(',')}`, {
          headers: { Authorization: `Bearer ${this.token()}` }, signal: AbortSignal.any([c.signal, AbortSignal.timeout(ENGINE_TIMEOUT_MS)]),
        });
        c.metrics.record('engine centrifugo token', res.status, performance.now() - t0);
        if (!res.ok) { await discard(res); return null; }
        return await res.json() as { connection: string; subscriptions: Record<string, string> };
      } catch {
        c.metrics.record('engine centrifugo token', 'error', performance.now() - t0);
        return null;
      }
    };
    const tokens = await fetchTokens();
    this.#centrifugoTried = true;
    if (!tokens) return;
    // Channel `route:<id>_<view key hash>` carries topic `route:<id>`.
    for (const ch of Object.keys(tokens.subscriptions)) this.#onCentrifugo.add(ch.slice(0, ch.lastIndexOf('_')).toLowerCase());
    class CountingSocket extends WebSocket {
      constructor(url: string, protocols?: string | string[]) {
        super(url, protocols);
        this.on('message', (d: Buffer) => { stats.cfBytes += d.length; });
      }
    }
    const t0 = performance.now();
    const client = new Centrifuge(`${base}/connection/websocket`, {
      token: tokens.connection,
      websocket: CountingSocket,
      getToken: async () => (await fetchTokens())?.connection ?? '',
    });
    let connected = false;
    client.on('connected', () => {
      stats.cfOpen++;
      if (!connected) c.metrics.record('centrifugo connect', 200, performance.now() - t0);
      connected = true;
    });
    client.on('disconnected', () => { if (connected) stats.cfOpen--; connected = false; });
    for (const [ch, token] of Object.entries(tokens.subscriptions)) {
      const sub = client.newSubscription(ch, {
        token,
        delta: 'fossil',
        // The last view at once (Centrifugo's cache recovery), then deltas.
        since: {},
        getToken: async () => (await fetchTokens())?.subscriptions[ch] ?? '',
      });
      sub.on('publication', (ctx) => {
        stats.cfEvents++;
        const data = ctx.data as Record<string, unknown>;
        this.onEvent({ name: 'route', data: { ...data, topic: ch.slice(0, ch.lastIndexOf('_')) } });
      });
      sub.subscribe();
    }
    client.connect();
    await new Promise<void>((r) => { c.signal.addEventListener('abort', () => { r(); }, { once: true }); });
    client.disconnect();
  }
}

export interface StreamStats {
  /** SPIKE server#299: Centrifugo connections open, publications, bytes received. */
  cfOpen: number;
  cfEvents: number;
  cfBytes: number;
  open: number;
  events: number;
  bytes: number;
  /** Streams that ended while the run went on (engine closed or dropped them). */
  ended: number;
}
