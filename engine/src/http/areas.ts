/**
 * Area files for the rider app's offline search (server#95, docs/area-files.md):
 *
 * - `GET /v1/public/areas`: the catalogue (5 minutes, ETag)
 * - `GET /v1/public/areas/:id/:version.json`: one area's file, gzip,
 *   immutable (the current version, and replaced ones for 11 minutes; others answer 404)
 *
 * and the same for feeds whose licence lets us show them only in our own app
 * (server#217), with a Supabase access token:
 *
 * - `GET /v1/member/areas`, `GET /v1/member/areas/:id/:version.json`
 *
 * and the public routes that Office operators list in search (server#113):
 *
 * - `GET /v1/public/listed-areas`, `GET /v1/public/listed-areas/:id/:version.json`:
 *   only the current version, and every copy is checked before it is used,
 *   so a withdrawn route is gone at once
 *
 * The public ones: anyone, no token, no query parameters: nothing in a request depends on the
 * rider. The catalogue is answered from memory, files from the data folder
 * (src/timetables/areas.ts; built by the gtfs service, server#173).
 */
import { promisify } from 'node:util';
import { gunzip as gunzipCb } from 'node:zlib';
import type { Context } from 'hono';
import type { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { TokenVerifier } from '../live/auth.ts';
import { AuthError } from '../live/auth.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { AreaFiles } from '../timetables/areas.ts';
import { LISTED_PATH } from '../timetables/listed-build.ts';
import type { ListedAreas } from '../timetables/listed.ts';
import type { RateLimit } from './rate-limit.ts';
import { RateLimiter } from './rate-limit.ts';

export const CACHE_CATALOGUE = 'public, max-age=300, s-maxage=300';
export const CACHE_AREA_FILE = 'public, max-age=31536000, s-maxage=31536000, immutable';
const CACHE_AREA_MISS = 'public, max-age=60, s-maxage=60';
export const CACHE_MEMBER_AREAS = 'private, max-age=300';
const NO_STORE = 'no-store';

const gunzip = promisify(gunzipCb);

const AREA_ID = /^jp-\d{2}$/;
const FILE = /^([0-9a-f]{16})\.json$/;

function matches(c: Context, etag: string): boolean {
  const header = c.req.header('If-None-Match');
  return !!header && header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}

/** Whether the request accepts gzip (`gzip` or `*` without `q=0`). */
export function acceptsGzip(header: string | undefined): boolean {
  for (const part of (header ?? '').split(',')) {
    const [coding = '', ...params] = part.trim().toLowerCase().split(';').map((x) => x.trim());
    if (coding !== 'gzip' && coding !== '*') continue;
    const q = params.find((p) => p.startsWith('q='));
    if (q === undefined || Number(q.slice(2)) > 0) return true;
  }
  return false;
}

/** The headers of one kind of area file: who may keep a copy, and for how long. */
interface Caching { catalogue: string; file: string; miss: string; vary: string }

const PUBLIC: Caching = { catalogue: CACHE_CATALOGUE, file: CACHE_AREA_FILE, miss: CACHE_AREA_MISS, vary: 'Accept-Encoding' };
/** Never in a shared cache (server#217). */
const MEMBER: Caching = { catalogue: CACHE_MEMBER_AREAS, file: CACHE_MEMBER_AREAS, miss: NO_STORE, vary: 'Authorization, Accept-Encoding' };

/** Copies may be kept, but not used without asking (server#113). */
const LISTED: Caching = { catalogue: 'public, no-cache', file: 'public, no-cache', miss: NO_STORE, vary: 'Accept-Encoding' };

export function registerListedAreaRoutes(app: Hono, areas: Pick<ListedAreas, 'loaded' | 'catalogue' | 'file'>): void {
  app.use(LISTED_PATH, cors({ origin: '*', allowMethods: ['GET'], maxAge: 600 }));
  app.use(`${LISTED_PATH}/*`, cors({ origin: '*', allowMethods: ['GET'], maxAge: 600 }));
  serveAreas(app, LISTED_PATH, areas, LISTED);
}

export function registerAreaRoutes(app: Hono, areas: AreaFiles): void {
  app.use('/v1/public/areas', cors({ origin: '*', allowMethods: ['GET'], maxAge: 600 }));
  serveAreas(app, '/v1/public/areas', areas, PUBLIC);
}

export interface MemberAreaDeps {
  /** null: SUPABASE_URL is not set; the endpoints answer 503. */
  verifier: TokenVerifier | null;
  log: Logger;
  /** Requests per user (default MEMBER_AREAS_LIMIT). */
  limit?: RateLimit;
  nowMs?: () => number;
}

/** A start of the app needs the catalogue and a few areas; the whole country now and then is fine, in a loop it isn't. */
export const MEMBER_AREAS_LIMIT: RateLimit = { perSecond: 0.5, burst: 60 };

/**
 * The area files of restricted feeds (server#217). The token is checked
 * before anything is answered, also a 304, a 404 and a 503. Rider devices are
 * anonymous accounts: they count as signed in, the anon key alone doesn't.
 */
export function registerMemberAreaRoutes(app: Hono, areas: AreaFiles, deps: MemberAreaDeps): void {
  const limiter = new RateLimiter(deps.limit ?? MEMBER_AREAS_LIMIT);
  const nowMs = deps.nowMs ?? (() => Date.now());
  app.use('/v1/member/*', cors({ origin: '*', allowMethods: ['GET'], allowHeaders: ['Authorization'], maxAge: 600 }));
  app.use('/v1/member/*', async (c, next) => {
    if (c.req.method === 'OPTIONS') return next();
    c.header('Cache-Control', NO_STORE);
    c.header('Vary', MEMBER.vary);
    if (!deps.verifier) return c.json({ error: 'not configured' }, 503);
    const token = /^Bearer ([^\s]+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
    if (!token) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: 'unauthorized' }, 401);
    }
    let user: string;
    try {
      user = (await deps.verifier.verify(token)).sub;
    } catch (err) {
      if (!(err instanceof AuthError)) deps.log.error('token verification failed', { error: errorMessage(err) });
      c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
      return c.json({ error: 'unauthorized' }, 401);
    }
    const wait = limiter.take(user, nowMs());
    if (wait > 0) {
      c.header('Retry-After', String(Math.ceil(wait)));
      return c.json({ error: 'too many requests' }, 429);
    }
    return next();
  });
  serveAreas(app, '/v1/member/areas', areas, MEMBER);
}

