/**
 * Live API routes (engine.md, "Live API"; README "Live API"):
 *
 * Members (Supabase access token in `Authorization: Bearer …`):
 * - `GET /v1/live/routes/:routeId`, `…/stream` (Server-Sent Events)
 * - `GET /v1/live/trips/:tripInstanceId`, `…/stream` (also live trips without a route)
 * - `GET /v1/live/trips/:tripInstanceId/shape`: the line of an Office trip's
 *   pattern, for viewers who may see the trip on a map (server#263)
 * - `GET /v1/live/stops/:stopId`
 * - `GET /v1/live/shapes/routes/:route` (id or ref): an imported route's
 *   shapes, also of a feed only signed-in clients get (server#217)
 * - `GET /v1/live/catalog-versions?operators=<id>,<id>`: catalog versions
 *   of the operators the viewer may see (server#253)
 * - `GET /v1/live/stream?topics=me,operator:<id>,route:<id>,trip:<id>`: one
 *   Server-Sent Events stream per app with topics (server#253)
 *
 * An imported route or stop may be named by its ref instead of its id
 * (server#174): `<feed key>:<GTFS id>`, sent as one path segment
 * (encodeURIComponent of the ref, so its `%` become `%25`).
 *
 * Anyone, public routes only (cacheable at the edge for 5 s):
 * - `GET /v1/public/routes/c/:code`, `GET /v1/public/stops/c/:code`: by
 *   short code, the public address (buspilot.org/r/<code>, /s/<code>);
 *   a 404 names the operator if it still has a public route
 * - `GET /v1/public/links/routes/:name/:slug`, `…/links/stops/:name/:slug`:
 *   the short code of a readable link (server#71), only for operators that
 *   switched them on; a limit per client on addresses that lead nowhere
 * - `GET /v1/public/shapes/routes/:route` (id or ref): an imported route's
 *   shapes from the timetable file (server#174), cacheable for a minute;
 *   404 for a feed only signed-in clients get (server#217)
 * - `POST /v1/public/scans` with `{"src": "<sheet id>"}`: counts a scan of a
 *   printed sheet (never cached; always 204)
 *
 * Unknown, not visible and invalid IDs all answer 404, so the existence of
 * a private route is not revealed.
 */
import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { Context, Next } from 'hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type { SSEStreamingApi } from 'hono/streaming';
import { streamSSE } from 'hono/streaming';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { Claims, TokenVerifier } from '../live/auth.ts';
import { AuthError } from '../live/auth.ts';
import type { Change, LiveHub } from '../live/hub.ts';
import type { EndReason, SseSource, StreamRegistry } from '../live/streams.ts';
import { ipKey, runSse, runStream } from '../live/streams.ts';
import type { ScanCounter } from '../live/scans.ts';
import type { ViewContext, Viewer } from '../live/views.ts';
import type { RoutePart } from '../live/views.ts';
import { ROUTE_PARTS, routeView, stopView, tripOnlyView, tripShapeView } from '../live/views.ts';
import { catalogVersionsView, parseOperatorIds } from '../live/versions.ts';
import { idOf, isIdOrRef, isUuid } from '../live/ids.ts';
import type { SearchCatalogue } from '../live/topics.ts';
import { parseTopics, TopicSource } from '../live/topics.ts';
import type { SharedKind } from '../live/shared-views.ts';
import { SharedViews } from '../live/shared-views.ts';
import type { CentrifugoPublisher } from '../live/centrifugo.ts';
import type { RateLimit } from './rate-limit.ts';
import { RateLimiter } from './rate-limit.ts';

export interface LiveDeps {
  hub: LiveHub;
  /** null: SUPABASE_URL is not set; member endpoints answer 503. */
  verifier: TokenVerifier | null;
  streams: StreamRegistry;
  log: Logger;
  /**
   * Lower-case name of the header with the client IP set by a trusted proxy
   * (e.g. cf-connecting-ip behind Cloudflare), for the per-IP stream limit;
   * null: no per-IP limit (the header could be forged).
   */
  clientIpHeader?: string | null;
  /** Counts scans of printed sheets (absent: POST /v1/public/scans is not served). */
  scans?: ScanCounter;
  /** Route and trip views shared between streams (server#250); absent: one is made here. */
  sharedViews?: SharedViews;
  /** Tells the `search` topic about new listed area files (server#113); absent: the topic sends nothing. */
  search?: SearchCatalogue;
  /** Route channels on Centrifugo (server#312); absent: the token endpoint answers 404. */
  centrifugo?: CentrifugoPublisher;
}

