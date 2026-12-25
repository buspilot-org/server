/**
 * The public API (server#452): for an operator's own systems, with a key an
 * owner made in Office. Described in engine/public-api.openapi.json; only
 * what that file says is promised, and test/unit/public-api.test.ts compares
 * real answers with it.
 *
 * - `GET /api/v1/operator`: the operator, and what the key may do
 * - `GET /api/v1/routes`: the routes the key covers (server#453)
 * - `GET /api/v1/trips?route=…&status=…`: today's trips on them
 * - `GET /api/v1/trips/{id}`: one of them
 * - `GET /api/v1/notices`, `GET /api/v1/notices/{id}`: notices to riders (server#454)
 * - `POST /api/v1/notices`: makes one, as a draft or published at once
 * - `PATCH /api/v1/notices/{id}`, `POST /api/v1/notices/{id}/withdraw`: the key's own
 *
 * What a key may read of routes and trips is decided in api/trips.ts, what it
 * may read and write of notices in the database (api/notices.ts).
 *
 * It has an app of its own, so nothing registered for the internal addresses
 * (/v1/live, /v1/public, /v1/staff, CORS) applies to it, and the other way
 * round. On the engine's own host its paths begin with /api. On the public
 * host name (PUBLIC_API_HOST) that part is left out, and everything else
 * there answers 404, also while the API is off.
 *
 * Every endpoint goes through `checked()`, which checks the key first and
 * hands it over. The order of the checks:
 *
 * 1. no key, or one that doesn't work: 401, limited per client address. The
 *    limit never refuses a key that works: one company may use the keys of
 *    several customers from one address.
 * 2. keys not read for too long: 503.
 * 3. too many requests with this key: 429.
 * 4. the plan has no API: 403.
 * 5. the key lacks the permission: 403.
 * 6. too many requests with all keys together: 429, so that a busy customer
 *    never delays positions and arrival alerts.
 * 7. only for reading: the engine's data not loaded or too old: 503. A
 *    notice needs none of it, and is needed most when something is broken.
 *
 * Only then a body is read, up to a fixed size: otherwise anybody without a
 * key could hold memory.
 *
 * Keys are never logged. No CORS headers: a web page must not hold a key.
 */
import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { getPath } from 'hono/utils/url';
import type { ApiKey, ApiKeys, ApiPermission } from '../api/keys.ts';
import type { ApiNotices, NoticeRefusal, NoticeRow } from '../api/notices.ts';
import { apiNotice, END_RULE, InvalidNotice, newNoticeOf, noticeChangeOf, NoticesUnavailable, warningsOf } from '../api/notices.ts';
import type { ApiTrip } from '../api/trips.ts';
import { apiRoutes, apiTripById, apiTrips, covers, showsTrip, TRIP_STATUSES } from '../api/trips.ts';
import type { TripStatus } from '../core/types.ts';
import type { LiveHub } from '../live/hub.ts';
import { isUuid } from '../live/ids.ts';
import { ipKey } from '../live/streams.ts';
import type { ViewContext } from '../live/views.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { RateLimit } from './rate-limit.ts';
import { RateLimiter } from './rate-limit.ts';

export interface PublicApiLimits {
  /** Requests with one key. */
  perKey: RateLimit;
  /** Requests without a key that works, per client address (only behind a trusted proxy). */
  wrongKeyPerIp: RateLimit;
  /** Requests with all keys together. */
  total: RateLimit;
}

export const defaultPublicApiLimits: PublicApiLimits = {
  perKey: { perSecond: 1, burst: 60 },
  wrongKeyPerIp: { perSecond: 20 / 60, burst: 20 },
  total: { perSecond: 50, burst: 200 },
};

export interface PublicApiDeps {
  keys: Pick<ApiKeys, 'find' | 'names' | 'count' | 'fresh' | 'loaded' | 'listening'>;
  hub: Pick<LiveHub, 'context' | 'fresh'>;
  notices: Pick<ApiNotices, 'list' | 'byId' | 'create' | 'change' | 'withdraw'>;
  log: Logger;
  /** Lowercase header with the client IP from a trusted proxy; null: no limit per address. */
  clientIpHeader: string | null;
  limits?: PublicApiLimits;
  /** Wall clock in ms for the limits (tests). */
  nowMs?: () => number;
}

