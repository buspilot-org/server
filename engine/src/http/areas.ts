/**
 * Area files for the rider app's offline search (server#95, docs/area-files.md):
 *
 * - `GET /v1/public/areas`: the catalogue (5 minutes, ETag)
 * - `GET /v1/public/areas/:id/:version.json`: one area's file, gzip,
 *   immutable (the current version, and replaced ones for 11 minutes; others answer 404)
 *
 * Anyone, no token, no query parameters: nothing in a request depends on the
 * rider. The catalogue is answered from memory, files from the data folder
 * (src/timetables/areas.ts; built by the gtfs service, server#173).
 */
import { promisify } from 'node:util';
import { gunzip as gunzipCb } from 'node:zlib';
import type { Context } from 'hono';
import type { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { AreaFiles } from '../timetables/areas.ts';

export const CACHE_CATALOGUE = 'public, max-age=300, s-maxage=300';
export const CACHE_AREA_FILE = 'public, max-age=31536000, s-maxage=31536000, immutable';
const CACHE_AREA_MISS = 'public, max-age=60, s-maxage=60';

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

export function registerAreaRoutes(app: Hono, areas: AreaFiles): void {
  app.use('/v1/public/areas', cors({ origin: '*', allowMethods: ['GET'], maxAge: 600 }));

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
    if (!acceptsGzip(c.req.header('Accept-Encoding'))) return c.body(catalogue.json, 200);
    c.header('Content-Encoding', 'gzip');
    return c.body(new Uint8Array(catalogue.gzip), 200);
  });

  app.get('/v1/public/areas/:id/:file', async (c) => {
    if (!areas.loaded) return notReady(c);
    const id = c.req.param('id');
    const version = FILE.exec(c.req.param('file'))?.[1];
    const file = AREA_ID.test(id) && version ? await areas.file(id, version) : null;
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
    // Rare (apps and the edge send Accept-Encoding: gzip); off the main thread.
    if (!acceptsGzip(c.req.header('Accept-Encoding'))) return c.body(new Uint8Array(await gunzip(file.gzip)), 200);
    c.header('Content-Encoding', 'gzip');
    return c.body(new Uint8Array(file.gzip), 200);
  });
}
