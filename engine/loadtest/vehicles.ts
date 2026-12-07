/**
 * Simulated buses for the load test: every seeded bus sends its position
 * every `everyS` seconds while on or near a trip (as the crew app does,
 * OsmAnd form to POST /v1/positions, one fix per request), once a minute in
 * between, along the shapes of today's trip instances. The path geometry is
 * the one of tools/demo-drive.ts.
 *
 * Unlike the demo drive, a bus leaves a finished trip as soon as it reaches
 * the last stop and waits at the first stop of its next trip (the seeded
 * trips follow each other closely), so every trip starts at its first stop.
 */
import type postgres from 'postgres';
import { buildPath, distAt, parseLineString, pointAt, type Path, type PlannedTrip } from '../tools/demo-drive.ts';
import type { Metrics } from './metrics.ts';
import { discard, sleep, type Slots } from './util.ts';

export interface Bus {
  deviceId: string;
  /** Sorted by start; replaced on a reload. */
  trips: PlannedTrip[];
}

/** Sending window around a trip (as the demo drive). */
export const BEFORE_S = 5 * 60;
export const AFTER_S = 2 * 60;
const IDLE_EVERY_S = 60;

/** Yesterday's to tomorrow's trips of the seeded buses, per device ID. */
export async function loadBuses(sql: postgres.Sql): Promise<Map<string, PlannedTrip[]>> {
  const rows = await sql<{
    instance_id: string; device_id: string; vehicle_name: string; start_epoch: string;
    shape_wkt: string; stops: { arrival: number; departure: number; dist: number | null }[] | null;
  }[]>`
    select ti.id as instance_id, v.traccar_device_id as device_id, v.name as vehicle_name,
           extract(epoch from (ti.service_date::timestamp at time zone o.timezone))::bigint + t.start_time as start_epoch,
           extensions.st_astext(sh.geom::extensions.geometry) as shape_wkt,
           (select json_agg(json_build_object('arrival', ps.arrival_offset, 'departure', ps.departure_offset,
                                              'dist', ps.dist_along_shape) order by ps.stop_sequence)
              from public.pattern_stop ps where ps.pattern_id = t.pattern_id) as stops
      from public.trip_instance ti
      join public.trip t on t.id = ti.trip_id
      join public.trip_pattern p on p.id = t.pattern_id
      join public.shape sh on sh.id = p.shape_id
      join public.vehicle v on v.id = coalesce(ti.vehicle_id, t.vehicle_id)
      join public.operator o on o.id = ti.operator_id
     where o.slug like 'lt-op-%' and ti.kind = 'scheduled' and ti.status <> 'cancelled'
       and v.active and not v.sign_in_required and length(v.traccar_device_id) >= 16
       and ti.service_date between (now() at time zone o.timezone)::date - 1 and (now() at time zone o.timezone)::date + 1`;
  const paths = new Map<string, Path | null>();
  const buses = new Map<string, PlannedTrip[]>();
  for (const r of rows) {
    const stops = r.stops;
    if (stops === null || stops.length < 2 || stops.some((s) => s.dist === null)) continue;
    let path = paths.get(r.shape_wkt);
    if (path === undefined) {
      try {
        path = buildPath(parseLineString(r.shape_wkt));
      } catch {
        path = null;
      }
      paths.set(r.shape_wkt, path);
    }
    if (path === null) continue;
    const trips = buses.get(r.device_id) ?? [];
    trips.push({
      instanceId: r.instance_id, deviceId: r.device_id, vehicleName: r.vehicle_name, start: Number(r.start_epoch),
      stops: stops.map((s) => ({ arrival: s.arrival, departure: s.departure, dist: s.dist ?? 0 })), path,
    });
    buses.set(r.device_id, trips);
  }
  for (const trips of buses.values()) trips.sort((a, b) => a.start - b.start);
  return buses;
}

function lastArrival(t: PlannedTrip): number {
  return t.start + (t.stops[t.stops.length - 1]?.arrival ?? 0);
}

/**
 * Where a bus is at `now`: on the earliest trip it has not finished, from
 * BEFORE_S before its start (standing at the first stop) to its last stop,
 * or AFTER_S longer when no next trip is due; otherwise idle at the next
 * trip's first stop. `trips` sorted by start.
 */
export function busNow(trips: readonly PlannedTrip[], now: number): { trip: PlannedTrip; dist: number; moving: boolean } | null {
  for (let i = 0; i < trips.length; i++) {
    const trip = trips[i];
    if (trip === undefined) break;
    const next = trips[i + 1];
    const nextDue = next !== undefined && now >= next.start - BEFORE_S;
    const end = lastArrival(trip) + (nextDue ? 0 : AFTER_S);
    if (now > end) continue;
    if (now >= trip.start - BEFORE_S) return { trip, dist: distAt(trip.stops, now - trip.start), moving: true };
    return { trip, dist: trip.stops[0]?.dist ?? 0, moving: false };
  }
  return null;
}

export interface DriveOptions {
  engineUrl: string;
  everyS: number;
  metrics: Metrics;
  /** Shared limit on requests in flight. */
  slots: Slots;
  signal: AbortSignal;
  /** Seconds before the first send (spreads the buses). */
  delayS: number;
}

/** The wait a 429 asks for, at least 1 s (also for a malformed header). */
export function retryAfterS(header: string | null): number {
  const n = Number(header);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

/** One bus until the signal ends the run. */
export async function drive(bus: Bus, o: DriveOptions): Promise<void> {
  await sleep(o.delayS * 1000, o.signal);
  let last: { at: number; dist: number; trip: string } | null = null;
  while (!o.signal.aborted) {
    const now = Date.now() / 1000;
    const pos = busNow(bus.trips, now);
    let waitS = IDLE_EVERY_S;
    if (pos !== null) {
      const p = pointAt(pos.trip.path, pos.dist);
      const speedMs = last !== null && last.trip === pos.trip.instanceId && now > last.at ? Math.max(0, (pos.dist - last.dist) / (now - last.at)) : 0;
      const body = new URLSearchParams({
        id: bus.deviceId, lat: p.lat.toFixed(6), lon: p.lon.toFixed(6), timestamp: String(Math.floor(now)),
        speed: ((speedMs * 3.6) / 1.852).toFixed(1), bearing: p.bearing.toFixed(0), accuracy: '8', batt: '80',
      });
      const res = await o.slots.run(async () => {
        const r = await o.metrics.time('engine POST /v1/positions', () => fetch(`${o.engineUrl}/v1/positions`, {
          method: 'POST', body, redirect: 'error', signal: AbortSignal.any([o.signal, AbortSignal.timeout(15_000)]),
        }), o.signal);
        await discard(r);
        return r;
      }, o.signal);
      last = { at: now, dist: pos.dist, trip: pos.trip.instanceId };
      waitS = res?.status === 429 ? retryAfterS(res.headers.get('retry-after')) : pos.moving ? o.everyS : IDLE_EVERY_S;
    }
    await sleep(waitS * 1000, o.signal);
  }
}
