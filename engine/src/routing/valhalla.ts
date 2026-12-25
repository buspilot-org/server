/**
 * Valhalla's /route: what is asked and how the answer is read (server#124).
 * An answer that makes no sense is no route: the straight line is better
 * than a wrong road.
 */
import type { LonLat } from '../geo/plane.ts';
import { LocalPlane, distance } from '../geo/plane.ts';

/** A route as the engine keeps it. */
export interface RoadRoute {
  points: readonly LonLat[];
  /** Valhalla's time on the empty road from the start to each point (s). */
  emptyS: readonly number[];
  /** The part of it on expressways (s), to each point. */
  expresswayS: readonly number[];
  hasToll: boolean;
}

/** The line must begin and end this near to the places asked for (m): farther, and it is another place. */
const MAX_SNAP_M = 300;
/** The way between the line's end and the stop (m/s). */
const LAST_METRES_MPS = 5;
/** No route may be faster on average (km/h)… */
const MAX_AVERAGE_KMH = 110;
/** …or slower, plus SLOW_START_S… */
const MIN_AVERAGE_KMH = 5;
const SLOW_START_S = 600;
/** …or this much longer than the straight line, plus MAX_DETOUR_M. */
const MAX_DETOUR = 8;
const MAX_DETOUR_M = 20_000;
/** The length of Japan has fewer. */
const MAX_POINTS = 30_000;

export function routeRequest(from: LonLat, to: LonLat, avoidTolls: boolean): object {
  const place = (p: LonLat): LonLat => ({ lon: round(p.lon), lat: round(p.lat) });
  return {
    locations: [place(from), place(to)],
    costing: 'auto',
    // use_tolls 0, not exclude_tolls: that finds nothing where a toll road is the only way.
    costing_options: { auto: { use_ferry: 0, ...(avoidTolls ? { use_tolls: 0 } : {}) } },
    // The parts of the route with their times, without texts.
    directions_type: 'maneuvers',
    units: 'kilometers',
  };
}

/** About a metre. */
export const round = (deg: number): number => Math.round(deg * 1e5) / 1e5;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : NaN);

/** The route in the answer, or null if there is none or it makes no sense. */
export function readRoute(body: unknown, from: LonLat, to: LonLat): RoadRoute | null {
  const trip = (body as { trip?: { legs?: unknown[]; summary?: Record<string, unknown> } } | null)?.trip;
  const leg = trip?.legs?.[0] as { shape?: unknown; maneuvers?: unknown } | undefined;
  if (trip?.legs?.length !== 1 || typeof leg?.shape !== 'string' || !Array.isArray(leg.maneuvers) || trip.summary?.has_ferry === true) return null;
  const points = decodePolyline6(leg.shape);
  if (points === null || points.length < 2 || points.length > MAX_POINTS) return null;
  const plane = new LocalPlane(from);
  const xy = points.map((p) => plane.toXY(p));
  const step = xy.map((p, i) => distance(p, xy[i - 1] ?? p));
  const lengthM = step.reduce((a, b) => a + b, 0);
  const first = xy[0];
  const last = xy[xy.length - 1];
  const goal = plane.toXY(to);
  if (first === undefined || last === undefined || distance(first, { x: 0, y: 0 }) > MAX_SNAP_M || distance(last, goal) > MAX_SNAP_M) return null;

  const emptyS = [0];
  const expresswayS = [0];
  let at = 0;
  for (const raw of leg.maneuvers as (Record<string, unknown> | null)[]) {
    if (raw === null) return null;
    const [begin, end, time] = [num(raw.begin_shape_index), num(raw.end_shape_index), num(raw.time)];
    if (begin !== at || !Number.isInteger(end) || end < begin || end >= points.length || !(time >= 0)) return null;
    let part = 0;
    for (let i = begin + 1; i <= end; i++) part += step[i] ?? 0;
    for (let i = begin + 1; i <= end; i++) {
      const s = part > 0 ? (time * (step[i] ?? 0)) / part : time / (end - begin);
      emptyS.push((emptyS[i - 1] ?? 0) + s);
      expresswayS.push((expresswayS[i - 1] ?? 0) + (raw.highway === true ? s : 0));
    }
    at = end;
  }
  if (emptyS.length !== points.length) return null;
  const total = emptyS[emptyS.length - 1] ?? 0;
  const straightM = distance({ x: 0, y: 0 }, goal);
  if (lengthM > 0 && !(total > 0)) return null;
  if (total > SLOW_START_S + lengthM / (MIN_AVERAGE_KMH / 3.6)) return null;
  if (total > 0 && lengthM / total > MAX_AVERAGE_KMH / 3.6) return null;
  if (lengthM > straightM * MAX_DETOUR + MAX_DETOUR_M) return null;
  const restM = distance(last, goal);
  if (restM > 1) {
    points.push(to);
    emptyS.push(total + restM / LAST_METRES_MPS);
    expresswayS.push(expresswayS[expresswayS.length - 1] ?? 0);
  }
  return { points, emptyS, expresswayS, hasToll: trip.summary?.has_toll === true };
}

/** Google's polyline encoding with six decimals; null if it is broken. */
export function decodePolyline6(s: string): LonLat[] | null {
  const out: LonLat[] = [];
  let i = 0;
  let lat = 0;
  let lon = 0;
  const next = (): number => {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = s.charCodeAt(i++) - 63;
      if (!(b >= 0 && b < 64) || shift > 30) return NaN;
      result |= (b & 0x1f) << shift;
      shift += 5;
      if (b < 0x20) return result & 1 ? ~(result >> 1) : result >> 1;
    }
  };
  while (i < s.length) {
    lat += next();
    lon += next();
    if (!(Math.abs(lat) <= 90e6 && Math.abs(lon) <= 180e6)) return null;
    out.push({ lon: lon / 1e6, lat: lat / 1e6 });
  }
  return out;
}
