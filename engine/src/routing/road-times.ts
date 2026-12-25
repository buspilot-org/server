/**
 * Drive times by road for the legs of a live trip without planned times
 * (server#124; internal concept routing.md). Valhalla knows an empty road;
 * two corrections make its times fit a bus:
 *
 * - **Roads:** every time is multiplied by a factor for the kind of road
 *   (expressway or not), measured on recorded drives.
 * - **Pace:** how the bus has driven over the last minutes, compared with
 *   that, for the next part of its way. Never faster than the empty road.
 *
 * Each leg is routed once, stop to stop, with and without toll roads, and the
 * bus is placed on the line it drives. Only when it has left every line is
 * the way routed again, from the bus; until the answer is there the last time
 * counts down, so that no alert goes out on a sudden straight line.
 *
 * Nothing here waits: a route not known yet is asked for, and the caller goes
 * on with the straight line (null).
 */
import type { LegTimes } from '../core/itinerary.ts';
import type { ItineraryStop } from '../core/types.ts';
import type { LocalPlane, LonLat, XY } from '../geo/plane.ts';
import { Polyline, distance } from '../geo/plane.ts';
import type { RouteAnswer, RouteSource } from './client.ts';
import type { RoadRoute } from './valhalla.ts';
import { round } from './valhalla.ts';

export interface RoadFactors {
  /** Time on ordinary roads = Valhalla's × this. */
  ordinary: number;
  /** Time on expressways = Valhalla's × this. */
  expressway: number;
  /** The pace of the last this many seconds counts… */
  paceWindowS: number;
  /** …against this many seconds at the expected pace: more = slower to change its mind. */
  paceWeightS: number;
  /** …for this many seconds of driving ahead; beyond it, the usual pace. */
  paceAheadS: number;
  /** Standing in one go counts for at most this long (s): a rest stop says nothing about the road. */
  maxStandS: number;
}

export const roadFactors: RoadFactors = { ordinary: 1.3, expressway: 1.1, paceWindowS: 600, paceWeightS: 600, paceAheadS: 1200, maxStandS: 120 };

/** The bus is on a line within this distance of it (m)… */
const ON_LINE_M = 75;
/** …and has left it after this many fixes farther off. */
const LEAVE_FIXES = 3;
/** Searched behind its last place on the line (m), and ahead: this, plus the time since at this speed. */
const BEHIND_M = 150;
const AHEAD_M = 500;
const AHEAD_MPS = 35;
/** Routes from the bus: at most one in this time (s). */
const REROUTE_EVERY_S = 60;
/** Slower than this part of the expected speed is standing. */
const STANDING = 0.1;
/** While a new route is awaited, the bus is no faster than this in a straight line (m/s). */
const HOLD_MPS = 60 / 3.6;
/** Stop-to-stop routes kept, and for how long (ms). */
const MAX_LEGS = 1000;
const LEG_KEPT_MS = 24 * 3600 * 1000;
/** After a failure, a leg is asked for again after this long (ms). */
const RETRY_MS = 60_000;

/** A route in an operator's plane, with the times a bus needs. */
class Road {
  readonly line: Polyline;
  readonly #empty: readonly number[];
  readonly #expected: readonly number[];

