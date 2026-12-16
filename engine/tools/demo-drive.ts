/**
 * Demo drive (#81): simulated buses for the demo operators. Every few
 * seconds it sends each demo bus's position to the engine, as the crew app
 * would (OsmAnd, POST /v1/positions), along the shape of the trip the bus
 * runs now. The engine then does what it does with a real bus: trip
 * progress, stop events, ETAs, alerts, the map on public pages.
 *
 *   DATABASE_URL=… ENGINE_URL=http://127.0.0.1:8080 node tools/demo-drive.ts
 *
 * - Reads the timetable from the database (read only): yesterday's to
 *   tomorrow's scheduled trip instances that are not cancelled (cancel one
 *   in Office and its bus stays at the depot), their pattern, shape and bus.
 *   Reloads the trip rows and pattern stops every 30 minutes
 *   (DEMO_RELOAD_SECONDS), so timetable edits in Office are picked up. Each
 *   shape is read once and kept; it is read again only when its
 *   `updated_at` changed (server#247).
 * - Drives only buses of operators on the demo plan (`operator.plan =
 *   'demo'`) that send with a fixed device ID and need no sign-in, and by
 *   default only the two demo operators of supabase/scripts/
 *   demo-operators.sql (DEMO_OPERATORS: comma-separated slugs).
 * - Real clock, no speed-up: the engine checks fix times. Each trip runs a
 *   little late (0–3 minutes, the same for a trip every time), so ETAs move.
 *   A trip already far under way when the drive starts is driven from where
 *   the bus would be, but the engine only starts a trip near its beginning.
 * - Between trips a bus waits at the first stop of its next trip and sends
 *   a position every minute (the engine keeps no coordinates outside trip
 *   windows; Office shows it as online).
 *
 * Stop it with Ctrl-C. Nothing is written to the database directly.
 */
import postgres from 'postgres';

export type LonLat = readonly [number, number];

export interface Path {
  readonly coords: readonly LonLat[];
  /** Metres from the first vertex to each vertex. */
  readonly cum: readonly number[];
}

export interface TimedStop {
  /** Seconds after the trip's start. */
  readonly arrival: number;
  readonly departure: number;
  /** Metres along the shape. */
  readonly dist: number;
}

const EARTH_RADIUS_M = 6_371_008.8;
const rad = (d: number): number => (d * Math.PI) / 180;

