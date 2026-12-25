/**
 * The public API (server#452): for an operator's own systems, with a key an
 * owner made in Office. Described in engine/public-api.openapi.json; only
 * what that file says is promised, and test/unit/public-api.test.ts compares
 * real answers with it.
 *
 * - `GET /api/v1/operator`: the operator, and what the key may do
 *
 * It has an app of its own, so nothing registered for the internal addresses
 * (/v1/live, /v1/public, /v1/staff, CORS) applies to it, and the other way
 * round. On the engine's own host its paths begin with /api. On the public
 * host name (PUBLIC_API_HOST) that part is left out, and everything else
 * there answers 404, also while the API is off.
 *
 * Every endpoint goes through `endpoint()`, which checks the key first and
 * hands it over. The order of the checks:
 *
 * 1. no key, or one that doesn't work: 401, limited per client address. The
 *    limit never refuses a key that works: one company may use the keys of
 *    several customers from one address.
 * 2. keys not read for too long: 503.
 * 3. too many requests with this key: 429.
 * 4. the plan has no API: 403.
 * 5. too many requests with all keys together: 429, so that a busy customer
 *    never delays positions and arrival alerts.
 * 6. the engine's data not loaded or too old: 503.
 *
 * Keys are never logged. No CORS headers: a web page must not hold a key.
 */
import { createHash } from 'node:crypto';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { getPath } from 'hono/utils/url';
import type { ApiKey, ApiKeys } from '../api/keys.ts';
import type { LiveHub } from '../live/hub.ts';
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
  keys: Pick<ApiKeys, 'find' | 'count' | 'fresh' | 'loaded' | 'listening'>;
  hub: Pick<LiveHub, 'context' | 'fresh'>;
  log: Logger;
  /** Lowercase header with the client IP from a trusted proxy; null: no limit per address. */
  clientIpHeader: string | null;
  limits?: PublicApiLimits;
  /** Wall clock in ms for the limits (tests). */
  nowMs?: () => number;
}

/** The errors of the API: programs compare `code`, so one that is in use never changes. */
const PROBLEMS = {
  key_missing: [401, 'Unauthorized', 'Send the API key in the header "Authorization: Bearer <key>".'],
  key_invalid: [401, 'Unauthorized', 'This API key does not work: it is unknown, was ended or has expired.'],
  plan_required: [403, 'Forbidden', "The operator's plan does not include the public API. The key works again when the plan does."],
  not_found: [404, 'Not Found', 'There is nothing at this address, or this key does not cover it.'],
  rate_limited: [429, 'Too Many Requests', 'Too many requests. Wait as long as the Retry-After header says.'],
  api_busy: [429, 'Too Many Requests', 'The API is busy with the requests of all customers. Wait as long as the Retry-After header says.'],
  internal_error: [500, 'Internal Server Error', 'Something went wrong on our side.'],
  unavailable: [503, 'Service Unavailable', 'The server has no current data right now. Try again after the time in the Retry-After header.'],
} as const satisfies Record<string, readonly [number, string, string]>;

/** RFC 9457. */
function problem(c: Context, code: keyof typeof PROBLEMS, retryAfterS?: number): Response {
  const [status, title, detail] = PROBLEMS[code];
  c.header('Cache-Control', 'no-store');
  if (retryAfterS !== undefined) c.header('Retry-After', String(retryAfterS));
  if (status === 401) c.header('WWW-Authenticate', code === 'key_missing' ? 'Bearer' : 'Bearer error="invalid_token"');
  return c.body(JSON.stringify({ type: 'about:blank', title, status, detail, code }), status, { 'Content-Type': 'application/problem+json' });
}

/** JSON with an ETag: a system that asks again and again gets a short 304 while nothing changed. */
function answer(c: Context, body: object): Response {
  const json = JSON.stringify(body);
  const tag = `"${createHash('sha1').update(json).digest('base64url')}"`;
  c.header('Cache-Control', 'private, no-cache');
  c.header('Vary', 'Authorization');
  c.header('ETag', tag);
  if (c.req.header('If-None-Match')?.split(',').some((t) => t.trim().replace(/^W\//, '') === tag)) return c.body(null, 304);
  return c.body(json, 200, { 'Content-Type': 'application/json' });
}

/** Set by `mountPublicApi` for requests on the public host name. */
interface Env { Bindings: { publicHost?: boolean } }

/** What an endpoint gets: the key that was checked and the engine's data. null: nothing the key may know about. */
type Build = (key: ApiKey, ctx: ViewContext) => object | null;

/** The API's own app; `deps` null: switched off, everything is 404. */
function createPublicApi(deps: PublicApiDeps | null, log: Logger): Hono<Env> {
  const api = new Hono<Env>({
    getPath: (req, options) => (options?.env?.publicHost ? `/api${getPath(req)}` : getPath(req)),
  });
  api.notFound((c) => problem(c, 'not_found'));
  api.onError((err, c) => {
    log.error('unhandled error in the public API', { error: errorMessage(err) });
    return problem(c, 'internal_error');
  });
  if (deps === null) return api;

  const { keys, hub } = deps;
  const limits = deps.limits ?? defaultPublicApiLimits;
  const perKey = new RateLimiter(limits.perKey);
  const wrongKeys = new RateLimiter(limits.wrongKeyPerIp);
  const total = new RateLimiter(limits.total);
  const nowMs = deps.nowMs ?? Date.now;

  // Nothing here takes a body, so none is read: that would let anybody without a key hold memory.
  // An endpoint that takes one needs a limit of its own, after the key check.

  const refuseKey = (c: Context, code: 'key_missing' | 'key_invalid'): Response => {
    if (deps.clientIpHeader !== null) {
      // As in live.ts: the proxy appended the last entry; without the header, one shared count.
      const ip = c.req.header(deps.clientIpHeader)?.split(',').at(-1)?.trim() || 'unknown';
      const wait = wrongKeys.take(ipKey(ip), nowMs());
      if (wait > 0) return problem(c, 'rate_limited', wait);
    }
    return problem(c, code);
  };

  const endpoint = (path: `/api/v1/${string}`, build: Build): void => {
    api.get(path, (c) => {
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
      const busy = total.take('all', nowMs());
      if (busy > 0) return problem(c, 'api_busy', busy);
      const ctx = hub.fresh ? hub.context() : null;
      if (!ctx) return problem(c, 'unavailable', 30);
      const body = build(key, ctx);
      return body === null ? problem(c, 'not_found') : answer(c, body);
    });
  };

  endpoint('/api/v1/operator', (key, ctx) => {
    const operator = ctx.dir.operators.get(key.operatorId);
    return operator ? {
      name: operator.name,
      timezone: operator.timezone,
      key: {
        permissions: key.permissions,
        allRoutes: key.allRoutes,
        routeIds: key.allRoutes ? null : key.routeIds,
        expiresAt: key.expiresAt?.toISOString() ?? null,
      },
    } : null;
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
  const enter = (c: Context, env: Env['Bindings']): Response | Promise<Response> => {
    // An address with a name or password in it cannot be made into a Request.
    const { username, password } = new URL(c.req.url);
    return username || password ? problem(c, 'not_found') : api.fetch(c.req.raw, env);
  };
  if (host !== null) {
    app.use(async (c, next) => {
      // Both: a request line with a whole address (GET http://…) counts before the Host header in c.req.url.
      const asked = [c.req.header('Host') ?? '', new URL(c.req.url).host];
      if (asked.some((h) => hostName(h) === host)) return enter(c, { publicHost: true });
      return next();
    });
  }
  if (o.deps) app.all('/api/*', (c) => enter(c, {}));
}
