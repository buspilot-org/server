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
 * First, riders move on to a route's or trip's next edition where a feed
 * gives each timetable edition ids of its own (moves.ts, server#498); that
 * also runs on days without a new build (continueRefFollows).
 *
 * Names and trip times come from the previous build (the new one lacks what
 * left); the stop nearby (same feed, within 400 m, served by a route) from
 * the new one. Postgres applies it (private.end_ref_follows). A feed missing
 * from the new build is not checked: it may be back in the next. A feed
 * where most followed stops left at once is held (a broken file, not a
 * timetable change): logged, and checked again with the next run.
 *
 * What left is known only from the earlier file. So for a feed that was not
 * checked to the end (an error, held, missing from the build), the manifest
 * keeps the files its follows are still to be checked against (`unchecked`),
 * and each run checks it again until it is done (server#506).
 */
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import type postgres from 'postgres';
import type { HeldLock } from './lock.ts';
import { ImportLockLost } from './lock.ts';
import type { Logger } from './log.ts';
import { FeedEditions, editionAfterLeaving } from './editions.ts';
import { errorMessage } from './log.ts';
import type { FeedState, FollowMove, JoinedMove } from './moves.ts';
import { planMoves } from './moves.ts';
import { gtfsIdOf, refOf } from './refs.ts';
import type { Storage } from './storage.ts';

/** Within this distance a stop is offered instead of one that left (as nearby_followable_stop). */
export const NEARBY_METRES = 400;

/** A pause before the feeds that failed are tried once more, for a short trouble with the database. */
const RETRY_MS = 2000;

/** More than this share of a feed's followed stops leaving at once holds the feed's endings… */
export const HOLD_SHARE = 0.5;
/** …when at least this many followed stops left. */
export const HOLD_MIN_STOPS = 3;

type I18n = Record<string, string>;

export interface RefFollow {
  id: string;
  scope: 'stop' | 'routes' | 'trip';
  stopRef: string;
  tripRef: string | null;
  routeRefs: string[];
  /** A follow for one day only. */
  onDate?: string | null;
  /** A follow for some weekdays only (bit 0 Monday). */
  weekdays?: number | null;
  mutedUntil?: Date | null;
  /** To tell which follows are of one phone (moves.ts). */
  deviceId?: string;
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
  readonly #key: string;
  readonly #q: Record<'stop' | 'route' | 'trip' | 'arrival' | 'serves' | 'near', StatementSync>;

  constructor(db: DatabaseSync, feedKey: string) {
    this.#key = feedKey;
    this.feed = (db.prepare('select id from feed where key = ?').get(feedKey) as { id: number } | undefined)?.id ?? null;
    this.#q = {
      stop: db.prepare('select id, gtfs_id, name, lat, lon from stop where feed = ? and gtfs_id = ?'),
      route: db.prepare('select id, name from route where feed = ? and gtfs_id = ?'),
      trip: db.prepare('select id, pattern, start_time from trip where feed = ? and gtfs_id = ?'),
      arrival: db.prepare('select min(arrival) as a from pattern_stop where pattern = ? and stop = ?'),
      serves: db.prepare('select 1 from pattern p join pattern_stop ps on ps.pattern = p.id where p.route = ? and ps.stop = ? limit 1'),
      near: db.prepare(`
        select s.gtfs_id, s.name, s.lat, s.lon from stop_rtree t join stop s on s.id = t.id
         where t.min_lon <= ? and t.max_lon >= ? and t.min_lat <= ? and t.max_lat >= ?
           and s.feed = ? and s.gtfs_id <> ?
           and exists (select 1 from pattern_stop ps where ps.stop = s.id)`),
    };
  }

  stop(ref: string): StopRow | null {
    const id = gtfsIdOf(ref, this.#key);
    if (id === null || this.feed === null) return null;
    return (this.#q.stop.get(this.feed, id) as StopRow | undefined) ?? null;
  }

  route(ref: string): { id: number; name: I18n | null } | null {
    const id = gtfsIdOf(ref, this.#key);
    if (id === null || this.feed === null) return null;
    const r = this.#q.route.get(this.feed, id) as { id: number; name: string } | undefined;
    return r ? { id: r.id, name: parse(r.name) } : null;
  }

  trip(ref: string): { id: number; pattern: number; startTime: number } | null {
    const id = gtfsIdOf(ref, this.#key);
    if (id === null || this.feed === null) return null;
    const t = this.#q.trip.get(this.feed, id) as
      { id: number; pattern: number; start_time: number } | undefined;
    return t ? { id: t.id, pattern: t.pattern, startTime: t.start_time } : null;
  }

  /** The first arrival of the pattern at the stop (seconds after the trip's start), or null. */
  arrivalAt(pattern: number, stop: number): number | null {
    const r = this.#q.arrival.get(pattern, stop) as { a: number | null };
    return r.a;
  }

  routeServesStop(route: number, stop: number): boolean {
    return this.#q.serves.get(route, stop) !== undefined;
  }

  /** The closest other stop of the feed within NEARBY_METRES of the point that a route serves. */
  nearby(lat: number, lon: number, notGtfsId: string): { ref: string; name: I18n | null } | null {
    if (this.feed === null) return null;
    const dLat = NEARBY_METRES / 111_320;
    const dLon = NEARBY_METRES / (111_320 * Math.max(Math.cos((lat * Math.PI) / 180), 0.01));
    const rows = this.#q.near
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
 * build); names from `old` (the earlier files, the newest first) where they
 * have them.
 */
export function followChanges(follows: readonly RefFollow[], joined: readonly string[], now: FeedView, old: readonly FeedView[]): {
  changes: FollowChange[];
  goneRouteRefs: string[];
} {
  const changes: FollowChange[] = [];
  /** The first answer among the earlier files. */
  const before = <T>(ask: (v: FeedView) => T | null): T | null => {
    for (const v of old) {
      const found = ask(v);
      if (found !== null) return found;
    }
    return null;
  };
  const stopName = (ref: string): I18n | null => parse((before((v) => v.stop(ref)) ?? now.stop(ref))?.name);
  const routeNames = (refs: readonly string[]): Record<string, I18n | null> =>
    Object.fromEntries(refs.map((r) => [r, (before((v) => v.route(r)) ?? now.route(r))?.name ?? null]));
  const nearbyOf = (ref: string): { nearby_stop_ref: string | null; nearby_stop_name: I18n | null } => {
    const at = now.stop(ref) ?? before((v) => v.stop(ref));
    const n = at ? now.nearby(at.lat, at.lon, at.gtfs_id) : null;
    return { nearby_stop_ref: n?.ref ?? null, nearby_stop_name: n?.name ?? null };
  };
  /** The trip's start and its time at the stop, from the build that has both. */
  const tripTimes = (tripRef: string, stopRef: string): { trip_start_time: number | null; trip_stop_time: number | null } => {
    for (const v of [...old, now]) {
      const t = v.trip(tripRef);
      const s = v.stop(stopRef);
      if (t) {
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

/**
 * Whether so many of the feed's followed stops are missing from the new build
 * (more than HOLD_SHARE, at least HOLD_MIN_STOPS) that the file is more
 * likely broken than the timetable changed; null if not.
 */
export function holdReason(follows: readonly RefFollow[], now: FeedView): { followed: number; left: number } | null {
  const stops = [...new Set(follows.map((f) => f.stopRef))];
  const left = stops.filter((s) => now.stop(s) === null).length;
  return left >= HOLD_MIN_STOPS && left > stops.length * HOLD_SHARE ? { followed: stops.length, left } : null;
}

export interface EndFollowsDeps {
  sql: postgres.Sql;
  storage: Storage;
  log: Logger;
  now?: () => Date;
  /** The run's import lock (server#400), asked for before follows move on a day without a new build. */
  lock?: HeldLock;
}

/**
 * Ends or narrows the follows by ref of each feed of the new build
 * (`newPath`, opened read-only), with names from the feeds' earlier files
 * (`oldFiles`, bucket keys by feed key, the newest first). A feed that fails
 * is logged and tried once more after the others. Returns the feeds not
 * checked to the end: failed again, or held.
 */
export async function endRefFollows(deps: EndFollowsDeps, newPath: string, feedKeys: readonly string[], oldFiles: ReadonlyMap<string, readonly string[]>, work: string): Promise<Set<string>> {
  const unchecked = new Set<string>();
  const db = new DatabaseSync(newPath, { readOnly: true });
  try {
    let todo = feedKeys;
    for (const last of [false, true]) {
      const failed: string[] = [];
      for (const key of todo) {
        try {
          const result = await endFollowsOfFeed(deps, db, key, oldFiles.get(key) ?? [], work);
          if (result === 'held') unchecked.add(key);
          if (result === 'failed') failed.push(key);
        } catch (err) {
          if (err instanceof ImportLockLost) throw err;
          deps.log.warn('follows by ref not checked', { feed_key: key, error: errorMessage(err) });
          failed.push(key);
        }
      }
      if (last) for (const key of failed) unchecked.add(key);
      if (failed.length === 0) break;
      todo = failed;
      if (!last) await setTimeout(RETRY_MS);
    }
  } finally {
    db.close();
  }
  return unchecked;
}

/**
 * Moves the follows by ref of each feed (`feeds`: key and the bucket key of
 * its file) to the next editions, on a day without a new build: an edition
 * can end, and a follow can be made, long after the build that has the next
 * one. Ends nothing, except in a feed still to be checked against earlier
 * files (`unchecked`, by feed key, the newest first): that is done now. A feed
 * that fails is logged and tried again next time. Returns the feeds of
 * `unchecked` that are checked now.
 */
export async function continueRefFollows(
  deps: EndFollowsDeps, feeds: readonly { key: string; file: string }[], unchecked: ReadonlyMap<string, readonly string[]>, work: string,
): Promise<Set<string>> {
  const checked = new Set<string>();
  for (const { key, file } of feeds) {
    const earlier = unchecked.get(key);
    let db: DatabaseSync | null = null;
    try {
      const { follows, joined } = await followsOfFeed(deps.sql, key);
      if (!earlier && joined.length === 0 && !follows.some((f) => f.scope !== 'stop')) continue;
      if (earlier && joined.length === 0 && follows.length === 0) {
        checked.add(key);
        continue;
      }
      const path = join(work, `current-${key}.sqlite`);
      if (!(await deps.storage.getToFile(file, path))) throw new Error(`${file} is missing`);
      db = new DatabaseSync(path, { readOnly: true });
      if (earlier) {
        if (await endFollowsOfFeed(deps, db, key, earlier, work) === 'done') checked.add(key);
        continue;
      }
      const now = stateOf(db, key);
      if (now === null || holdReason(follows, now.view)) continue;
      const plan = planMoves(follows, joined, key, now, [], (deps.now ?? (() => new Date()))());
      if (plan.moves.length === 0 && plan.joinedMoves.length === 0) continue;
      await applyChanges(deps, key, plan, { changes: [], goneRouteRefs: [] });
    } catch (err) {
      if (err instanceof ImportLockLost) throw err;
      deps.log.warn('follows by ref not moved to the next edition', { feed_key: key, error: errorMessage(err) });
    } finally {
      db?.close();
    }
  }
  return checked;
}

async function followsOfFeed(sql: postgres.Sql, key: string): Promise<{ follows: RefFollow[]; joined: string[] }> {
  const follows = (await sql<{ id: string; scope: RefFollow['scope']; stop_ref: string; trip_ref: string | null; on_date: string | null; weekdays: number | null; muted_until: Date | null; device_id: string; route_refs: string[] }[]>`
    select s.id, s.scope, s.stop_ref, s.trip_ref, s.on_date::text as on_date, s.weekdays, s.muted_until, s.device_id,
           coalesce(array_agg(sr.route_ref order by sr.route_ref) filter (where sr.route_ref is not null), '{}') as route_refs
      from public.subscription s
      left join public.subscription_route sr on sr.subscription_id = s.id
     where s.feed_key = ${key} and s.stop_id is null and s.trip_instance_id is null
     group by s.id
     order by s.id`).map((r) => ({
    id: r.id, scope: r.scope, stopRef: r.stop_ref, tripRef: r.trip_ref, routeRefs: r.route_refs, onDate: r.on_date, weekdays: r.weekdays, mutedUntil: r.muted_until, deviceId: r.device_id,
  }));
  const joined = (await sql<{ route_ref: string }[]>`
    select distinct route_ref from public.public_route_member
     where feed_key = ${key} and route_id is null and route_ref is not null order by route_ref`).map((r) => r.route_ref);
  return { follows, joined };
}

function stateOf(db: DatabaseSync, key: string): FeedState | null {
  const view = new FeedView(db, key);
  return view.feed === null ? null : { view, editions: new FeedEditions(db, view.feed) };
}

/** `failed`: some follows could not be moved; `held`: nothing done. */
async function endFollowsOfFeed(deps: EndFollowsDeps, db: DatabaseSync, key: string, oldFiles: readonly string[], work: string): Promise<'done' | 'failed' | 'held'> {
  const { follows, joined } = await followsOfFeed(deps.sql, key);
  if (follows.length === 0 && joined.length === 0) return 'done';

  const now = stateOf(db, key);
  if (now === null) return 'done';
  const at = (deps.now ?? (() => new Date()))();
  const check = (old: readonly FeedState[]) => {
    const plan = planMoves(follows, joined, key, now, old, at);
    return { plan, found: followChanges(plan.follows, plan.joined, now.view, old.map((o) => o.view)) };
  };
  let { plan, found } = check([]);
  const nothingLeft = found.changes.length === 0 && found.goneRouteRefs.length === 0;
  if (nothingLeft && plan.moves.length === 0 && plan.joinedMoves.length === 0) return 'done';
  const held = holdReason(follows, now.view);
  if (held) {
    deps.log.warn('follows by ref held: most followed stops left the feed at once', { feed_key: key, ...held });
    return 'held';
  }
  if (nothingLeft) return await applyChanges(deps, key, plan, found) ? 'done' : 'failed';
  // The earlier files for what left: its names, and where it goes on.
  const opened: DatabaseSync[] = [];
  try {
    for (const [i, file] of oldFiles.entries()) {
      const path = join(work, `previous-${key}-${String(i)}.sqlite`);
      if (await deps.storage.getToFile(file, path)) opened.push(new DatabaseSync(path, { readOnly: true }));
    }
    if (opened.length > 0) ({ plan, found } = check(opened.flatMap((d) => stateOf(d, key) ?? [])));
    return await applyChanges(deps, key, plan, found) ? 'done' : 'failed';
  } finally {
    for (const d of opened) d.close();
  }
}

/** Moves first, then ends: a follow that moved is judged by what it follows now. False if some could not be moved. */
async function applyChanges(
  deps: EndFollowsDeps, key: string,
  plan: { moves: FollowMove[]; joinedMoves: JoinedMove[] },
  found: { changes: FollowChange[]; goneRouteRefs: string[] },
): Promise<boolean> {
  const moves = plan.moves.length > 0 || plan.joinedMoves.length > 0;
  const ends = found.changes.length > 0 || found.goneRouteRefs.length > 0;
  if (!moves && !ends) return true;
  await deps.lock?.confirm();
  const [moved, ended] = await deps.sql.begin(async (sql) => [
    moves ? (await sql<{ moved: number; joined: number; failed: number }[]>`
      select * from private.move_ref_follows(${key}, ${sql.json(plan.moves)}, ${sql.json(plan.joinedMoves)})`)[0] : undefined,
    ends ? (await sql<{ ended: number; narrowed: number; left_routes: number }[]>`
      select * from private.end_ref_follows(${key}, ${sql.json(found.changes)}, ${found.goneRouteRefs}::text[])`)[0] : undefined,
  ] as const);
  if (moved && moved.moved + moved.joined > 0) deps.log.info('follows by ref moved to the next edition', { feed_key: key, moved: moved.moved, joined: moved.joined });
  if (moved && moved.failed > 0) deps.log.warn('some follows by ref not moved to the next edition', { feed_key: key, failed: moved.failed });
  if (ended) deps.log.info('follows by ref ended at publish', { feed_key: key, ...ended });
  return (moved?.failed ?? 0) === 0;
}

/**
 * Leads the codes of routes that left the feed with its new file to their
 * next editions (server#498), so a shared link or printed code goes on.
 */
export async function forwardRouteCodes(sql: postgres.Sql, key: string, newPath: string, oldPath: string): Promise<number> {
  const db = new DatabaseSync(newPath, { readOnly: true });
  let old: DatabaseSync | null = null;
  try {
    old = new DatabaseSync(oldPath, { readOnly: true });
    const now = stateOf(db, key);
    const before = stateOf(old, key);
    if (now === null || before === null) return 0;
    const moves = before.editions.ids().filter((id) => !now.editions.has(id)).flatMap((id) => {
      const n = editionAfterLeaving(id, before.editions, now.editions);
      return n ? [{ from: refOf(key, id), to: refOf(key, n.gtfsId) }] : [];
    });
    if (moves.length === 0) return 0;
    const [r] = await sql<{ n: number }[]>`select private.forward_route_codes(${key}, ${sql.json(moves)}) as n`;
    return r?.n ?? 0;
  } finally {
    old?.close();
    db.close();
  }
}
