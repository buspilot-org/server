/**
 * Follows by ref at publish (server#174, step 3b). Once an imported feed's
 * rows are gone from Postgres (server#175), no row delete ends the follows
 * of a stop, route or trip that left the feed. Before a build is published,
 * the follows by ref of each feed in it are checked against the new build,
 * as the row triggers do (end_follows_of_deleted, reconcile_follows):
 *
 * - the stop left: the follow ends (stop_removed), with a stop nearby;
 * - a followed trip left (trip_removed), or no longer stops there
 *   (trip_skips_stop, with a stop nearby);
 * - a chosen route left or no longer stops there: the follow is narrowed
 *   (route_removed), or ends if none is left (routes_gone);
 * - a joined public route that left is left.
 *
 * Names and trip times come from the previous build (the new one lacks what
 * left); the stop nearby (same feed, within 400 m, served by a route) from
 * the new one. Postgres applies it (private.end_ref_follows). A feed missing
 * from the new build is not checked: it may be back in the next.
 */
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type postgres from 'postgres';
import type { Logger } from './log.ts';
import { errorMessage } from './log.ts';
import { gtfsIdOf, refOf } from './refs.ts';
import type { Storage } from './storage.ts';

/** Within this distance a stop is offered instead of one that left (as nearby_followable_stop). */
export const NEARBY_METRES = 400;

type I18n = Record<string, string>;

export interface RefFollow {
  id: string;
  scope: 'stop' | 'routes' | 'trip';
  stopRef: string;
  tripRef: string | null;
  routeRefs: string[];
}

/** One follow to end or narrow, as private.end_ref_follows takes it. */
export interface FollowChange {
  id: string;
  reason: 'stop_removed' | 'trip_removed' | 'trip_skips_stop' | 'route_removed';
  route_refs?: string[];
  stop_name?: I18n | null;
  route_names?: Record<string, I18n | null>;
  trip_start_time?: number | null;
  trip_stop_time?: number | null;
  nearby_stop_ref?: string | null;
  nearby_stop_name?: I18n | null;
}

interface StopRow { id: number; gtfs_id: string; name: string; lat: number; lon: number }

const parse = (name: string | null | undefined): I18n | null => (name ? (JSON.parse(name) as I18n) : null);

/** One feed of a timetable file (a feed's own file or a merged build). */
export class FeedView {
  readonly feed: number | null;
  readonly #db: DatabaseSync;
  readonly #key: string;

  constructor(db: DatabaseSync, feedKey: string) {
    this.#db = db;
    this.#key = feedKey;
    this.feed = (db.prepare('select id from feed where key = ?').get(feedKey) as { id: number } | undefined)?.id ?? null;
  }