export function haversine(a: LonLat, b: LonLat): number {
  const dLat = rad(b[1] - a[1]);
  const dLon = rad(b[0] - a[0]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearing(a: LonLat, b: LonLat): number {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x = Math.cos(rad(a[1])) * Math.sin(rad(b[1])) - Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function buildPath(coords: readonly LonLat[]): Path {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) {
    const a = coords[i - 1];
    const b = coords[i];
    if (a === undefined || b === undefined) break;
    cum.push((cum[i - 1] ?? 0) + haversine(a, b));
  }
  return { coords, cum };
}

/**
 * The point `dist` metres along the path (clamped to its ends), with the
 * direction of travel there.
 */
export function pointAt(path: Path, dist: number): { lon: number; lat: number; bearing: number } {
  const n = path.coords.length;
  const total = path.cum[n - 1] ?? 0;
  const d = Math.max(0, Math.min(total, dist));
  let i = 1;
  while (i < n - 1 && (path.cum[i] ?? 0) < d) i++;
  const a = path.coords[i - 1] ?? path.coords[0];
  const b = path.coords[i] ?? a;
  if (a === undefined || b === undefined) throw new Error('empty path');
  const len = (path.cum[i] ?? 0) - (path.cum[i - 1] ?? 0);
  const f = len > 0 ? (d - (path.cum[i - 1] ?? 0)) / len : 0;
  return { lon: a[0] + (b[0] - a[0]) * f, lat: a[1] + (b[1] - a[1]) * f, bearing: bearing(a, b) };
}

/**
 * Metres along the shape `t` seconds after the trip's (delayed) start: at
 * the first stop before it, standing at a stop between arrival and
 * departure, at an even speed between stops, at the last stop after it.
 */
export function distAt(stops: readonly TimedStop[], t: number): number {
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (first === undefined || last === undefined) return 0;
  if (t <= first.departure) return first.dist;
  for (let i = 1; i < stops.length; i++) {
    const prev = stops[i - 1];
    const s = stops[i];
    if (prev === undefined || s === undefined) break;
    if (t < s.arrival) {
      const span = s.arrival - prev.departure;
      const f = span > 0 ? (t - prev.departure) / span : 1;
      return prev.dist + (s.dist - prev.dist) * Math.max(0, Math.min(1, f));
    }
    if (t <= s.departure) return s.dist;
  }
  return last.dist;
}

/** 0–180 seconds, the same for a trip every time (from its ID). */
export function lateSeconds(tripInstanceId: string): number {
  let h = 0;
  for (const ch of tripInstanceId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % 181;
}

/** WKT `LINESTRING(lon lat, …)` to coordinates. */
export function parseLineString(wkt: string): LonLat[] {
  const m = /^LINESTRING\s*\((.*)\)$/i.exec(wkt.trim());
  if (m?.[1] === undefined) throw new Error(`not a LINESTRING: ${wkt.slice(0, 40)}`);
  return m[1].split(',').map((pair) => {
    const [lon, lat] = pair.trim().split(/\s+/).map(Number);
    if (lon === undefined || lat === undefined || !Number.isFinite(lon) || !Number.isFinite(lat)) throw new Error(`bad point: ${pair}`);
    return [lon, lat] as const;
  });
}

// -----------------------------------------------------------------------------
// The loop
// -----------------------------------------------------------------------------

export interface PlannedTrip {
  instanceId: string;
  deviceId: string;
  vehicleName: string;
  /** Unix seconds of the start, lateness included. */
  start: number;
  stops: TimedStop[];
  path: Path;
}

/** Window around a trip in which the bus sends every few seconds. */
const BEFORE_S = 5 * 60;
const AFTER_S = 2 * 60;
const IDLE_EVERY_S = 60;
const RELOAD_EVERY_S = 30 * 60;

export interface TripRow {
  instance_id: string;
  device_id: string;
  vehicle_name: string;
  start_epoch: string;
  pattern_id: string;
  shape_id: string;
  /** `shape.updated_at` as text: a changed shape is read again. */
  shape_version: string;
}

export type RawStop = { arrival: number; departure: number; dist: number | null };

/** Shapes read so far, by shape ID; `path` null: not a usable line. */
export type ShapeCache = Map<string, { version: string; path: Path | null }>;

/**
 * Trips from the trip rows, the pattern stops and the shapes. A pattern
 * without stops or distances (edited in Office), or a shape that is no
 * line or was not loaded: that trip is not driven, the others are.
 */
export function buildPlan(rows: readonly TripRow[], stopsByPattern: ReadonlyMap<string, readonly RawStop[]>, shapes: ShapeCache): { trips: PlannedTrip[]; devices: Map<string, string> } {
  const trips: PlannedTrip[] = [];
  const devices = new Map<string, string>();
  for (const r of rows) {
    const stops = stopsByPattern.get(r.pattern_id);
    if (stops === undefined || stops.length < 2 || stops.some((s) => s.dist === null)) continue;
    const path = shapes.get(r.shape_id)?.path;
    if (path === undefined || path === null) continue;
    trips.push({
      instanceId: r.instance_id,
      deviceId: r.device_id,
      vehicleName: r.vehicle_name,
      start: Number(r.start_epoch) + lateSeconds(r.instance_id),
      stops: stops.map((s) => ({ arrival: s.arrival, departure: s.departure, dist: s.dist ?? 0 })),
      path,
    });
    devices.set(r.device_id, r.vehicle_name);
  }
  trips.sort((a, b) => a.start - b.start);
  return { trips, devices };
}

/** Shape IDs to read: not in the cache yet, or changed since. */
export function shapesToLoad(rows: readonly TripRow[], shapes: ShapeCache): string[] {
  const want = new Map<string, string>();
  for (const r of rows) want.set(r.shape_id, r.shape_version);
  return [...want].filter(([id, version]) => shapes.get(id)?.version !== version).map(([id]) => id);
}

/** Drops shapes no trip uses any more, so the cache doesn't grow. */
export function pruneShapes(rows: readonly TripRow[], shapes: ShapeCache): void {
  const used = new Set(rows.map((r) => r.shape_id));
  for (const id of shapes.keys()) if (!used.has(id)) shapes.delete(id);
}

/**
 * The trip rows (small: IDs and start times) and the stops of their
 * patterns, one row per pattern; shapes only those not read before.
 */
async function loadPlan(sql: postgres.Sql, operators: readonly string[], shapes: ShapeCache): Promise<{ trips: PlannedTrip[]; devices: Map<string, string> }> {
  const rows = await sql<TripRow[]>`
    select ti.id as instance_id, v.traccar_device_id as device_id, v.name as vehicle_name,
           extract(epoch from (ti.service_date::timestamp at time zone o.timezone))::bigint + t.start_time as start_epoch,
           t.pattern_id, p.shape_id, sh.updated_at::text as shape_version
      from public.trip_instance ti
      join public.trip t on t.id = ti.trip_id
      join public.trip_pattern p on p.id = t.pattern_id
      join public.shape sh on sh.id = p.shape_id
      join public.vehicle v on v.id = coalesce(ti.vehicle_id, t.vehicle_id)
      join public.operator o on o.id = ti.operator_id
     where o.plan = 'demo' and o.slug = any(${operators as string[]})
       and ti.kind = 'scheduled' and ti.status <> 'cancelled'
       and ti.service_date between (now() at time zone o.timezone)::date - 1 and (now() at time zone o.timezone)::date + 1
       and v.active and not v.sign_in_required and length(v.traccar_device_id) >= 16`;
  const patternIds = [...new Set(rows.map((r) => r.pattern_id))];
  const stopRows = patternIds.length === 0 ? [] : await sql<{ pattern_id: string; stops: RawStop[] }[]>`
    select ps.pattern_id,
           json_agg(json_build_object('arrival', ps.arrival_offset, 'departure', ps.departure_offset,
                                      'dist', ps.dist_along_shape) order by ps.stop_sequence) as stops
      from public.pattern_stop ps
     where ps.pattern_id = any(${patternIds}::uuid[])
     group by ps.pattern_id`;
  const stopsByPattern = new Map(stopRows.map((r) => [r.pattern_id, r.stops]));
  const missing = shapesToLoad(rows, shapes);
  if (missing.length > 0) {
    const shapeRows = await sql<{ id: string; version: string; wkt: string }[]>`
      select sh.id, sh.updated_at::text as version, extensions.st_astext(sh.geom::extensions.geometry) as wkt
        from public.shape sh
       where sh.id = any(${missing}::uuid[])`;
    for (const r of shapeRows) {
      let path: Path | null;
      try {
        path = buildPath(parseLineString(r.wkt));
      } catch {
        path = null;
      }
      shapes.set(r.id, { version: r.version, path });
    }
  }
  pruneShapes(rows, shapes);
  return buildPlan(rows, stopsByPattern, shapes);
}

/**
 * What a bus does now: drive (or wait at the start of) a trip, or idle at
 * the next trip's first stop. `trips` sorted by start: when two windows
 * overlap, the earlier trip is finished first.
 */
export function positionNow(trips: readonly PlannedTrip[], now: number): { trip: PlannedTrip; dist: number; moving: boolean } | null {
  let next: PlannedTrip | null = null;
  for (const trip of trips) {
    const end = trip.start + (trip.stops[trip.stops.length - 1]?.arrival ?? 0);
    if (now >= trip.start - BEFORE_S && now <= end + AFTER_S) {
      return { trip, dist: distAt(trip.stops, now - trip.start), moving: true };
    }
    if (trip.start > now && (next === null || trip.start < next.start)) next = trip;
  }
  return next === null ? null : { trip: next, dist: next.stops[0]?.dist ?? 0, moving: false };
}

async function send(engineUrl: string, deviceId: string, p: { lon: number; lat: number; bearing: number }, speedKmh: number, now: number): Promise<number> {
  const body = new URLSearchParams({
    id: deviceId,
    lat: p.lat.toFixed(6),
    lon: p.lon.toFixed(6),
    timestamp: String(Math.floor(now)),
    speed: (speedKmh / 1.852).toFixed(1),
    bearing: p.bearing.toFixed(0),
    accuracy: '8',
  });
  const res = await fetch(new URL('/v1/positions', engineUrl), { method: 'POST', body, signal: AbortSignal.timeout(5000) });
  return res.status;
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  const engineUrl = process.env.ENGINE_URL ?? 'http://127.0.0.1:8080';
  const operators = (process.env.DEMO_OPERATORS ?? 'yamabuki-driving-school,hotel-asagi-kobe').split(',').map((s) => s.trim()).filter(Boolean);
  const everyS = Number(process.env.DEMO_INTERVAL_SECONDS ?? '5');
  const reloadS = Number(process.env.DEMO_RELOAD_SECONDS ?? String(RELOAD_EVERY_S));
  if (databaseUrl === undefined || databaseUrl === '') throw new Error('Set DATABASE_URL (read only is enough).');
  if (!Number.isFinite(everyS) || everyS < 1) throw new Error('DEMO_INTERVAL_SECONDS must be at least 1.');
  if (!Number.isFinite(reloadS) || reloadS < 60) throw new Error('DEMO_RELOAD_SECONDS must be at least 60.');

  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined, connection: { application_name: 'buspilot-demo-drive' } });
  const log = (msg: string): void => { process.stdout.write(`${new Date().toISOString()} ${msg}\n`); };
  const shapes: ShapeCache = new Map();
  let plan = await loadPlan(sql, operators, shapes);
  let loadedAt = Date.now() / 1000;
  log(`${plan.devices.size} bus(es), ${plan.trips.length} trip(s) of ${operators.join(', ')}; sending to ${engineUrl} every ${everyS} s.`);
  const lastSent = new Map<string, { at: number; dist: number; tripId: string }>();
  const run = { stopping: false };
  process.on('SIGINT', () => { run.stopping = true; });
  process.on('SIGTERM', () => { run.stopping = true; });

  while (!run.stopping) {
    const now = Date.now() / 1000;
    if (now - loadedAt >= reloadS) {
      try {
        plan = await loadPlan(sql, operators, shapes);
        loadedAt = now;
      } catch (e) {
        // Tried again in a minute, not with every tick.
        loadedAt = now - reloadS + 60;
        log(`reload failed, keeping the last plan: ${(e as Error).message}`);
      }
    }
    for (const [deviceId, name] of plan.devices) {
      const pos = positionNow(plan.trips.filter((t) => t.deviceId === deviceId), now);
      if (pos === null) continue;
      const prev = lastSent.get(deviceId);
      if (!pos.moving && prev !== undefined && prev.tripId === pos.trip.instanceId && now - prev.at < IDLE_EVERY_S) continue;
      const speedKmh = prev !== undefined && prev.tripId === pos.trip.instanceId && now > prev.at
        ? Math.abs(pos.dist - prev.dist) / (now - prev.at) * 3.6
        : 0;
      try {
        const status = await send(engineUrl, deviceId, pointAt(pos.trip.path, pos.dist), speedKmh, now);
        if (status !== 200) log(`${name}: engine answered ${status}`);
        if (prev?.tripId !== pos.trip.instanceId) log(`${name}: ${pos.moving ? 'on' : 'waiting for'} trip ${pos.trip.instanceId}`);
      } catch (e) {
        log(`${name}: ${(e as Error).message}`);
      }
      lastSent.set(deviceId, { at: now, dist: pos.dist, tripId: pos.trip.instanceId });
    }
    await new Promise((r) => setTimeout(r, everyS * 1000));
  }
  await sql.end();
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(1);
  });
}
