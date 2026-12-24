/**
 * GTFS-Realtime for route search services (server#45), for anyone:
 *
 * - `GET /v1/public/gtfs-rt/:feedCode/:kind.pb`
 * - `GET /v1/public/gtfs-rt/:feedCode/:kind.json`: the same, to look at
 *
 * `:kind` is one of FEED_KINDS. Answered from memory; each file is built at
 * most every FEED_AGE_MS, and only when asked for. 404 without a published
 * static file.
 */
import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { cors } from 'hono/cors';
import type { FeedKind } from '../gtfs-rt/build.ts';
import { FEED_KINDS, buildRealtime } from '../gtfs-rt/build.ts';
import type { PublishedFeed, PublishedFeeds } from '../gtfs-rt/feeds.ts';
import type { FeedMessage } from '../gtfs-rt/proto.ts';
import { encodeFeed } from '../gtfs-rt/proto.ts';
import type { LiveHub } from '../live/hub.ts';

export interface GtfsRtDeps {
  hub: Pick<LiveHub, 'context' | 'fresh'>;
  feeds: Pick<PublishedFeeds, 'get' | 'pending' | 'posts' | 'fresh' | 'postsFresh'>;
}

const FEED_AGE_MS = 5_000;
const CACHE = 'public, max-age=5, s-maxage=5';
const CACHE_MISS = 'public, max-age=30, s-maxage=30';

interface Built { feed: PublishedFeed; at: number; message: FeedMessage; json?: string; pb: Buffer; tag: string }

export function registerGtfsRtRoutes(app: Hono, deps: GtfsRtDeps): void {
  const { hub, feeds } = deps;
  const built = new Map<string, Built>();

  const notFound = (c: Context): Response => {
    c.header('Cache-Control', CACHE_MISS);
    return c.json({ error: 'not found' }, 404);
  };

  app.use('/v1/public/gtfs-rt/*', cors({ origin: '*', allowMethods: ['GET'], maxAge: 600 }));
  app.get('/v1/public/gtfs-rt/:code/:file', (c) => {
    const [, name, format] = /^([a-z-]+)\.(pb|json)$/.exec(c.req.param('file')) ?? [];
    const kind: FeedKind | undefined = FEED_KINDS.find((k) => k === name);
    if (kind === undefined) return notFound(c);
    const ctx = hub.context();
    // Rather nothing than a bus that moved on, or a route that went private since.
    if (!ctx || !hub.fresh || !feeds.fresh || feeds.pending(c.req.param('code')) || (kind === 'alerts' && !feeds.postsFresh)) {
      c.header('Cache-Control', 'no-store');
      c.header('Retry-After', '30');
      return c.json({ error: 'temporarily unavailable' }, 503);
    }
    const feed = feeds.get(c.req.param('code'));
    const key = `${c.req.param('code')}/${kind}`;
    if (!feed) {
      built.delete(key);
      return notFound(c);
    }

    const now = ctx.now.getTime();
    let b = built.get(key);
    if (b?.feed !== feed || now - b.at >= FEED_AGE_MS || now < b.at) {
      const message = buildRealtime(ctx, feed, kind, kind === 'alerts' ? feeds.posts(feed.operatorId) : []);
      const pb = encodeFeed(message);
      b = { feed, at: now, message, pb, tag: createHash('sha1').update(pb).digest('base64url') };
      built.set(key, b);
    }
    const tag = `"${b.tag}-${String(format)}"`;
    c.header('Cache-Control', CACHE);
    c.header('ETag', tag);
    if (c.req.header('If-None-Match')?.split(',').some((t) => t.trim().replace(/^W\//, '') === tag)) return c.body(null, 304);
    if (format === 'json') {
      c.header('Content-Type', 'application/json');
      return c.body(b.json ??= JSON.stringify(b.message));
    }
    c.header('Content-Type', 'application/x-protobuf');
    return c.body(new Uint8Array(b.pb));
  });
}
