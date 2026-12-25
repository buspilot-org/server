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
 * the way routed again, from the bus.
 *
 * Nothing here waits: a route not known yet is asked for, and the caller goes
 * on with the straight line (null).
 */
import type { LegTimes } from '../core/itinerary.ts';
import type { ItineraryStop } from '../core/types.ts';
import type { LocalPlane, LonLat, XY } from '../geo/plane.ts';
import { Polyline } from '../geo/plane.ts';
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
/** Routes from the bus: at most one in this time (s)… */
const REROUTE_EVERY_S = 60;
/** …and this many a trip. */
const MAX_REROUTES = 30;
/** Moving by less than this in a line's time (s) is standing. */
const STANDING_S = 1;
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

  /** Drops the trips that are over. */
  keepOnly(running: (id: string) => boolean): void {
    for (const id of this.#trips.keys()) if (!running(id)) this.#trips.delete(id);
  }

  /** The routes from one stop to the next, or null while they are not known (they are asked for). */
  leg(from: LonLat, to: LonLat): readonly RoadRoute[] | null {
    const key = [from.lon, from.lat, to.lon, to.lat].map(round).join(' ');
    const now = this.#now();
    const known = this.#legs.get(key);
    if (known && (known.asking || now < known.until)) return known.routes.length > 0 ? known.routes : null;
    const leg: KnownLeg = { routes: known?.routes ?? [], asking: true, until: 0 };
    this.#legs.delete(key);
    this.#legs.set(key, leg);
    for (const k of this.#legs.keys()) {
      if (this.#legs.size <= MAX_LEGS) break;
      this.#legs.delete(k);
    }
    void this.ask(from, to).then((routes) => {
      leg.asking = false;
      leg.until = this.#now() + (routes === null ? RETRY_MS : LEG_KEPT_MS);
      if (routes !== null) leg.routes = routes;
    });
    return leg.routes.length > 0 ? leg.routes : null;
  }

  /** The route, and the one avoiding tolls if it has any; [] if there is none, null if the service gave no answer. */
  async ask(from: LonLat, to: LonLat): Promise<readonly RoadRoute[] | null> {
    const usual: RouteAnswer = await this.#source.route(from, to, { avoidTolls: false });
    if (usual.kind === 'failed') return null;
    if (usual.kind === 'none') return [];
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
}

/** One trip's way to its next stop. */
export class TripRoads implements LegTimes {
  readonly plane: LocalPlane;
  readonly #all: RoadTimes;
  /** The leg the bus is on: from the last stop reached to the next. */
  #legKey = '';
  /** The lines it may be on, the one it is on first; null: not known yet. */
  #tracks: Track[] | null = null;
  /** The lines are routed from the bus, not from the stop before. */
  #fromBus = false;
  #reroutes = 0;
  #reroutedAt = -Infinity;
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
      this.#tracks = null;
      this.#fromBus = false;
      this.#reroutedAt = -Infinity;
    }
    // Each fix counts once; while no line is known, any call may find it there.
    if (at > this.#lastAt || (at === this.#lastAt && this.#tracks === null)) this.#follow(from, to, xy, at);
    const on = this.#tracks?.[0];
    if (!on) return this.#count(null);
    const left = on.road.left(on.m);
    const near = Math.min(left.expected, this.#all.factors.paceAheadS);
    return this.#count(Math.max(left.empty, near * this.#pace() + (left.expected - near)));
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

  /** Places a new fix on the lines, and asks for new ones when the bus has left them all. */
  #follow(from: ItineraryStop | undefined, to: ItineraryStop, xy: XY, at: number): void {
    const sinceS = at - this.#lastAt;
    this.#lastAt = at;
    if (this.#tracks === null && !this.#fromBus && from !== undefined) {
      const routes = this.#all.leg(from, to);
      // Anywhere on the line: after a restart the bus is somewhere along it.
      if (routes) this.#tracks = routes.map((r) => ({ road: this.#road(r), m: 0, away: 0 }));
      if (routes) this.#place(xy, Infinity);
    } else if (this.#tracks !== null) {
      const was = this.#tracks[0];
      const before = was?.road.expectedAt(was.m) ?? 0;
      this.#place(xy, sinceS);
      const on = this.#tracks[0];
      // Compared on one line only, and only while it is on it.
      if (on !== undefined && on === was && on.away === 0) this.#drove(at, sinceS, on.road.expectedAt(on.m) - before);
    }
    if (this.#tracks?.length === 0 || (this.#tracks === null && from === undefined)) this.#reroute(to, xy, at);
  }

  #place(xy: XY, sinceS: number): void {
    if (this.#tracks === null) return;
    for (const t of this.#tracks) {
      const p = t.road.line.nearest(xy, t.m - BEHIND_M, t.m + AHEAD_M + sinceS * AHEAD_MPS);
      if (p === null || p.distance > ON_LINE_M) {
        t.away++;
        continue;
      }
      t.away = 0;
      t.m = Math.max(t.m, p.m);
    }
    const left = this.#tracks.filter((t) => t.away < LEAVE_FIXES);
    // The line it is on first; between two it may be on, the one before stays first.
    this.#tracks = [...left.filter((t) => t.away === 0), ...left.filter((t) => t.away > 0)];
  }

  #drove(at: number, took: number, expected: number): void {
    this.#stoodS = expected < STANDING_S ? this.#stoodS + took : 0;
    const counted = Math.max(0, took - Math.max(0, this.#stoodS - this.#all.factors.maxStandS));
    const last = this.#driven[this.#driven.length - 1] ?? { at: at - took, took: 0, expected: 0 };
    if (this.#driven.length === 0) this.#driven.push(last);
    this.#driven.push({ at, took: last.took + counted, expected: last.expected + expected });
    while ((this.#driven[1]?.at ?? Infinity) <= at - this.#all.factors.paceWindowS) this.#driven.shift();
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
    if (this.#reroutes >= MAX_REROUTES || at - this.#reroutedAt < REROUTE_EVERY_S) return;
    this.#reroutes++;
    this.#reroutedAt = at;
    this.#fromBus = true;
    const key = this.#legKey;
    void this.#all.ask(this.plane.toLonLat(xy), to).then((routes) => {
      // The bus has reached the stop meanwhile, or another answer came first.
      if (key !== this.#legKey || (this.#tracks?.length ?? 0) > 0) return;
      this.#tracks = routes === null || routes.length === 0 ? [] : routes.map((r) => ({ road: this.#road(r), m: 0, away: 0 }));
    });
  }
}