  stop(ref: string): StopRow | null {
    const id = gtfsIdOf(ref, this.#key);
    if (id === null || this.feed === null) return null;
    return (this.#db.prepare('select id, gtfs_id, name, lat, lon from stop where feed = ? and gtfs_id = ?').get(this.feed, id) as StopRow | undefined) ?? null;
  }

  route(ref: string): { id: number; name: I18n | null } | null {
    const id = gtfsIdOf(ref, this.#key);
    if (id === null || this.feed === null) return null;
    const r = this.#db.prepare('select id, name from route where feed = ? and gtfs_id = ?').get(this.feed, id) as { id: number; name: string } | undefined;
    return r ? { id: r.id, name: parse(r.name) } : null;
  }

  trip(ref: string): { id: number; pattern: number; startTime: number } | null {
    const id = gtfsIdOf(ref, this.#key);
    if (id === null || this.feed === null) return null;
    const t = this.#db.prepare('select id, pattern, start_time from trip where feed = ? and gtfs_id = ?').get(this.feed, id) as
      { id: number; pattern: number; start_time: number } | undefined;
    return t ? { id: t.id, pattern: t.pattern, startTime: t.start_time } : null;
  }

  /** The first arrival of the pattern at the stop (seconds after the trip's start), or null. */
  arrivalAt(pattern: number, stop: number): number | null {
    const r = this.#db.prepare('select min(arrival) as a from pattern_stop where pattern = ? and stop = ?').get(pattern, stop) as { a: number | null };
    return r.a;
  }

  routeServesStop(route: number, stop: number): boolean {
    return this.#db.prepare(`
      select 1 from pattern p join pattern_stop ps on ps.pattern = p.id
       where p.route = ? and ps.stop = ? limit 1`).get(route, stop) !== undefined;
  }

  /** The closest other stop of the feed within NEARBY_METRES of the point that a route serves. */
  nearby(lat: number, lon: number, notGtfsId: string): { ref: string; name: I18n | null } | null {
    if (this.feed === null) return null;
    const dLat = NEARBY_METRES / 111_320;
    const dLon = NEARBY_METRES / (111_320 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01));
    const rows = this.#db.prepare(`
      select s.gtfs_id, s.name, s.lat, s.lon from stop_rtree t join stop s on s.id = t.id
       where t.min_lon <= ? and t.max_lon >= ? and t.min_lat <= ? and t.max_lat >= ?
         and s.feed = ? and s.gtfs_id <> ?
         and exists (select 1 from pattern_stop ps where ps.stop = s.id)`)
      .all(lon + dLon, lon - dLon, lat + dLat, lat - dLat, this.feed, notGtfsId) as { gtfs_id: string; name: string; lat: number; lon: number }[];
    let best: { gtfs_id: string; name: string; d: number } | null = null;
    for (const r of rows) {
      const d = metres(lat, lon, r.lat, r.lon);
      if (d <= NEARBY_METRES && (best === null || d < best.d || (d === best.d && r.gtfs_id < best.gtfs_id))) best = { gtfs_id: r.gtfs_id, name: r.name, d };
    }
    return best ? { ref: refOf(this.#key, best.gtfs_id), name: parse(best.name) } : null;
  }
}

/** Great-circle distance in metres. */
export function metres(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const rad = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * rad) / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(((lon2 - lon1) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * What to end or narrow among a feed's follows by ref (`follows`), and the
 * joined routes by ref (`joined`) that left, checked against `now` (the new
 * build); names from `old` (the previous one) where it has them.
 */
export function followChanges(follows: readonly RefFollow[], joined: readonly string[], now: FeedView, old: FeedView | null): {
  changes: FollowChange[];
  goneRouteRefs: string[];
} {
  const changes: FollowChange[] = [];
  const stopName = (ref: string): I18n | null => parse((old?.stop(ref) ?? now.stop(ref))?.name);
  const routeNames = (refs: readonly string[]): Record<string, I18n | null> =>
    Object.fromEntries(refs.map((r) => [r, (old?.route(r) ?? now.route(r))?.name ?? null]));
  const nearbyOf = (ref: string): { nearby_stop_ref: string | null; nearby_stop_name: I18n | null } => {
    const at = now.stop(ref) ?? old?.stop(ref) ?? null;
    const n = at ? now.nearby(at.lat, at.lon, at.gtfs_id) : null;
    return { nearby_stop_ref: n?.ref ?? null, nearby_stop_name: n?.name ?? null };
  };
  /** The trip's start and its time at the stop, from the build that has both. */
  const tripTimes = (tripRef: string, stopRef: string): { trip_start_time: number | null; trip_stop_time: number | null } => {
    for (const v of [old, now]) {
      const t = v?.trip(tripRef);
      const s = v?.stop(stopRef);
      if (v && t) {
        const at = s ? v.arrivalAt(t.pattern, s.id) : null;
        return { trip_start_time: t.startTime, trip_stop_time: at === null ? null : t.startTime + at };
      }
    }
    return { trip_start_time: null, trip_stop_time: null };
  };

  for (const f of follows) {
    const stop = now.stop(f.stopRef);
    if (stop === null) {
      changes.push({
        id: f.id, reason: 'stop_removed', stop_name: stopName(f.stopRef), route_names: routeNames(f.routeRefs),
        ...(f.tripRef === null ? {} : tripTimes(f.tripRef, f.stopRef)), ...nearbyOf(f.stopRef),
      });
      continue;
    }
    if (f.scope === 'trip' && f.tripRef !== null) {
      const trip = now.trip(f.tripRef);
      if (trip === null) {
        changes.push({ id: f.id, reason: 'trip_removed', stop_name: stopName(f.stopRef), ...tripTimes(f.tripRef, f.stopRef) });
      } else if (now.arrivalAt(trip.pattern, stop.id) === null) {
        changes.push({
          id: f.id, reason: 'trip_skips_stop', stop_name: stopName(f.stopRef), ...tripTimes(f.tripRef, f.stopRef), ...nearbyOf(f.stopRef),
        });
      }
      continue;
    }
    if (f.scope === 'routes') {
      const left = f.routeRefs.filter((r) => {
        const route = now.route(r);
        return route === null || !now.routeServesStop(route.id, stop.id);
      });
      if (left.length > 0) {
        changes.push({
          id: f.id, reason: 'route_removed', route_refs: left, stop_name: stopName(f.stopRef), route_names: routeNames(f.routeRefs),
          ...nearbyOf(f.stopRef),
        });
      }
    }
  }
  return { changes, goneRouteRefs: joined.filter((r) => now.route(r) === null) };
}

export interface EndFollowsDeps {
  sql: postgres.Sql;
  storage: Storage;
  log: Logger;
}

/**
 * Ends or narrows the follows by ref of each feed of the new build
 * (`newPath`, opened read-only), with names from the feeds' previous files
 * (`oldFiles`, bucket keys by feed key). A feed that fails is logged and
 * skipped: its follows are checked again at the next build.
 */
export async function endRefFollows(deps: EndFollowsDeps, newPath: string, feedKeys: readonly string[], oldFiles: ReadonlyMap<string, string>, work: string): Promise<void> {
  const db = new DatabaseSync(newPath, { readOnly: true });
  try {
    for (const key of feedKeys) {
      try {
        await endFollowsOfFeed(deps, db, key, oldFiles.get(key) ?? null, work);
      } catch (err) {
        deps.log.warn('follows by ref not checked', { feed_key: key, error: errorMessage(err) });
      }
    }
  } finally {
    db.close();
  }
}

async function endFollowsOfFeed(deps: EndFollowsDeps, db: DatabaseSync, key: string, oldFile: string | null, work: string): Promise<void> {
  const { sql } = deps;
  const follows = (await sql<{ id: string; scope: RefFollow['scope']; stop_ref: string; trip_ref: string | null; route_refs: string[] }[]>`
    select s.id, s.scope, s.stop_ref, s.trip_ref,
           coalesce(array_agg(sr.route_ref order by sr.route_ref) filter (where sr.route_ref is not null), '{}') as route_refs
      from public.subscription s
      left join public.subscription_route sr on sr.subscription_id = s.id
     where s.feed_key = ${key} and s.stop_id is null and s.trip_instance_id is null
     group by s.id
     order by s.id`).map((r) => ({ id: r.id, scope: r.scope, stopRef: r.stop_ref, tripRef: r.trip_ref, routeRefs: r.route_refs }));
  const joined = (await sql<{ route_ref: string }[]>`
    select distinct route_ref from public.public_route_member
     where feed_key = ${key} and route_id is null and route_ref is not null order by route_ref`).map((r) => r.route_ref);
  if (follows.length === 0 && joined.length === 0) return;

  const now = new FeedView(db, key);
  let found = followChanges(follows, joined, now, null);
  if (found.changes.length === 0 && found.goneRouteRefs.length === 0) return;
  // The previous file only for the names of what left.
  const body = oldFile === null ? null : await deps.storage.get(oldFile);
  let old: DatabaseSync | null = null;
  try {
    if (body) {
      const path = join(work, `previous-${key}.sqlite`);
      await writeFile(path, body);
      old = new DatabaseSync(path, { readOnly: true });
      found = followChanges(follows, joined, now, new FeedView(old, key));
    }
    const [r] = await sql<{ ended: number; narrowed: number; left_routes: number }[]>`
      select * from private.end_ref_follows(${key}, ${sql.json(found.changes)}, ${found.goneRouteRefs}::text[])`;
    deps.log.info('follows by ref ended at publish', { feed_key: key, ...r });
  } finally {
    old?.close();
  }
}
