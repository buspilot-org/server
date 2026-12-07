/**
 * Simulated buses for the load test: every seeded bus sends its position
 * every `everyS` seconds while on or near a trip (as the crew app does,
 * OsmAnd form to POST /v1/positions, one fix per request), once a minute in
 * between, along the shapes of today's trip instances. The drive itself is
 * the one of tools/demo-drive.ts.
 */
import type postgres from 'postgres';
import { buildPath, parseLineString, positionNow, pointAt, type PlannedTrip } from '../tools/demo-drive.ts';
import type { Metrics } from './metrics.ts';
import { sleep } from './riders.ts';

export interface Bus {
  deviceId: string;
  trips: PlannedTrip[];
}

/** Today's and the neighbouring days' trips of the seeded buses, per bus. */
export async function loadBuses(sql: postgres.Sql, limit: number): Promise<Bus[]> {
  const rows = await sql<{
    instance_id: string; device_id: string; vehicle_name: string; start_epoch: string;
    shape_wkt: string; stops: { arrival: number; departure: number; dist: number }[];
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
      join public.vehicle v on v.id = t.vehicle_id
      join public.operator o on o.id = ti.operator_id
     where o.slug like 'lt-op-%' and ti.kind = 'scheduled' and ti.status <> 'cancelled'
       and ti.service_date between (now() at time zone o.timezone)::date - 1 and (now() at time zone o.timezone)::date + 1`;
  const paths = new Map<string, ReturnType<typeof buildPath>>();
  const buses = new Map<string, Bus>();
  for (const r of rows) {
    let path = paths.get(r.shape_wkt);
    if (!path) {
      path = buildPath(parseLineString(r.shape_wkt));
      paths.set(r.shape_wkt, path);
    }
    const bus = buses.get(r.device_id) ?? { deviceId: r.device_id, trips: [] };
    bus.trips.push({
      instanceId: r.instance_id, deviceId: r.device_id, vehicleName: r.vehicle_name,
      start: Number(r.start_epoch), stops: r.stops, path,
    });
    buses.set(r.device_id, bus);
  }
  const list = [...buses.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId)).slice(0, limit);
  for (const b of list) b.trips.sort((x, y) => x.start - y.start);
  return list;
}

export interface DriveOptions {
  engineUrl: string;
  everyS: number;
  metrics: Metrics;
  signal: AbortSignal;
  /** Seconds before the first send (spreads the buses). */
  delayS: number;
}

const IDLE_EVERY_S = 60;

/** One bus until the signal ends the run. */
export async function drive(bus: Bus, o: DriveOptions): Promise<void> {
  await sleep(o.delayS * 1000, o.signal);
  let last: { at: number; dist: number; trip: string } | null = null;
  while (!o.signal.aborted) {
    const now = Date.now() / 1000;
    const pos = positionNow(bus.trips, now);
    let waitS = o.everyS;
    if (pos !== null) {
      const p = pointAt(pos.trip.path, pos.dist);
      const speedMs = last !== null && last.trip === pos.trip.instanceId && now > last.at ? Math.max(0, (pos.dist - last.dist) / (now - last.at)) : 0;
      const body = new URLSearchParams({
        id: bus.deviceId, lat: p.lat.toFixed(6), lon: p.lon.toFixed(6), timestamp: String(Math.floor(now)),
        speed: ((speedMs * 3.6) / 1.852).toFixed(1), bearing: p.bearing.toFixed(0), accuracy: '8', batt: '80',
      });
      const res = await o.metrics.time('engine POST /v1/positions', () =>
        fetch(new URL('/v1/positions', o.engineUrl), { method: 'POST', body, signal: AbortSignal.any([o.signal, AbortSignal.timeout(15_000)]) }), o.signal);
      await res?.body?.cancel();
      if (res?.status === 429) waitS = Math.max(1, Number(res.headers.get('retry-after') ?? '1'));
      last = { at: now, dist: pos.dist, trip: pos.trip.instanceId };
      if (!pos.moving) waitS = IDLE_EVERY_S;
    } else {
      waitS = IDLE_EVERY_S;
    }
    await sleep(waitS * 1000, o.signal);
  }
}