/** At most this many routes per token request. */
export const CENTRIFUGO_MAX_ROUTES = 50;

type Env = { Variables: { claims: Claims } };

type StreamSlot = Parameters<typeof runSse>[3];
/** The connection side every stream shares: stale data ends it, the token's expiry, dropping a slow client. */
type LiveSse = Pick<SseSource, 'isLive' | 'expiresAt' | 'drop'>;

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
/** A short code: 7 characters of lowercase Crockford base32 without i l o u. */
const CODE = /^[0-9a-hjkmnp-tv-z]{7}$/;

export const CACHE_MEMBER = 'private, max-age=5';
/**
 * A route's day list (`?part=day`, server#311): it changes only when a
 * trip's status does, so apps keep it longer and revalidate with the ETag.
 */
export const CACHE_MEMBER_DAY = 'private, max-age=30';
export const CACHE_PUBLIC = 'public, max-age=5, s-maxage=5';
const CACHE_PUBLIC_MISS = 'public, max-age=30, s-maxage=30';
/** A readable link: as short as a miss, so it ends within 30 s when it is switched off or its route made private. */
const CACHE_PUBLIC_LINK = 'public, max-age=30, s-maxage=30';
/**
 * Readable links that lead nowhere, per client (server#71): a person mistypes
 * a few, a script that guesses names is slowed to some 360 an hour.
 */
export const LINK_MISS_LIMIT: RateLimit = { perSecond: 0.1, burst: 200 };
const NO_STORE = 'no-store';
/** Shapes change with a new timetable build (daily); a route hidden since stops being served within a minute. */
const CACHE_SHAPES = 'public, max-age=60, s-maxage=60';
const CACHE_MEMBER_SHAPES = 'private, max-age=60';
/** Signed-in shape requests per user (server#217): an app asks once per route it shows. */
export const MEMBER_SHAPES_LIMIT: RateLimit = { perSecond: 1, burst: 60 };
/** A trip's line (server#263): fetched once per trip; Office edits show within 10 min. */
const CACHE_TRIP_SHAPE = 'private, max-age=600';

function isSlug(s: string): boolean {
  return s.length <= 63 && SLUG.test(s);
}