/** The errors of the API: programs compare `code`, so one that is in use never changes. */
const PROBLEMS = {
  invalid_parameter: [400, 'Bad Request', 'A parameter in the address has a value that is not allowed, or is there more than once.'],
  invalid_json: [400, 'Bad Request', 'The body must be JSON in UTF-8.'],
  invalid_notice: [400, 'Bad Request', 'The notice has a field that is missing or not allowed.'],
  idempotency_key_required: [400, 'Bad Request', 'Send a header "Idempotency-Key" with 1 to 255 visible ASCII characters: a new one for each notice, the same one when you repeat a request.'],
  key_missing: [401, 'Unauthorized', 'Send the API key in the header "Authorization: Bearer <key>".'],
  key_invalid: [401, 'Unauthorized', 'This API key does not work: it is unknown, was ended or has expired.'],
  plan_required: [403, 'Forbidden', "The operator's plan does not include the public API. The key works again when the plan does."],
  permission_required: [403, 'Forbidden', 'This key does not have the permission for this address. GET /v1/operator shows what it may do.'],
  not_found: [404, 'Not Found', 'There is nothing at this address, or this key does not cover it.'],
  notice_locked: [409, 'Conflict', 'Riders already see this notice, or a person has saved it in Buspilot Office. A key without notices:publish can no longer change or withdraw it.'],
  notice_ended: [409, 'Conflict', 'This notice has ended. Create a new one instead.'],
  body_too_large: [413, 'Content Too Large', 'The body is too large.'],
  idempotency_key_reused: [422, 'Unprocessable Content', 'This Idempotency-Key was used in the last 24 hours for a notice with other content.'],
  notice_limit: [429, 'Too Many Requests', 'The operator has reached its limit for new or changed notices through the API. Wait as long as the Retry-After header says. Buspilot Office still works.'],
  rate_limited: [429, 'Too Many Requests', 'Too many requests. Wait as long as the Retry-After header says.'],
  api_busy: [429, 'Too Many Requests', 'The API is busy with the requests of all customers. Wait as long as the Retry-After header says.'],
  internal_error: [500, 'Internal Server Error', 'Something went wrong on our side.'],
  unavailable: [503, 'Service Unavailable', 'The server has no current data right now. Try again after the time in the Retry-After header.'],
} as const satisfies Record<string, readonly [number, string, string]>;

/** RFC 9457. `wrong`: the field of a notice that is not right, and what it should be. */
function problem(c: Context, code: keyof typeof PROBLEMS, retryAfterS?: number, wrong?: { field: string | null; detail: string }): Response {
  const [status, title, text] = PROBLEMS[code];
  const detail = wrong?.detail ?? text;
  c.header('Cache-Control', 'no-store');
  if (retryAfterS !== undefined) c.header('Retry-After', String(retryAfterS));
  if (status === 401) c.header('WWW-Authenticate', code === 'key_missing' ? 'Bearer' : 'Bearer error="invalid_token"');
  return c.body(JSON.stringify({ type: 'about:blank', title, status, detail, code, ...(wrong?.field ? { field: wrong.field } : {}) }), status, { 'Content-Type': 'application/problem+json' });
}

/** The text of an answer with its ETag. */
interface Rendered { json: string; tag: string }

function render(body: object): Rendered {
  const json = JSON.stringify(body);
  return { json, tag: `"${createHash('sha1').update(json).digest('base64url')}"` };
}

