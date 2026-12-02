/**
 * Area files for the rider app's offline search (server#95, docs/area-files.md):
 *
 * - `GET /v1/public/areas`: the catalogue (5 minutes, ETag)
 * - `GET /v1/public/areas/:id/:version.json`: one area's file, gzip,
 *   immutable (current and previous version; others answer 404)
 *
 * Anyone, no token, no query parameters: nothing in a request depends on the
 * rider. Answered from memory (src/areas/service.ts).
 */
import { gunzipSync } from 'node:zlib';
import type { Context } from 'hono';
import type { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { AreaFiles } from '../areas/service.ts';

export const CACHE_CATALOGUE = 'public, max-age=300, s-maxage=300';
export const CACHE_AREA_FILE = 'public, max-age=31536000, s-maxage=31536000, immutable';
const CACHE_AREA_MISS = 'public, max-age=60, s-maxage=60';

const AREA_ID = /^jp-\d{2}$/;
const FILE = /^([0-9a-f]{16})\.json$/;

function matches(c: Context, etag: string): boolean {
  const header = c.req.header('If-None-Match');
  return !!header && header.split(',').some((t) => t.trim().replace(/^W\//, '') === etag);
}

function acceptsGzip(c: Context): boolean {
  return /\bgzip\b/i.test(c.req.header('Accept-Encoding') ?? '');
}

export function registerAreaRoutes(app: Hono, areas: AreaFiles): void {
  app.use('/v1/public/areas', cors({ origin: '*', allowMethods: ['GET'], maxAge: 600 }));
  app.use('/v1/public/areas/*', cors({ origin: '*', allowMethods: ['GET'], maxAge: 600 }));

  const notReady = (c: Context): Response => {
    c.header('Cache-Control', 'no-store');
    c.header('Retry-After', '5');
    return c.json({ error: 'not ready' }, 503);
  };

  app.get('/v1/public/areas', (c) => {
    const catalogue = areas.catalogue();
    if (!catalogue) return notReady(c);
    c.header('Cache-Control', CACHE_CATALOGUE);
    c.header('ETag', catalogue.etag);
    c.header('Vary', 'Accept-Encoding');
    if (matches(c, catalogue.etag)) return c.body(null, 304);
    c.header('Content-Type', 'application/json; charset=utf-8');
    if (!acceptsGzip(c)) return c.body(catalogue.json, 200);
    c.header('Content-Encoding', 'gzip');
    return c.body(new Uint8Array(catalogue.gzip), 200);
  });

  app.get('/v1/public/areas/:id/:file', (c) => {
    if (!areas.loaded) return notReady(c);
    const id = c.req.param('id');
    const version = FILE.exec(c.req.param('file'))?.[1];
    const file = AREA_ID.test(id) && version ? areas.file(id, version) : null;
    if (!file) {
      c.header('Cache-Control', CACHE_AREA_MISS);
      return c.json({ error: 'not found' }, 404);
    }
    const etag = `"${file.version}"`;
    c.header('Cache-Control', CACHE_AREA_FILE);
    c.header('ETag', etag);
    c.header('Vary', 'Accept-Encoding');
    if (matches(c, etag)) return c.body(null, 304);
    c.header('Content-Type', 'application/json; charset=utf-8');
    if (!acceptsGzip(c)) return c.body(new Uint8Array(gunzipSync(file.gzip)), 200);
    c.header('Content-Encoding', 'gzip');
    return c.body(new Uint8Array(file.gzip), 200);
  });
}