function serveAreas(app: Hono, path: string, areas: Pick<AreaFiles, 'loaded' | 'catalogue' | 'file'>, caching: Caching): void {
  const notReady = (c: Context): Response => {
    c.header('Cache-Control', NO_STORE);
    c.header('Retry-After', '5');
    return c.json({ error: 'not ready' }, 503);
  };

  app.get(path, (c) => {
    const catalogue = areas.catalogue();
    if (!catalogue) return notReady(c);
    c.header('Cache-Control', caching.catalogue);
    c.header('ETag', catalogue.etag);
    c.header('Vary', caching.vary);
    if (matches(c, catalogue.etag)) return c.body(null, 304);
    c.header('Content-Type', 'application/json; charset=utf-8');
    if (!acceptsGzip(c.req.header('Accept-Encoding'))) return c.body(catalogue.json, 200);
    c.header('Content-Encoding', 'gzip');
    return c.body(new Uint8Array(catalogue.gzip), 200);
  });

  app.get(`${path}/:id/:file`, async (c) => {
    if (!areas.loaded) return notReady(c);
    const id = c.req.param('id');
    const version = FILE.exec(c.req.param('file'))?.[1];
    const file = AREA_ID.test(id) && version ? await areas.file(id, version) : null;
    if (!file) {
      c.header('Cache-Control', caching.miss);
      return c.json({ error: 'not found' }, 404);
    }
    const etag = `"${file.version}"`;
    c.header('Cache-Control', caching.file);
    c.header('ETag', etag);
    c.header('Vary', caching.vary);
    if (matches(c, etag)) return c.body(null, 304);
    c.header('Content-Type', 'application/json; charset=utf-8');
    // Rare (apps and the edge send Accept-Encoding: gzip); off the main thread.
    if (!acceptsGzip(c.req.header('Accept-Encoding'))) return c.body(new Uint8Array(await gunzip(file.gzip)), 200);
    c.header('Content-Encoding', 'gzip');
    return c.body(new Uint8Array(file.gzip), 200);
  });
}