  constructor(route: RoadRoute, plane: LocalPlane, f: RoadFactors) {
    this.line = new Polyline(route.points.map((p) => plane.toXY(p)));
    this.#empty = route.emptyS;
    this.#expected = route.emptyS.map((s, i) => {
      const x = route.expresswayS[i] ?? 0;
      return (s - x) * f.ordinary + x * f.expressway;
    });
  }

  #at(times: readonly number[], m: number): number {
    const cum = this.line.cum;
    let lo = 0;
    let hi = cum.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if ((cum[mid] ?? 0) <= m) lo = mid;
      else hi = mid;
    }
    const [m0, m1, t0, t1] = [cum[lo] ?? 0, cum[hi] ?? 0, times[lo] ?? 0, times[hi] ?? 0];
    return m1 > m0 ? t0 + (t1 - t0) * Math.min(1, Math.max(0, (m - m0) / (m1 - m0))) : t1;
  }

  /** Seconds to the end from `m`: on an empty road, and as expected. */
  left(m: number): { empty: number; expected: number } {
    return {
      empty: (this.#empty[this.#empty.length - 1] ?? 0) - this.#at(this.#empty, m),
      expected: (this.#expected[this.#expected.length - 1] ?? 0) - this.#at(this.#expected, m),
    };
  }

  expectedAt(m: number): number {
    return this.#at(this.#expected, m);
  }
}

interface KnownLeg {
  routes: readonly RoadRoute[];
  /** Asked for now. */
  asking: boolean;
  /** Ask again from then on (ms). */
  until: number;
}

/** The routes between places, for all trips, and the counters of /healthz. */
export class RoadTimes {
  readonly #source: RouteSource;
  readonly #now: () => number;
  readonly factors: RoadFactors;
  readonly #legs = new Map<string, KnownLeg>();
  readonly #trips = new Map<string, TripRoads>();
  /** Arrival times worked out with a route, and with the straight line because there was none. */
  readonly metrics = { usedRoad: 0, usedStraightLine: 0 };

  constructor(source: RouteSource, opts: { nowMs?: () => number; factors?: Partial<RoadFactors> } = {}) {
    this.#source = source;
    this.#now = opts.nowMs ?? Date.now;
    this.factors = { ...roadFactors, ...opts.factors };
  }

  /** The drive times of one trip; what is known of its drive is kept until forget(). */
  trip(id: string, plane: LocalPlane): TripRoads {
    let t = this.#trips.get(id);
    // Every reload of the cache makes a new plane, nearly always the same one.
    if (t?.plane.origin.lon !== plane.origin.lon || t.plane.origin.lat !== plane.origin.lat) {
      t = new TripRoads(this, plane);
      this.#trips.set(id, t);
    }
    return t;
  }

  /** Drops the trips that are over, and legs not used since they grew old. */
  keepOnly(running: (id: string) => boolean): void {
    const now = this.#now();
    for (const [k, l] of this.#legs) if (!l.asking && l.until > 0 && now > l.until + LEG_KEPT_MS) this.#legs.delete(k);
    for (const id of this.#trips.keys()) if (!running(id)) this.#trips.delete(id);
  }

  /** The routes from one stop to the next, or null while they are not known (they are asked for). */
  leg(from: LonLat, to: LonLat): readonly RoadRoute[] | null {
    const key = [from.lon, from.lat, to.lon, to.lat].map(round).join(' ');
    const now = this.#now();
    const known = this.#legs.get(key);
    if (known && (known.asking || now < known.until)) {
      // The leg used longest ago is dropped first.
      this.#legs.delete(key);
      this.#legs.set(key, known);
      return known.routes.length > 0 ? known.routes : null;
    }
    const leg: KnownLeg = { routes: known?.routes ?? [], asking: true, until: 0 };
    this.#legs.delete(key);
    this.#legs.set(key, leg);
    for (const k of this.#legs.keys()) {
      if (this.#legs.size <= MAX_LEGS) break;
      this.#legs.delete(k);
    }
    void this.ask(from, to).then((routes) => {
      leg.asking = false;
      // Not asked: that cost nothing, so the next position may ask.
      leg.until = routes === 'notAsked' ? 0 : this.#now() + (routes === 'failed' ? RETRY_MS : LEG_KEPT_MS);
      if (typeof routes !== 'string') leg.routes = routes;
    });
    return leg.routes.length > 0 ? leg.routes : null;
  }

  /** Asks ahead for the legs of a trip without planned times, so that they are known when it sets off. */
  prepare(stops: readonly ItineraryStop[]): void {
    // Never at the cost of legs in use.
    if (this.#legs.size + stops.length > MAX_LEGS) return;
    stops.forEach((to, i) => {
      const from = stops[i - 1];
      if (from && ((from.plannedDeparture ?? from.plannedArrival) === null || to.plannedArrival === null)) this.leg(from, to);
    });
  }

  /** The route, and the one avoiding tolls if it has any; [] if there is none. */
  async ask(from: LonLat, to: LonLat): Promise<readonly RoadRoute[] | 'failed' | 'notAsked'> {
    const usual: RouteAnswer = await this.#source.route(from, to, { avoidTolls: false });
    if (usual.kind === 'none') return [];
    if (usual.kind !== 'route') return usual.kind;
    if (!usual.route.hasToll) return [usual.route];
    const free = await this.#source.route(from, to, { avoidTolls: true });
    return free.kind === 'route' ? [usual.route, free.route] : [usual.route];
  }
}

/** A line the bus may be on. */
interface Track {
  road: Road;
  m: number;
  /** Fixes in a row off it. */
  away: number;
  /** When it was last on it (s). */
  at: number;
  /** How far the place asked for is from the line's start (m): a car park or a forecourt beside the road. */
  startsOff: number;
  /** Routed from the bus, not from the stop before. */
  fromBus: boolean;
}

/** One trip's way to its next stop. */
export class TripRoads implements LegTimes {
  readonly plane: LocalPlane;
  readonly #all: RoadTimes;
  /** The leg the bus is on: from the last stop reached to the next. */
  #legKey = '';
  /** The lines it may be on, also those it has left: it may come back. */
  #tracks: Track[] = [];
  #current: Track | null = null;
  /** The last time by road (s) and when it was worked out. */
  #known: { left: number; at: number } | null = null;
  #askedAt = -Infinity;
  /** The last route from the bus did not come: the straight line, until one does. */
  #noAnswer = false;
  #lastAt = -Infinity;
  /** Time driven, and what was expected for it, since the trip started (s), at each fix of the last minutes. */
  #driven: { at: number; took: number; expected: number }[] = [];
  #stoodS = 0;
  readonly #roads = new WeakMap<RoadRoute, Road>();

  constructor(all: RoadTimes, plane: LocalPlane) {
    this.#all = all;
    this.plane = plane;
  }

  between(from: ItineraryStop, to: ItineraryStop): number | null {
    const route = this.#all.leg(from, to)?.[0];
    if (!route) return this.#count(null);
    return this.#count(this.#road(route).left(0).expected);
  }

  toNext(from: ItineraryStop | undefined, to: ItineraryStop, xy: XY, now: Date): number | null {
    const at = now.getTime() / 1000;
    const key = [from?.sequence, from?.lon, from?.lat, to.sequence, to.lon, to.lat].join(' ');
    if (key !== this.#legKey) {
      this.#legKey = key;
      this.#tracks = [];
      this.#current = null;
      this.#known = null;
      this.#askedAt = -Infinity;
      this.#noAnswer = false;
    }
    // Each fix counts once; while it is on no line, any call may find one.
    if (at > this.#lastAt || (at === this.#lastAt && this.#current === null)) this.#follow(from, to, xy, at);
    const on = this.#current;
    if (on) {
      const left = on.road.left(on.m);
      const near = Math.min(left.expected, this.#all.factors.paceAheadS);
      this.#known = { left: Math.max(left.empty, near * this.#pace() + (left.expected - near)), at };
      return this.#count(this.#known.left);
    }
    if (this.#known === null || this.#noAnswer) return this.#count(null);
    return this.#count(Math.max(this.#known.left - (at - this.#known.at), distance(xy, to.point) / HOLD_MPS));
  }

  #count(s: number | null): number | null {
    if (s === null) this.#all.metrics.usedStraightLine++;
    else this.#all.metrics.usedRoad++;
    return s;
  }

  #road(route: RoadRoute): Road {
    let r = this.#roads.get(route);
    if (!r) {
      r = new Road(route, this.plane, this.#all.factors);
      this.#roads.set(route, r);
    }
    return r;
  }

  #track(route: RoadRoute, from: XY, at: number, fromBus: boolean): Track {
    const road = this.#road(route);
    return { road, m: 0, away: 0, at, startsOff: distance(from, road.line.pointAt(0)), fromBus };
  }

  /** Places a new fix on the lines, and asks for new ones when the bus has left them all. */
  #follow(from: ItineraryStop | undefined, to: ItineraryStop, xy: XY, at: number): void {
    const again = at === this.#lastAt;
    this.#lastAt = at;
    const was = this.#current;
    const before = was && { at: was.at, expected: was.road.expectedAt(was.m) };
    if (!again) for (const t of this.#tracks) this.#place(t, xy, at);
    if (from !== undefined && !this.#tracks.some((t) => !t.fromBus)) {
      for (const r of this.#all.leg(from, to) ?? []) {
        const t = this.#track(r, from.point, at, false);
        // The first pass: after a restart the bus is somewhere along the line, else at its start.
        const m = this.#atStart(t, xy) ? 0 : t.road.line.candidates(xy, 0, t.road.line.length, ON_LINE_M)[0]?.m;
        if (m === undefined) t.away = LEAVE_FIXES;
        else t.m = m;
        this.#tracks.push(t);
      }
    }
    // The line it was on stays, while it may be on it; then any other it is on.
    const maybe = was !== null && was.away < LEAVE_FIXES ? was : null;
    this.#current = (maybe?.away === 0 ? maybe : this.#tracks.find((t) => t.away === 0)) ?? maybe;
    // Compared on one line only, and only from one place on it to the next.
    if (was && before && was === this.#current && was.away === 0 && at > before.at) this.#drove(at, at - before.at, was.road.expectedAt(was.m) - before.expected);
    const waits = from !== undefined && this.#tracks.length === 0;
    if (this.#current === null && !waits) this.#reroute(to, xy, at);
  }

  #atStart(t: Track, xy: XY): boolean {
    return t.m <= ON_LINE_M && distance(xy, t.road.line.pointAt(0)) <= t.startsOff + ON_LINE_M;
  }

  #place(t: Track, xy: XY, at: number): void {
    const p = t.road.line.nearest(xy, t.m - BEHIND_M, t.m + AHEAD_M + (at - t.at) * AHEAD_MPS);
    if (p !== null && p.distance <= ON_LINE_M) t.m = Math.max(t.m, p.m);
    else if (!this.#atStart(t, xy)) {
      t.away++;
      return;
    }
    t.away = 0;
    t.at = at;
  }

  #drove(at: number, took: number, expected: number): void {
    const { maxStandS, paceWindowS } = this.#all.factors;
    this.#stoodS = expected < took * STANDING ? this.#stoodS + took : 0;
    // A rest stop, seen as many fixes in one place or as one long gap.
    const counted = Math.min(Math.max(0, took - Math.max(0, this.#stoodS - maxStandS)), expected + maxStandS);
    const last = this.#driven[this.#driven.length - 1] ?? { at: at - took, took: 0, expected: 0 };
    if (this.#driven.length === 0) this.#driven.push(last);
    this.#driven.push({ at, took: last.took + counted, expected: last.expected + expected });
    while ((this.#driven[1]?.at ?? Infinity) <= at - paceWindowS) this.#driven.shift();
  }

  /** How much longer than expected the bus has taken lately: 1 = as expected. */
  #pace(): number {
    const first = this.#driven[0];
    const last = this.#driven[this.#driven.length - 1];
    if (!first || !last) return 1;
    const w = this.#all.factors.paceWeightS;
    return (w + last.took - first.took) / (w + last.expected - first.expected);
  }

  #reroute(to: ItineraryStop, xy: XY, at: number): void {
    if (at - this.#askedAt < REROUTE_EVERY_S) return;
    this.#askedAt = at;
    const key = this.#legKey;
    void this.#all.ask(this.plane.toLonLat(xy), to).then((routes) => {
      // The bus has reached the stop meanwhile.
      if (key !== this.#legKey) return;
      this.#noAnswer = typeof routes === 'string' || routes.length === 0;
      if (typeof routes === 'string' || routes.length === 0) return;
      this.#tracks = [...this.#tracks.filter((t) => !t.fromBus), ...routes.map((r) => this.#track(r, xy, at, true))];
      if (this.#current?.fromBus !== false) this.#current = this.#tracks.find((t) => t.fromBus) ?? null;
    });
  }
}
