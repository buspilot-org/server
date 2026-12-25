/**
 * Moves riders to a route's next edition (editions.ts, server#498), with
 * every daily check, before follows are ended (follows.ts):
 *
 * - A follow of chosen routes gets the later editions of each route that stop
 *   at its stop added while both are in the feed, so it doesn't fall silent
 *   on the first morning. An edition that is over, or left the feed, is taken
 *   off once a later one is there. No notice: for the rider nothing changed.
 * - A joined public route the same way.
 * - A follow of one departure has one trip, so it moves when that trip is
 *   over or left: to the same stops, start, time at the stop and weekdays, in
 *   the same route or a later edition.
 *
 * Postgres applies it (private.move_ref_follows).
 */
import { FeedEditions, MAX_GAP_DAYS, dayOf, editionAfterLeaving, firstAlone } from './editions.ts';
import type { FeedView, RefFollow } from './follows.ts';
import { gtfsIdOf, refOf } from './refs.ts';

/** As the database allows (limit routes_per_follow). */
export const MAX_ROUTES_PER_FOLLOW = 50;

/** One follow to move, as private.move_ref_follows takes it. */
export interface FollowMove {
  id: string;
  add_routes?: string[];
  drop_routes?: string[];
  from_trip?: string;
  to_trip?: string;
}

/** A joined route that goes on in later editions; `drop`: it is over or left itself. */
export interface JoinedMove {
  route_ref: string;
  add_routes: string[];
  drop: boolean;
}

/** A feed in one timetable file: its lookups and its editions. */
export interface FeedState { view: FeedView; editions: FeedEditions }

/** Days since 1970 in Japan (UTC+9, no daylight saving), as service days are counted. */
const JST_MS = 9 * 3600_000;
const dayInJapan = (at: Date): number => Math.floor((at.getTime() + JST_MS) / 86_400_000);

/**
 * What to move among the feed's follows and joined routes. `old` is the
 * previous file, needed only for what left; without it, nothing that left is
 * moved. Also returns the follows and joined routes as they are afterwards.
 */
