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
 *   a later edition of its route, or in the same route if both trip ids have
 *   a date (one without can come back, server#504).
 * - Where another follow of the device at the stop already has the later
 *   edition, or moves to it from one in between, the rider chose that one,
 *   with its settings: the edition is not added here too, or each bus would
 *   be announced twice (server#505). A follow with nothing else left goes,
 *   without a notice.
 *
 * Postgres applies it (private.move_ref_follows).
 */
import { FeedEditions, MAX_GAP_DAYS, closest, dayOf, editionAfterLeaving, firstAlone, isDated, weekdayBit } from './editions.ts';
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
  /** The follow goes, if another one of its device at its stop has one of these routes or trips, and it has no route or trip itself but `drop_routes` or `from_trip`. */
  covered_by?: string[];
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
 * What to move among the feed's follows and joined routes. `old` are its
 * earlier files, the newest first, needed only for what left; without one,
 * nothing that left is moved. Also returns the follows and joined routes as
 * they are afterwards.
 */
export function planMoves(follows: readonly RefFollow[], joined: readonly string[], key: string, now: FeedState, old: readonly FeedState[], at: Date): {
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
      } else {
        const before = old.find((o) => o.editions.has(id));
        const n = before ? editionAfterLeaving(id, before.editions, now.editions) : null;
        if (before) out = { later: n ? [n, ...now.editions.later(n.gtfsId)].map((x) => refOf(key, x.gtfsId)) : [], done: true };
      }
    }
    known.set(ref, out);
    return out;
  };

  const siblings = new Map<string, RefFollow[]>();
  for (const f of follows) {
    if (f.deviceId === undefined) continue;
    const of = `${f.deviceId} ${f.stopRef} ${f.scope}`;
    siblings.set(of, [...(siblings.get(of) ?? []), f]);
  }
  /** The first day of a route or trip, from the newest file that has it. */
  const firstDay = (ref: string, kind: 'route' | 'trip'): number | null => {
    const id = gtfsIdOf(ref, key);
    if (id === null) return null;
    for (const s of [now, ...old]) {
      const first = s.editions[kind](id)?.first;
      if (first !== undefined) return first;
    }
    return null;
  };
  const isLater = (a: string, b: string, kind: 'route' | 'trip'): boolean => (firstDay(a, kind) ?? -Infinity) > (firstDay(b, kind) ?? Infinity);
  /** The device's other follows of this kind at the stop that alert at least on the days this one does. */
  const covering = (f: RefFollow): RefFollow[] =>
    (siblings.get(`${String(f.deviceId)} ${f.stopRef} ${f.scope}`) ?? []).filter((s) => s !== f && covers(s, f, at));

  const moves: FollowMove[] = [];
  const after = follows.flatMap((f): RefFollow[] => {
    if (f.scope === 'routes') {
      const stop = now.view.stop(f.stopRef);
      if (stop === null) return [f];
      const stopsThere = (ref: string): boolean => {
        const r = now.view.route(ref);
        return r !== null && now.view.routeServesStop(r.id, stop.id);
      };
      const has = new Set(f.routeRefs);
      const others = covering(f);
      /** The later editions for this follow, up to the one another follow has; `covered`: there is one. */
      const forThis = (ref: string): { there: string[]; covered: boolean } => {
        const there = goesOn(ref).later.filter(stopsThere);
        // One that also has this edition was double before: left as the rider made it.
        const apart = others.filter((s) => !s.routeRefs.includes(ref));
        const theirs = there.findIndex((r) => !has.has(r)
          && apart.some((s) => s.routeRefs.some((x) => x === r || (isLater(x, ref, 'route') && goesOn(x).later.includes(r)))));
        return theirs < 0 ? { there, covered: false } : { there: there.slice(0, theirs), covered: true };
      };
      const add = new Set<string>();
      const drop = new Set<string>();
      for (const ref of f.routeRefs) {
        const { there, covered } = forThis(ref);
        for (const r of there) if (!has.has(r)) add.add(r);
        if (goesOn(ref).done && (there.length > 0 || covered)) drop.add(ref);
      }
      // An edition already over is not added only to be taken off again.
      const over = (r: string): boolean => {
        const next = goesOn(r);
        return next.done && next.later.some(stopsThere);
      };
      for (const r of [...add]) if (over(r)) add.delete(r);
      // What takes the place of a route taken off comes first; there is always room for it.
      const instead = new Set([...drop].flatMap((ref) => forThis(ref).there.find((r) => !over(r)) ?? []));
      const kept = f.routeRefs.filter((r) => !drop.has(r));
      // With very many routes, those that fit; the rest with a later check, when others are over.
      const added = [...add].sort((a, b) => Number(instead.has(b)) - Number(instead.has(a)) || startOf(a) - startOf(b))
        .slice(0, Math.max(MAX_ROUTES_PER_FOLLOW - kept.length, 0));
      const routeRefs = [...kept, ...added];
      if (added.length === 0 && drop.size === 0) return [f];
      if (routeRefs.length === 0) {
        moves.push({ id: f.id, drop_routes: [...drop], covered_by: [...new Set([...drop].flatMap((ref) => goesOn(ref).later.filter(stopsThere)))] });
        return [];
      }
      moves.push({ id: f.id, add_routes: added, drop_routes: [...drop] });
      return [{ ...f, routeRefs }];
    }
    if (f.scope === 'trip' && f.tripRef !== null) {
      const to = nextTrip(f, f.tripRef);
      if (to === null) return [f];
      const from = f.tripRef;
      if (covering(f).some((s) => s.tripRef !== null && (s.tripRef === to || (isLater(s.tripRef, from, 'trip') && nextTrip(s, s.tripRef) === to)))) {
        moves.push({ id: f.id, from_trip: from, covered_by: [to] });
        return [];
      }
      moves.push({ id: f.id, from_trip: f.tripRef, to_trip: to });
      return [{ ...f, tripRef: to }];
    }
    return [f];
  });

  function startOf(ref: string): number {
    const id = gtfsIdOf(ref, key);
    return (id === null ? null : now.editions.route(id))?.first ?? Infinity;
  }

  function nextTrip(f: RefFollow, tripRef: string): string | null {
    const id = gtfsIdOf(tripRef, key);
    if (id === null || now.view.stop(f.stopRef) === null) return null;
    const left = now.view.trip(tripRef) === null;
    const from = left ? old.find((o) => o.view.trip(tripRef) !== null) : now;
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
        && (t.first > trip.last || (left && from.view.trip(refOf(key, t.gtfsId)) === null))
        // In a later edition of the route, the ids may differ in more than the date.
        && (t.route !== trip.route || (isDated(trip.gtfsId) && isDated(t.gtfsId)))
        && (onDay === null ? t.last >= today - 1 : now.editions.tripRunsOn(t.gtfsId, onDay)));
    const to = firstAlone(closest(trip.gtfsId, candidates));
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
  // The follows that go last: by then the others have the editions they move to.
  moves.sort((a, b) => Number(a.covered_by !== undefined) - Number(b.covered_by !== undefined));
  return { moves, joinedMoves, follows: after, joined: [...joinedAfter] };
}

/** Whether `a` alerts at least on the days `b` does. */
function covers(a: RefFollow, b: RefFollow, at: Date): boolean {
  if (a.mutedUntil && a.mutedUntil > at) return false;
  if (a.onDate) return a.onDate === b.onDate;
  if (a.weekdays == null || a.weekdays === 127) return true;
  if (b.onDate) return (a.weekdays & weekdayBit(dayOf(b.onDate))) !== 0;
  return ((b.weekdays ?? 127) & ~a.weekdays) === 0;
}