export function registerLiveRoutes(app: Hono, deps: LiveDeps): void {
  const { hub, streams, log } = deps;
  const shared = deps.sharedViews ?? new SharedViews((l) => hub.onChange(l));
  const live = new Hono<Env>();
  const shapesLimiter = new RateLimiter(MEMBER_SHAPES_LIMIT);
  const linkMisses = new RateLimiter(LINK_MISS_LIMIT);

  // Browsers (public pages, a web app) call from other origins. No cookies
  // are used, so any origin is fine.
  live.use('/v1/live/*', cors({ origin: '*', allowMethods: ['GET'], allowHeaders: ['Authorization'], maxAge: 600 }));
  live.use('/v1/public/*', cors({ origin: '*', allowMethods: ['GET', 'POST'], allowHeaders: ['Content-Type'], maxAge: 600 }));

  /**
   * The client IP, only from a trusted proxy's header; null without one. In
   * a list (X-Forwarded-For) the client controls the left entries; the proxy
   * appended the last one. A missing header counts under one shared key, so
   * it cannot skip a limit.
   */
  const clientIp = (c: Context): string | null => (deps.clientIpHeader ? c.req.header(deps.clientIpHeader)?.split(',').at(-1)?.trim() || 'unknown' : null);

  const notReady = (c: Context): Response => {
    c.header('Cache-Control', NO_STORE);
    c.header('Retry-After', '5');
    return c.json({ error: 'not ready' }, 503);
  };

  // Members: a valid Supabase access token.
  live.use('/v1/live/*', async (c: Context<Env>, next: Next) => {
    if (c.req.method === 'OPTIONS') return next();
    c.header('Vary', 'Authorization');
    if (!deps.verifier) {
      c.header('Cache-Control', NO_STORE);
      return c.json({ error: 'live API for members is not configured' }, 503);
    }
    const header = c.req.header('Authorization') ?? '';
    const m = /^Bearer ([^\s]+)$/i.exec(header);
    if (!m?.[1]) {
      c.header('Cache-Control', NO_STORE);
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: 'unauthorized' }, 401);
    }
    try {
      c.set('claims', await deps.verifier.verify(m[1]));
    } catch (err) {
      if (!(err instanceof AuthError)) log.error('token verification failed', { error: errorMessage(err) });
      c.header('Cache-Control', NO_STORE);
      c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
      return c.json({ error: 'unauthorized' }, 401);
    }
    // Fail closed: memberships revoked since the last good reload must not
    // keep working while the database cannot be read.
    if (hub.loaded && !hub.fresh) {
      c.header('Cache-Control', NO_STORE);
      c.header('Retry-After', '30');
      return c.json({ error: 'temporarily unavailable' }, 503);
    }
    return next();
  });

  const viewerOf = (c: Context<Env>): Viewer => ({ uid: c.get('claims').sub });

  /** JSON from memory: 503 before the first load, 404 when not visible. */
  const answer = (c: Context, cache: string, missCache: string, build: (ctx: ViewContext) => object | null): Response => {
    const ctx = hub.context();
    if (!ctx) return notReady(c);
    const body = build(ctx);
    if (body === null) {
      c.header('Cache-Control', missCache);
      return c.json({ error: 'not found' }, 404);
    }
    // The ETag ignores generatedAt, so an unchanged state answers 304.
    const rest: Record<string, unknown> = { ...body };
    delete rest.generatedAt;
    const tag = `"${createHash('sha1').update(JSON.stringify(rest)).digest('base64url')}"`;
    c.header('Cache-Control', cache);
    c.header('ETag', tag);
    const match = c.req.header('If-None-Match');
    if (match && match.split(',').some((t) => t.trim().replace(/^W\//, '') === tag)) return c.body(null, 304);
    return c.json(body, 200);
  };

  const notFound = (c: Context, cache: string): Response => {
    c.header('Cache-Control', cache);
    return c.json({ error: 'not found' }, 404);
  };

  const badRequest = (c: Context, error: string): Response => {
    c.header('Cache-Control', NO_STORE);
    return c.json({ error }, 400);
  };

  /**
   * `?part=` of a route view (server#311): `all` when missing, one of
   * `allowed`, or a 400 Response (unknown part, more than one, or `day` on a
   * stream).
   */
  const partOf = <P extends RoutePart>(c: Context, allowed: readonly P[]): P | Response => {
    const raw = c.req.queries('part');
    const part = raw === undefined ? 'all' : raw.length === 1 ? raw[0] : undefined;
    const found = allowed.find((p) => p === part);
    return found ?? badRequest(c, `part: one of ${allowed.join(', ')}`);
  };


  // --- Members: polling -------------------------------------------------

  // `?part=live` only the trips around now, `?part=day` every trip of the
  // day without stops (server#311); none: the whole view, as before.
  live.get('/v1/live/routes/:routeId', (c) => {
    const raw = c.req.param('routeId');
    const part = partOf(c, ROUTE_PARTS);
    if (part instanceof Response) return part;
    if (!isIdOrRef(raw)) return notFound(c, NO_STORE);
    return answer(c, part === 'day' ? CACHE_MEMBER_DAY : CACHE_MEMBER, NO_STORE, (ctx) => {
      const id = idOf(ctx, 'route', raw);
      return id === undefined ? null : routeView(ctx, viewerOf(c), id, part);
    });
  });

  live.get('/v1/live/trips/:tripInstanceId', (c) => {
    const id = c.req.param('tripInstanceId').toLowerCase();
    if (!isUuid(id)) return notFound(c, NO_STORE);
    return answer(c, CACHE_MEMBER, NO_STORE, (ctx) => tripOnlyView(ctx, viewerOf(c), id));
  });

  live.get('/v1/live/trips/:tripInstanceId/shape', (c) => {
    const id = c.req.param('tripInstanceId').toLowerCase();
    if (!isUuid(id)) return notFound(c, NO_STORE);
    // Before the engine's first load no line is known: not "none" (Crew
    // asks once per trip and would join the stops for the whole trip).
    if (hub.context()?.linesLoaded?.() === false) return notReady(c);
    return answer(c, CACHE_TRIP_SHAPE, NO_STORE, (ctx) => tripShapeView(ctx, viewerOf(c), id));
  });

  live.get('/v1/live/stops/:stopId', (c) => {
    const raw = c.req.param('stopId');
    if (!isIdOrRef(raw)) return notFound(c, NO_STORE);
    return answer(c, CACHE_MEMBER, NO_STORE, (ctx) => {
      const id = idOf(ctx, 'stop', raw);
      return id === undefined ? null : stopView(ctx, viewerOf(c), id);
    });
  });

  // Catalog versions (server#253): one counter per part (timetable, places,
  // posts) and operator; an app reloads a part of its catalog only when its
  // counter moved. Operators the viewer may not see are left out, exactly
  // like unknown ones. A malformed list is a client bug: 400.
  live.get('/v1/live/catalog-versions', (c) => {
    const ids = parseOperatorIds(c.req.query('operators'));
    if (ids === null) {
      c.header('Cache-Control', NO_STORE);
      return c.json({ error: 'operators: 1 to 100 operator ids, separated by commas' }, 400);
    }
    const versions = hub.catalogVersions();
    if (versions === null) return notReady(c);
    return answer(c, CACHE_MEMBER, NO_STORE, (ctx) => catalogVersionsView(ctx, viewerOf(c), ids, versions));
  });

  // Tokens for route channels on Centrifugo (server#312): a connection token
  // and one subscription token per route the viewer may see now (others are
  // left out, like unknown ones). Valid for CENTRIFUGO_TOKEN_TTL_SECONDS;
  // clients ask again before `expiresAt`, and after being unsubscribed (their
  // access or audiences changed, so their channel may have too).
  live.get('/v1/live/centrifugo/token', (c) => {
    c.header('Cache-Control', NO_STORE);
    const publisher = deps.centrifugo;
    if (!publisher) return c.json({ error: 'not configured' }, 404);
    const raw = c.req.queries('routes');
    const asked = raw?.length === 1 ? (raw[0] ?? '').split(',') : [];
    if (asked.length === 0 || asked.length > CENTRIFUGO_MAX_ROUTES || !asked.every(isIdOrRef)) {
      return badRequest(c, `routes: 1 to ${String(CENTRIFUGO_MAX_ROUTES)} route ids or refs, separated by commas`);
    }
    const ctx = hub.context();
    if (!ctx) return notReady(c);
    const routes: { asked: string; id: string }[] = [];
    for (const a of new Set(asked)) {
      const id = idOf(ctx, 'route', a);
      if (id !== undefined) routes.push({ asked: a, id });
    }
    return c.json(publisher.tokens(ctx, c.get('claims').sub, routes));
  });

  // --- Members: Server-Sent Events --------------------------------------

  /**
   * One slot of the stream limits (per user, per IP, in all; a topic stream
   * counts once like any other), or the 429 answer when a limit is reached.
   */
  const reserveSlot = async (c: Context<Env>): Promise<StreamSlot | Response> => {
    const ip = clientIp(c);
    const slot = await streams.reserveProbing(c.get('claims').sub, ip);
    if (slot) return slot;
    c.header('Cache-Control', NO_STORE);
    // A dead stream frees its slot at its next heartbeat at the latest.
    c.header('Retry-After', String(streams.limits.heartbeatS));
    return c.json({ error: 'too many streams' }, 429);
  };

  /** Opens an SSE connection on a reserved slot: the headers, then `run` until the stream ends; the slot is released after. */
  const openSse = (c: Context<Env>, slot: StreamSlot, run: (s: SSEStreamingApi, slot: StreamSlot, live: LiveSse) => Promise<void>): Response => {
    const claims = c.get('claims');
    c.header('X-Accel-Buffering', 'no');
    // @hono/node-server passes the Node response as c.env.outgoing.
    const outgoing = (c.env as { outgoing?: ServerResponse } | undefined)?.outgoing;
    return streamSSE(c, async (s) => {
      try {
        await run(s, slot, { isLive: () => hub.fresh, expiresAt: claims.exp * 1000, drop: () => { outgoing?.destroy(); } });
      } finally {
        slot.release();
      }
    }, (err) => {
      log.error('live stream failed', { error: errorMessage(err) });
      return Promise.resolve();
    });
  };

  /**
   * A route or trip stream. Its views come from `shared`: streams of the
   * same route or trip and view key share one build and its hashes
   * (server#250); `relevant` must wake on the same changes that drop a
   * shared view (everything, the route or the trip).
   */
  const stream = async (
    c: Context<Env>, kind: SharedKind, id: string, build: (ctx: ViewContext, viewer: Viewer) => object | null, relevant: (ch: Change) => boolean,
    goneReason?: (ctx: ViewContext, viewer: Viewer) => EndReason, tripsOnly = false, variant = '',
  ): Promise<Response> => {
    if (!hub.context()) return notReady(c);
    // The slot first (a client at its limit costs no build), then the view
    // as it is after a possible wait (reserveSlot, server#292).
    const slot = await reserveSlot(c);
    if (slot instanceof Response) return slot;
    const ctx = hub.context();
    if (!ctx) {
      slot.release();
      return notReady(c);
    }
    const viewer = viewerOf(c);
    const view = (now: ViewContext) => shared.get(kind, id, now, viewer, () => build(now, viewer), variant);
    let first: ReturnType<typeof view>;
    try {
      first = view(ctx);
    } catch (err) {
      slot.release();
      throw err;
    }
    if (first === null) {
      slot.release();
      return notFound(c, NO_STORE);
    }
    return openSse(c, slot, (s, sl, sse) => runStream(s, {
      event: kind,
      build: () => {
        const now = hub.context();
        return now && hub.fresh ? view(now) : null;
      },
      relevant,
      tripsOnly,
      goneReason: () => {
        const now = hub.context();
        if (!now || !hub.fresh) return 'unavailable';
        return goneReason ? goneReason(now, viewer) : 'not_found';
      },
      ...sse,
    }, first, hub, sl, streams.limits, log));
  };

  // The topic stream (server#253): one connection per app for its routes,
  // trips, operators (catalog versions) and own access (`me`); see
  // live/topics.ts and README "Topic stream". A malformed list is a client
  // bug: 400. Topics the viewer may not see get `event: gone` in the first
  // messages; if none is visible, 404 like the single streams. The slot is
  // reserved before any view is built, so a client at its limit gets 429
  // without costing the builds.
  live.get('/v1/live/stream', async (c) => {
    const raw = c.req.queries('topics');
    const topics = raw?.length === 1 ? parseTopics(raw[0]) : 'topics: one list, e.g. topics=me,route:<id>';
    if (typeof topics === 'string') return badRequest(c, topics);
    const routePart = partOf(c, ['all', 'live'] as const);
    if (routePart instanceof Response) return routePart;
    if (!hub.context()) return notReady(c);
    const slot = await reserveSlot(c);
    if (slot instanceof Response) return slot;
    // Taken after the wait: the directory may have moved on.
    const ctx = hub.context();
    if (!ctx) {
      slot.release();
      return notReady(c);
    }
    const viewer = { uid: c.get('claims').sub };
    let first: ReturnType<TopicSource['pull']>;
    let source: TopicSource;
    try {
      source = new TopicSource(hub, viewer, topics, ctx, log, shared, routePart, deps.search ?? null);
      first = source.pull();
    } catch (err) {
      slot.release();
      throw err;
    }
    if (first.end !== undefined) {
      slot.release();
      return first.end === 'unavailable' ? notReady(c) : notFound(c, NO_STORE);
    }
    return openSse(c, slot, (s, sl, sse) => runSse(s, {
      pull: () => source.pull(),
      subscribe: (wake) => source.subscribe(wake),
      ...sse,
    }, first.messages, sl, streams.limits, log));
  });

  live.get('/v1/live/routes/:routeId/stream', (c) => {
    const raw = c.req.param('routeId');
    const part = partOf(c, ['all', 'live'] as const);
    if (part instanceof Response) return part;
    if (!isIdOrRef(raw)) return notFound(c, NO_STORE);
    const ctx = hub.context();
    if (!ctx) return notReady(c);
    // A ref is resolved once: the stream follows the route it named at the start.
    const id = idOf(ctx, 'route', raw);
    if (id === undefined) return notFound(c, NO_STORE);
    return stream(c, 'route', id, (ctx, viewer) => routeView(ctx, viewer, id, part), (ch) => ch.all || ch.routeIds.includes(id), undefined, true, part);
  });

  live.get('/v1/live/trips/:tripInstanceId/stream', (c) => {
    const id = c.req.param('tripInstanceId').toLowerCase();
    if (!isUuid(id)) return notFound(c, NO_STORE);
    return stream(c, 'trip', id, (ctx, viewer) => tripOnlyView(ctx, viewer, id), (ch) => ch.all || ch.tripIds.includes(id),
      // Still visible, only no longer today's: the trip is over.
      (ctx, viewer) => (ctx.dir.access.tripAccess(viewer.uid, id, ctx.now) >= 1 ? 'trip_ended' : 'not_found'));
  });

  // --- Public routes and stops (anyone) ---------------------------------

  const visitor: Viewer = { uid: null };

  // Not shown (unknown, private, inactive, deleted): 404. If the operator
  // still has a public route, the 404 names it (`operator`), so the page can
  // say calmly that this service is not shown here any more and who runs it;
  // whether the route or stop exists is not revealed.
  /** 404 for a public link; names the operator (if any) so the page can show who runs the service. */
  const publicMiss = (c: Context, operator: { id: string; slug: string; name: unknown } | undefined): Response => {
    c.header('Cache-Control', CACHE_PUBLIC_MISS);
    return c.json(operator ? { error: 'not found', operator: { id: operator.id, slug: operator.slug, name: operator.name } } : { error: 'not found' }, 404);
  };

  // By short code (the public address; server#70). Not
  // shown (unknown, revoked, private, inactive, deleted): 404, naming the
  // operator of a known code while it has a public route. A code is
  // matched in lower case (a QR code or a typed link may be upper case).
  const publicCode = (c: Context, kind: 'routes' | 'stops'): Response => {
    const code = (c.req.param('code') ?? '').toLowerCase();
    if (!CODE.test(code)) return notFound(c, CACHE_PUBLIC_MISS);
    const ctx = hub.context();
    if (!ctx) return notReady(c);
    const { dir } = ctx;
    const row = kind === 'routes' ? dir.byCode('route', code) : dir.byCode('stop', code);
    const shown = row !== undefined && (kind === 'routes'
      ? dir.access.routeAccess(null, row.id) >= 1
      : dir.access.stopAccess(null, row.id, ctx.now) >= 1);
    if (!shown) return publicMiss(c, dir.codeOperator(code));
    const id = row.id;
    return answer(c, CACHE_PUBLIC, CACHE_PUBLIC_MISS, (cx) => (kind === 'routes' ? routeView(cx, visitor, id) : stopView(cx, visitor, id)));
  };

  live.get('/v1/public/routes/c/:code', (c) => publicCode(c, 'routes'));
  live.get('/v1/public/stops/c/:code', (c) => publicCode(c, 'stops'));

  // The short code of a readable link (server#71): the website forwards to
  // it, the rider app goes on with it. A 404 is the same for a name nobody
  // has, one that is off, waiting or taken back, and one of an operator
  // without a public route; for a name that works it names the operator,
  // whatever the slug.
  const readableLink = (c: Context, kind: 'route' | 'stop'): Response => {
    const name = c.req.param('name') ?? '';
    const slug = c.req.param('slug') ?? '';
    if (!isSlug(name) || !isSlug(slug)) return notFound(c, CACHE_PUBLIC_MISS);
    const ctx = hub.context();
    if (!ctx) return notReady(c);
    const { dir } = ctx;
    const client = clientIp(c);
    const ip = client === null ? null : ipKey(client);
    const now = Date.now();
    // Before the lookup: over the limit, a link that works answers 429 too.
    const wait = ip === null ? 0 : linkMisses.wait(ip, now);
    if (wait > 0) {
      c.header('Cache-Control', NO_STORE);
      c.header('Retry-After', String(wait));
      return c.json({ error: 'too many requests' }, 429);
    }
    const operator = dir.readableOperator(name);
    const found = operator && dir.byReadable(kind, operator.id, slug);
    const shown = found !== undefined && (kind === 'route'
      ? dir.access.routeAccess(null, found.id) >= 1
      : dir.access.stopAccess(null, found.id, ctx.now) >= 1);
    if (!shown) {
      if (ip !== null) linkMisses.take(ip, now);
      return publicMiss(c, operator);
    }
    c.header('Cache-Control', CACHE_PUBLIC_LINK);
    return c.json({ v: 1, kind, code: found.code });
  };
  live.get('/v1/public/links/routes/:name/:slug', (c) => readableLink(c, 'route'));
  live.get('/v1/public/links/stops/:name/:slug', (c) => readableLink(c, 'stop'));

  // Shapes of a shown imported route (server#174): the area files have none,
  // so the rider app draws joined and followed imported routes from here.
  // Office routes' shapes are not in the timetable file: 404.
  // Those of a restricted feed only signed in (server#217): anyone gets the
  // same 404 as for an unknown route.
  const shapesView = (ctx: ViewContext, viewer: Viewer, raw: string): object | null => {
    const id = idOf(ctx, 'route', raw);
    if (id === undefined || ctx.dir.access.routeAccess(viewer.uid, id) < 1) return null;
    const shapes = ctx.dir.routeShapes(id);
    const route = ctx.dir.routes.get(id);
    if (shapes === undefined || route === undefined || (route.restricted === true && viewer.uid === null)) return null;
    return { routeId: id, ...(route.ref === undefined ? {} : { ref: route.ref }), shapes };
  };
  live.get('/v1/public/shapes/routes/:route', (c) => {
    const raw = c.req.param('route');
    if (!isIdOrRef(raw)) return notFound(c, CACHE_PUBLIC_MISS);
    return answer(c, CACHE_SHAPES, CACHE_PUBLIC_MISS, (ctx) => shapesView(ctx, visitor, raw));
  });
  live.get('/v1/live/shapes/routes/:route', (c) => {
    const raw = c.req.param('route');
    if (!isIdOrRef(raw)) return notFound(c, NO_STORE);
    const wait = shapesLimiter.take(c.get('claims').sub, Date.now());
    if (wait > 0) {
      c.header('Cache-Control', NO_STORE);
      c.header('Retry-After', String(wait));
      return c.json({ error: 'too many requests' }, 429);
    }
    return answer(c, CACHE_MEMBER_SHAPES, NO_STORE, (ctx) => shapesView(ctx, viewerOf(c), raw));
  });

  // Scans of printed sheets: the public page posts the `src` of its link
  // once per page load. Always 204 (also for unknown sheets, over the limit
  // and before the live data has loaded), so the answer reveals nothing; the body is JSON, also when sent
  // as text/plain (navigator.sendBeacon, no CORS preflight).
  const scans = deps.scans;
  if (scans) {
    const ignored = (c: Context): Response => {
      c.header('Cache-Control', NO_STORE);
      return c.body(null, 204);
    };
    live.post('/v1/public/scans', bodyLimit({ maxSize: 1024, onError: ignored }), async (c) => {
      const ctx = hub.context();
      if (!ctx) return ignored(c);
      let src: unknown = null;
      try {
        src = (JSON.parse(await c.req.text()) as { src?: unknown } | null)?.src ?? null;
      } catch {
        // not JSON: ignored
      }
      if (typeof src === 'string') {
        const ip = clientIp(c);
        scans.count(ctx.dir, src, ip, ctx.now);
      }
      return ignored(c);
    });
  }

  app.route('/', live);
}