export function planMoves(follows: readonly RefFollow[], joined: readonly string[], key: string, now: FeedState, old: FeedState | null, at: Date): {
  moves: FollowMove[];
  joinedMoves: JoinedMove[];
  follows: RefFollow[];
  joined: string[];
} {
  const today = dayInJapan(at);
  const known = new Map<string, { later: string[]; done: boolean }>();
  /** The route's later editions in the new file, and whether the route itself is over or left. */
  const goesOn = (ref: string): { later: string[]; done: boolean } => {
    const cached = known.get(ref);
    if (cached) return cached;
    const id = gtfsIdOf(ref, key);
    let out = { later: [] as string[], done: false };
    if (id !== null) {
      if (now.editions.has(id)) {
        const e = now.editions.route(id);
        // Yesterday's buses can still run after midnight.
        out = { later: now.editions.later(id).map((x) => refOf(key, x.gtfsId)), done: e !== null && e.last < today - 1 };
      } else if (old) {
        const n = editionAfterLeaving(id, old.editions, now.editions);
        out = { later: n ? [n, ...now.editions.later(n.gtfsId)].map((x) => refOf(key, x.gtfsId)) : [], done: true };
      }
    }
    known.set(ref, out);
    return out;
  };

  const moves: FollowMove[] = [];
  const after = follows.map((f): RefFollow => {
    if (f.scope === 'routes') {
      const stop = now.view.stop(f.stopRef);
      if (stop === null) return f;
      const stopsThere = (ref: string): boolean => {
        const r = now.view.route(ref);
        return r !== null && now.view.routeServesStop(r.id, stop.id);
      };
      const has = new Set(f.routeRefs);
      const add = new Set<string>();
      const drop = new Set<string>();
      for (const ref of f.routeRefs) {
        const { later, done } = goesOn(ref);
        const there = later.filter(stopsThere);
        for (const r of there) if (!has.has(r)) add.add(r);
        if (done && there.length > 0) drop.add(ref);
      }
      // An edition already over is not added only to be taken off again.
      const over = (r: string): boolean => {
        const next = goesOn(r);
        return next.done && next.later.some(stopsThere);
      };
      for (const r of [...add]) if (over(r)) add.delete(r);
      // What takes the place of a route taken off comes first; there is always room for it.
      const instead = new Set([...drop].flatMap((ref) => goesOn(ref).later.filter(stopsThere).find((r) => !over(r)) ?? []));
      const kept = f.routeRefs.filter((r) => !drop.has(r));
      // With very many routes, those that fit; the rest with a later check, when others are over.
      const added = [...add].sort((a, b) => Number(instead.has(b)) - Number(instead.has(a)) || startOf(a) - startOf(b))
        .slice(0, Math.max(MAX_ROUTES_PER_FOLLOW - kept.length, 0));
      const routeRefs = [...kept, ...added];
      if (routeRefs.length === 0 || (added.length === 0 && drop.size === 0)) return f;
      moves.push({ id: f.id, add_routes: added, drop_routes: [...drop] });
      return { ...f, routeRefs };
    }
    if (f.scope === 'trip' && f.tripRef !== null) {
      const to = nextTrip(f, f.tripRef);
      if (to === null) return f;
      moves.push({ id: f.id, from_trip: f.tripRef, to_trip: to });
      return { ...f, tripRef: to };
    }
    return f;
  });

  function startOf(ref: string): number {
    const id = gtfsIdOf(ref, key);
    return (id === null ? null : now.editions.route(id))?.first ?? Infinity;
  }

  function nextTrip(f: RefFollow, tripRef: string): string | null {
    const id = gtfsIdOf(tripRef, key);
    if (id === null || now.view.stop(f.stopRef) === null) return null;
    const left = now.view.trip(tripRef) === null;
    const from = left ? old : now;
    const trip = from?.editions.trip(id) ?? null;
    if (!from || trip === null) return null;
    const timeAt = (v: FeedView, pattern: number): number | null => {
      const s = v.stop(f.stopRef);
      return s ? v.arrivalAt(pattern, s.id) : null;
    };
    const arrival = timeAt(from.view, trip.pattern);
    if (arrival === null) return null;
    const onDay = f.onDate ? dayOf(f.onDate) : null;
    if (!left) {
      // A follow for one day ends with its day; any other once the last bus was at the stop.
      if (onDay !== null || (trip.last * 86_400 + trip.start + arrival) * 1000 - JST_MS >= at.getTime()) return null;
    }
    const routeRef = refOf(key, trip.route);
    const routes = [...(now.view.route(routeRef) ? [routeRef] : []), ...goesOn(routeRef).later];
    const candidates = routes.flatMap((r) => now.editions.tripsOfRoute(gtfsIdOf(r, key) ?? ''))
      .filter((t) => t.departure === trip.departure && timeAt(now.view, t.pattern) === arrival
        && t.first - trip.last <= MAX_GAP_DAYS
        && (left ? old?.view.trip(refOf(key, t.gtfsId)) === null || t.first > trip.last : t.first > trip.last)
        && (onDay === null ? t.last >= today - 1 : now.editions.tripRunsOn(t.gtfsId, onDay)));
    const to = firstAlone(trip.gtfsId, candidates);
    return to ? refOf(key, to.gtfsId) : null;
  }

  const joinedMoves: JoinedMove[] = [];
  const joinedAfter = new Set<string>();
  for (const ref of joined) {
    const { later, done } = goesOn(ref);
    const add = later.filter((r) => !goesOn(r).done || goesOn(r).later.length === 0);
    const drop = done && add.length > 0;
    if (add.length > 0) joinedMoves.push({ route_ref: ref, add_routes: add, drop });
    if (!drop) joinedAfter.add(ref);
    for (const r of add) joinedAfter.add(r);
  }
  return { moves, joinedMoves, follows: after, joined: [...joinedAfter] };
}