/** JSON with an ETag: a system that asks again and again gets a short 304 while nothing changed. */
function answer(c: Context, { json, tag }: Rendered): Response {
  c.header('Cache-Control', 'private, no-cache');
  c.header('Vary', 'Authorization');
  c.header('ETag', tag);
  if (c.req.header('If-None-Match')?.split(',').some((t) => t.trim().replace(/^W\//, '') === tag)) return c.body(null, 304);
  return c.body(json, 200, { 'Content-Type': 'application/json' });
}

/** The trips are worked out once in this time for all keys that may read the same (ms). */
const TRIPS_SHARED_MS = 1000;
/** Kept for at most this many groups of such keys; with more at once, some are worked out again sooner. */
const TRIPS_SHARED_MAX = 20;

/**
 * The last trips per group of keys, and the answers made from them per
 * filter: their size grows with the operator's timetable. A
 * key may ask 60 times at once, and positions and arrival alerts run in the
 * same process (threat-model.md, `API-LOAD`).
 */
class SharedTrips {
  readonly #kept = new Map<string, { at: number; trips: ApiTrip[]; answers: Map<string, Rendered> }>();

  get(who: string, nowMs: number, build: () => ApiTrip[], filter: { routeId: string | null; status: TripStatus | null }): Rendered {
    for (const [k, v] of this.#kept) if (nowMs - v.at >= TRIPS_SHARED_MS || nowMs < v.at) this.#kept.delete(k);
    let kept = this.#kept.get(who);
    if (!kept) {
      kept = { at: nowMs, trips: build(), answers: new Map() };
      const oldest = this.#kept.size >= TRIPS_SHARED_MAX ? this.#kept.keys().next().value : undefined;
      if (oldest !== undefined) this.#kept.delete(oldest);
      this.#kept.set(who, kept);
      // Not held in memory until somebody asks again: the lists of a large operator are megabytes.
      const mine = kept;
      setTimeout(() => { if (this.#kept.get(who) === mine) this.#kept.delete(who); }, TRIPS_SHARED_MS).unref();
    }
    const { routeId, status } = filter;
    const what = `${routeId ?? ''} ${status ?? ''}`;
    let rendered = kept.answers.get(what);
    if (!rendered) {
      rendered = render({ trips: kept.trips.filter((t) => (routeId === null || t.routeId === routeId) && (status === null || t.status === status)) });
      kept.answers.set(what, rendered);
    }
    return rendered;
  }
}

/** A list of notices is filtered and written out once in this time (ms); the trips of late messages may change meanwhile. */
const NOTICES_SHARED_MS = 1000;

/** Set by `mountPublicApi` for requests on the public host name. */
interface Env { Bindings: { publicHost?: boolean } }

/** What an endpoint gets: the key that was checked and the engine's data. null: nothing the key may know about. */
type Build = (key: ApiKey, ctx: ViewContext, c: Context) => Rendered | null | 'invalid_parameter' | Promise<Rendered | null>;

/** Enough for title and body in Japanese and English at their full length, also with every character written as \uXXXX. */
const BODY_MAX = 256 * 1024;
/** A body that takes longer is given up (ms). */
const BODY_TIME_MS = 10_000;

/** The JSON in the body. */
async function readBody(c: Context): Promise<{ json: unknown } | 'invalid_json' | 'too_slow' | 'body_too_large'> {
  if (Number(c.req.header('Content-Length') ?? 0) > BODY_MAX) return 'body_too_large';
  const reader = c.req.raw.body?.getReader();
  if (!reader) return 'invalid_json';
  const late = new AbortController();
  const timer = setTimeout(() => { late.abort(); void reader.cancel().catch(() => undefined); }, BODY_TIME_MS);
  try {
    const parts: Uint8Array[] = [];
    let size = 0;
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      size += (r.value as Uint8Array).byteLength;
      if (size > BODY_MAX) {
        void reader.cancel().catch(() => undefined);
        return 'body_too_large';
      }
      parts.push(r.value as Uint8Array);
    }
    return late.signal.aborted ? 'too_slow' : { json: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts))) as unknown };
  } catch {
    return late.signal.aborted ? 'too_slow' : 'invalid_json';
  } finally {
    clearTimeout(timer);
  }
}

function badBody(c: Context, why: 'invalid_json' | 'too_slow' | 'body_too_large'): Response {
  return why === 'too_slow' ? problem(c, 'invalid_json', undefined, { field: null, detail: 'The body did not arrive within 10 seconds.' }) : problem(c, why);
}

/** An answer to a write: about this moment, for nobody to keep. */
function written(c: Context, status: 200 | 201, body: object): Response {
  c.header('Cache-Control', 'no-store');
  return c.body(JSON.stringify(body), status, { 'Content-Type': 'application/json' });
}

function refused(c: Context, r: NoticeRefusal): Response {
  if (r.status === 'notice_limit') return problem(c, 'notice_limit', r.retryAfter);
  if (r.status === 'invalid_end') return problem(c, 'invalid_notice', undefined, { field: 'endsAt', detail: END_RULE });
  return problem(c, r.status);
}

/** The API's own app; `deps` null: switched off, everything is 404. */
function createPublicApi(deps: PublicApiDeps | null, log: Logger): Hono<Env> {
  const api = new Hono<Env>({
    getPath: (req, options) => (options?.env?.publicHost ? `/api${getPath(req)}` : getPath(req)),
  });
  api.notFound((c) => problem(c, 'not_found'));
  api.onError((err, c) => {
    if (err instanceof InvalidNotice) return problem(c, 'invalid_notice', undefined, { field: err.field, detail: err.message });
    if (err instanceof NoticesUnavailable) {
      log.warn('a notice of the public API was not read or written', { error: errorMessage(err), cause: err.cause === undefined ? null : errorMessage(err.cause) });
      return problem(c, 'unavailable', 5);
    }
    log.error('unhandled error in the public API', { error: errorMessage(err) });
    return problem(c, 'internal_error');
  });
  if (deps === null) return api;

  const { keys, hub, notices } = deps;
  const limits = deps.limits ?? defaultPublicApiLimits;
  const perKey = new RateLimiter(limits.perKey);
  const wrongKeys = new RateLimiter(limits.wrongKeyPerIp);
  const total = new RateLimiter(limits.total);
  const nowMs = deps.nowMs ?? Date.now;

  const refuseKey = (c: Context, code: 'key_missing' | 'key_invalid'): Response => {
    if (deps.clientIpHeader !== null) {
      // As in live.ts: the proxy appended the last entry; without the header, one shared count.
      const ip = c.req.header(deps.clientIpHeader)?.split(',').at(-1)?.trim() || 'unknown';
      const wait = wrongKeys.take(ipKey(ip), nowMs());
      if (wait > 0) return problem(c, 'rate_limited', wait);
    }
    return problem(c, code);
  };

  /** The key of a request that may go on, or the answer to one that may not. `allowed`: one of these permissions; null: every key may. */
  const checked = (c: Context, allowed: readonly ApiPermission[] | null): ApiKey | Response => {
    const text = /^Bearer +([^\s]+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    if (text === undefined) return refuseKey(c, 'key_missing');
    // Before the look-up: a key made or ended since the last read would get the wrong answer.
    if (!keys.fresh) return problem(c, 'unavailable', 30);
    const key = keys.find(text);
    if (!key) return refuseKey(c, 'key_invalid');
    keys.count(key);
    const wait = perKey.take(key.id, nowMs());
    if (wait > 0) return problem(c, 'rate_limited', wait);
    if (!key.planAllows) return problem(c, 'plan_required');
    if (allowed !== null && !allowed.some((p) => key.permissions.includes(p))) return problem(c, 'permission_required');
    const busy = total.take('all', nowMs());
    return busy > 0 ? problem(c, 'api_busy', busy) : key;
  };

  /** For reading. */
  const endpoint = (path: `/api/v1/${string}`, permission: ApiPermission | null, build: Build): void => {
    api.get(path, async (c) => {
      const key = checked(c, permission && [permission]);
      if (key instanceof Response) return key;
      const ctx = hub.fresh ? hub.context() : null;
      if (!ctx) return problem(c, 'unavailable', 30);
      const body = await build(key, ctx, c);
      if (body === 'invalid_parameter') return problem(c, body);
      return body === null ? problem(c, 'not_found') : answer(c, body);
    });
  };

  endpoint('/api/v1/operator', null, (key, ctx) => {
    const operator = ctx.dir.operators.get(key.operatorId);
    return operator ? render({
      name: operator.name,
      timezone: operator.timezone,
      key: {
        permissions: key.permissions,
        allRoutes: key.allRoutes,
        routeIds: key.allRoutes ? null : key.routeIds,
        expiresAt: key.expiresAt?.toISOString() ?? null,
      },
    }) : null;
  });

  endpoint('/api/v1/routes', 'trips:read', (key, ctx) => render({ routes: apiRoutes(ctx, key, keys.names) }));

  const shared = new SharedTrips();
  endpoint('/api/v1/trips', 'trips:read', (key, ctx, c) => {
    const routes = c.req.queries('route') ?? [];
    const statuses = c.req.queries('status') ?? [];
    if (routes.length > 1 || statuses.length > 1) return 'invalid_parameter';
    const routeId = routes[0]?.toLowerCase() ?? null;
    const status = (statuses[0] ?? null) as TripStatus | null;
    if (status !== null && !TRIP_STATUSES.includes(status)) return 'invalid_parameter';
    if (routeId !== null && !covers(ctx, key, routeId)) return null;
    // Everything about a key that decides what is in its answers: two keys share them only if they may read the same.
    const who = JSON.stringify([
      key.operatorId, key.allRoutes ? null : [...key.routeIds].sort(), key.permissions.includes('positions:read'), key.permissions.includes('vehicles:read'),
    ]);
    return shared.get(who, nowMs(), () => apiTrips(ctx, key, keys.names), { routeId, status });
  });

  endpoint('/api/v1/trips/:id', 'trips:read', (key, ctx, c) => {
    const id = (c.req.param('id') ?? '').toLowerCase();
    const trip = isUuid(id) ? apiTripById(ctx, key, keys.names, id) : null;
    return trip && render(trip);
  });

  /** A late message from the crew names its trip: only with one that the key is shown. */
  const readable = (key: ApiKey, ctx: ViewContext) => (n: { tripId: string | null }): boolean => n.tripId === null || showsTrip(ctx, key, n.tripId);

  // By the list itself: ApiNotices keeps one for a while, and only for the same key with the same rights.
  const lists = new WeakMap<readonly NoticeRow[], { at: number; answer: Rendered }>();
  endpoint('/api/v1/notices', 'notices:read', async (key, ctx) => {
    const rows = await notices.list(key);
    const now = nowMs();
    let kept = lists.get(rows);
    if (!kept || now - kept.at >= NOTICES_SHARED_MS || now < kept.at) {
      kept = { at: now, answer: render({ notices: rows.filter(readable(key, ctx)).map(apiNotice) }) };
      lists.set(rows, kept);
    }
    return kept.answer;
  });

  endpoint('/api/v1/notices/:id', 'notices:read', async (key, ctx, c) => {
    const id = (c.req.param('id') ?? '').toLowerCase();
    const n = isUuid(id) ? await notices.byId(key, id) : null;
    return n && readable(key, ctx)(n) ? render(apiNotice(n)) : null;
  });

  const WRITERS: readonly ApiPermission[] = ['notices:draft', 'notices:publish'];

  api.post('/api/v1/notices', async (c) => {
    const key = checked(c, WRITERS);
    if (key instanceof Response) return key;
    const idempotencyKey = c.req.header('Idempotency-Key') ?? '';
    if (!/^[\x21-\x7e]{1,255}$/.test(idempotencyKey)) return problem(c, 'idempotency_key_required');
    const body = await readBody(c);
    if (typeof body === 'string') return badBody(c, body);
    const r = await notices.create(key, idempotencyKey, newNoticeOf(body.json));
    if (r.status !== 'ok') return refused(c, r);
    const notice = apiNotice(r.notice);
    return written(c, 201, { notice, warnings: warningsOf(notice) });
  });

  api.patch('/api/v1/notices/:id', async (c) => {
    const key = checked(c, WRITERS);
    if (key instanceof Response) return key;
    const id = c.req.param('id').toLowerCase();
    if (!isUuid(id)) return problem(c, 'not_found');
    const body = await readBody(c);
    if (typeof body === 'string') return badBody(c, body);
    const r = await notices.change(key, id, noticeChangeOf(body.json));
    if (r.status !== 'ok') return refused(c, r);
    const notice = apiNotice(r.notice);
    return written(c, 200, { notice, warnings: warningsOf(notice) });
  });

  api.post('/api/v1/notices/:id/withdraw', async (c) => {
    const key = checked(c, WRITERS);
    if (key instanceof Response) return key;
    const id = c.req.param('id').toLowerCase();
    const r = isUuid(id) ? await notices.withdraw(key, id) : { status: 'not_found' as const };
    if (r.status !== 'ok') return refused(c, r);
    c.header('Cache-Control', 'no-store');
    return c.body(null, 204);
  });

  return api;
}

/** A host name without port and final dot, in lower case. */
function hostName(host: string): string {
  return host.toLowerCase().replace(/:\d*$/, '').replace(/\.$/, '');
}

/**
 * Puts the public API in front of `app`; call it before anything else is
 * registered. `host`: the public host name, null without one. `deps` null:
 * the API is off; the host name then answers 404 to everything, never with
 * the engine's internal addresses.
 */
export function mountPublicApi(app: Hono, o: { host: string | null; deps: PublicApiDeps | null; log: Logger }): void {
  const api = createPublicApi(o.deps, o.log);
  const host = o.host === null ? null : hostName(o.host);
  if (host !== null) {
    app.use(async (c, next) => {
      // Both: a request line with a whole address (GET http://…) counts before the Host header in c.req.url.
      const asked = [c.req.header('Host') ?? '', new URL(c.req.url).host];
      if (asked.some((h) => hostName(h) === host)) return api.fetch(c.req.raw, { publicHost: true });
      return next();
    });
  }
  if (o.deps) app.all('/api/*', (c) => api.fetch(c.req.raw, {}));
}
