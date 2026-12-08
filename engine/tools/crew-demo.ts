/**
 * Crew-app demo (server#226): one trip of Hotel Asagi Kobe's Sannomiya
 * shuttle for シャトル3 a few minutes from now, and an Android emulator that
 * drives it. The crew app on the emulator, signed in and checked in to
 * シャトル3, shows the road screen and sends the bus's positions to the
 * engine; riders follow the bus live in the rider app.
 *
 *   DATABASE_URL=… node tools/crew-demo.ts [--in 3] [--serial emulator-5558] [--dry-run] [--no-gps]
 *
 * - Writes one trip (`trip` and today's `trip_instance` with its upcoming
 *   stop events) for the demo operator hotel-asagi-kobe on the demo plan,
 *   on the calendar that runs on no day (the scheduler never adds one), and
 *   deletes earlier crew-demo trip instances that never started (deleted,
 *   not cancelled: a cancelled trip pushes a cancellation to riders who
 *   follow the route). Nothing else; it refuses if the demo data of
 *   supabase/scripts/demo-operators.sql is not there. `--dry-run` rolls the
 *   write back and only prints.
 * - The trip starts at the next full minute at least `--in` minutes ahead
 *   (default 3, time to sign in and start the shift). The engine hears of
 *   the new trip at once (LISTEN on timetable changes); if that connection
 *   is down, its 5-minute reload (CACHE_RELOAD_SECONDS) catches up.
 * - Then moves the emulator's GPS (`adb emu geo fix`) along the trip's
 *   shape on the real clock, the way demo-drive moves its buses: at the
 *   first stop until the start, at an even speed between stops, standing at
 *   stops. Ends a minute after the last stop. `--serial` picks the emulator
 *   (default: adb's own choice); `ADB` the adb binary.
 *
 * Stop it with Ctrl-C (the trip stays; the next run deletes it if it never
 * started).
 */
import { execFile } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import postgres from 'postgres';

import { buildPath, distAt, parseLineString, pointAt } from './demo-drive.ts';
import type { Path, TimedStop } from './demo-drive.ts';

const OPERATOR = 'd2000000-0000-4000-8000-000000000001';
const PATTERN = 'd2000000-0000-4000-8000-000000000301'; // ホテル → 三宮 → ホテル
const CALENDAR = 'd2000000-0000-4000-8000-000000000503'; // runs on no day
const VEHICLE = 'd2000000-0000-4000-8000-000000000703'; // シャトル3
/** Trip IDs: …-9000-0000ce01HHMM (route "ce", calendar 01, start). */
const TRIP_PREFIX = 'd2000000-0000-4000-9000-0000ce01';
const HEADSIGN = { ja: 'ホテル（三宮経由）', en: 'Hotel (via Sannomiya)' };
const TIME_ZONE = 'Asia/Tokyo';
const EVERY_MS = 2000;
const AFTER_S = 60;

/** Start of the trip: the next full minute at least `leadMin` minutes after `nowMs`, in Tokyo time. */
export function tripStart(nowMs: number, leadMin: number): { serviceDate: string; startTime: number; startMs: number; hhmm: string } {
  const startMs = Math.ceil((nowMs + leadMin * 60_000) / 60_000) * 60_000;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(startMs)).map((p) => [p.type, p.value]),
  );
  const hh = parts.hour ?? '00';
  const mm = parts.minute ?? '00';
  return {
    serviceDate: `${parts.year}-${parts.month}-${parts.day}`,
    startTime: Number(hh) * 3600 + Number(mm) * 60,
    startMs,
    hhmm: `${hh}${mm}`,
  };
}

interface Planned {
  instanceId: string;
  tripId: string;
  startMs: number;
  stops: TimedStop[];
  path: Path;
  removed: number;
}

async function putTrip(sql: postgres.Sql, start: ReturnType<typeof tripStart>, dryRun: boolean): Promise<Planned> {
  const tripId = TRIP_PREFIX + start.hhmm;
  let planned: Planned | undefined;
  const run = sql.begin(async (tx) => {
    const [ok] = await tx<{ n: number }[]>`
      select count(*)::int as n
        from public.operator o
        join public.vehicle v on v.operator_id = o.id and v.id = ${VEHICLE} and v.active and v.sign_in_required
        join public.trip_pattern p on p.operator_id = o.id and p.id = ${PATTERN} and p.archived_at is null
        join public.service_calendar c on c.operator_id = o.id and c.id = ${CALENDAR} and c.weekdays = 0
       where o.id = ${OPERATOR} and o.slug = 'hotel-asagi-kobe' and o.plan = 'demo'`;
    if (ok?.n !== 1) throw new Error('No crew-demo setup: run supabase/scripts/demo-operators.sql (server#226) on this database first.');
    const [started] = await tx<{ status: string }[]>`
      select ti.status::text as status from public.trip_instance ti
       where ti.trip_id = ${tripId} and ti.service_date = ${start.serviceDate}::date and ti.started_at is not null`;
    if (started !== undefined) throw new Error(`The ${start.hhmm} crew-demo trip has already run (${started.status}); try again in a minute.`);

    // Crew-demo trip instances that never started, of any day (this start's
    // own included, so it is made afresh): deleted, so riders and the crew
    // app don't see them as due. Not cancelled: that would push "cancelled"
    // to riders following the route. Their stop events go with them.
    const removed = await tx`
      delete from public.trip_instance ti
       where ti.operator_id = ${OPERATOR} and ti.trip_id::text like ${TRIP_PREFIX + '%'}
         and ti.started_at is null and ti.status in ('planned', 'cancelled')`;

    await tx`
      insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, headsign, vehicle_id)
      values (${tripId}, ${OPERATOR}, ${PATTERN}, ${CALENDAR}, ${start.startTime}, ${tx.json(HEADSIGN)}, ${VEHICLE})
      on conflict (id) do update
        set pattern_id = excluded.pattern_id, service_calendar_id = excluded.service_calendar_id,
            start_time = excluded.start_time, headsign = excluded.headsign, vehicle_id = excluded.vehicle_id`;
    await tx`
      insert into public.trip_instance (operator_id, service_date, kind, trip_id)
      values (${OPERATOR}, ${start.serviceDate}::date, 'scheduled', ${tripId})
      on conflict (service_date, trip_id) do nothing`;
    const [row] = await tx<{ instance_id: string; shape_wkt: string; stops: { arrival: number; departure: number; dist: number | null }[] | null }[]>`
      select ti.id as instance_id,
             extensions.st_astext(sh.geom::extensions.geometry) as shape_wkt,
             (select json_agg(json_build_object('arrival', ps.arrival_offset, 'departure', ps.departure_offset,
                                                'dist', ps.dist_along_shape) order by ps.stop_sequence)
                from public.pattern_stop ps where ps.pattern_id = ${PATTERN}) as stops
        from public.trip_instance ti
        join public.trip_pattern p on p.id = ${PATTERN}
        join public.shape sh on sh.id = p.shape_id
       where ti.trip_id = ${tripId} and ti.service_date = ${start.serviceDate}::date`;
    if (row === undefined) throw new Error('The trip instance was not created.');
    // As private.create_trip_instances does: an upcoming stop event per stop.
    await tx`
      insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
      select ${OPERATOR}, ${row.instance_id}, ps.stop_sequence from public.pattern_stop ps where ps.pattern_id = ${PATTERN}
      on conflict do nothing`;
    const stops = row.stops ?? [];
    if (stops.length < 2 || stops.some((s) => s.dist === null)) throw new Error('The Sannomiya pattern has no stop distances.');
    planned = {
      instanceId: row.instance_id,
      tripId,
      startMs: start.startMs,
      stops: stops.map((s) => ({ arrival: s.arrival, departure: s.departure, dist: s.dist ?? 0 })),
      path: buildPath(parseLineString(row.shape_wkt)),
      removed: removed.count,
    };
    if (dryRun) throw new DryRun();
  });
  try {
    await run;
  } catch (e) {
    if (!(e instanceof DryRun)) throw e;
  }
  if (planned === undefined) throw new Error('No trip.');
  return planned;
}

class DryRun extends Error {}

/**
 * `adb emu geo fix` arguments for a position and the speed there. The
 * emulator reports speed 0 without the speed argument, and the crew app's
 * tracker then takes the bus for standing and pauses (server#231). Speed in
 * knots, as the emulator console expects; altitude 10 m, 8 satellites.
 */
/** Metres per second since the last fix; 0 for the first fix or when the clock went back. */
export function speedSince(prev: { t: number; dist: number } | undefined, t: number, dist: number): number {
  return prev === undefined || t <= prev.t ? 0 : Math.abs(dist - prev.dist) / (t - prev.t);
}

export function geoFixArgs(p: { lon: number; lat: number }, speedMs: number): string[] {
  const knots = Math.max(0, speedMs) * 1.943_844;
  return ['emu', 'geo', 'fix', p.lon.toFixed(6), p.lat.toFixed(6), '10', '8', knots.toFixed(1)];
}

const clock = (ms: number): string =>
  new Intl.DateTimeFormat('en-GB', { timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(ms));

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      in: { type: 'string', default: '3' },
      serial: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'no-gps': { type: 'boolean', default: false },
    },
  });
  const leadMin = Number(values.in);
  if (!Number.isFinite(leadMin) || leadMin < 1 || leadMin > 120) throw new Error('--in must be 1–120 minutes.');
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined || databaseUrl === '') throw new Error('Set DATABASE_URL (it writes one trip).');
  const dryRun = values['dry-run'];
  const log = (msg: string): void => { process.stdout.write(`${clock(Date.now())} ${msg}\n`); };

  const gps = !dryRun && !values['no-gps'];
  const adb = process.env.ADB ?? 'adb';
  const serial = values.serial === undefined ? [] : ['-s', values.serial];
  const run = promisify(execFile);
  // Fail now, not every 2 s for the whole trip: no adb, no emulator, or
  // several devices without --serial.
  if (gps) {
    try {
      await run(adb, [...serial, 'get-state'], { timeout: 5000 });
    } catch (e) {
      throw new Error(`adb can't reach the emulator (${(e as Error).message.split('\n')[0] ?? ''}). Start it, or pass --serial; ADB for another adb. Nothing was written.`, { cause: e });
    }
  }
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => undefined, connection: { application_name: 'buspilot-crew-demo' } });
  let trip: Planned;
  try {
    trip = await putTrip(sql, tripStart(Date.now(), leadMin), dryRun);
  } finally {
    await sql.end();
  }
  const endMs = trip.startMs + (trip.stops[trip.stops.length - 1]?.arrival ?? 0) * 1000;
  log(`${dryRun ? '[dry run, nothing written] ' : ''}シャトル3, Sannomiya shuttle: leaves ${clock(trip.startMs)}, back ${clock(endMs)} (trip ${trip.tripId}, instance ${trip.instanceId}${trip.removed > 0 ? `; ${trip.removed} unstarted crew-demo trip(s) replaced` : ''}).`);
  if (!gps) return;

  log('In the crew app: sign in, start a shift on シャトル3. The emulator waits at the hotel until the start.');
  const stopping = { now: false };
  process.on('SIGINT', () => { stopping.now = true; });
  process.on('SIGTERM', () => { stopping.now = true; });
  let lastPhase = '';
  let prev: { t: number; dist: number } | undefined;
  while (!stopping.now && Date.now() <= endMs + AFTER_S * 1000) {
    const t = (Date.now() - trip.startMs) / 1000;
    const dist = distAt(trip.stops, t);
    const p = pointAt(trip.path, dist);
    const speedMs = speedSince(prev, t, dist);
    prev = { t, dist };
    try {
      const { stdout } = await run(adb, [...serial, ...geoFixArgs(p, speedMs)], { timeout: 5000 });
      if (!stdout.includes('OK')) log(`adb: ${stdout.trim().split('\n')[0] ?? 'no answer'}`);
    } catch (e) {
      log(`adb: ${(e as Error).message.split('\n')[0] ?? ''}`);
    }
    const phase = t < 0 ? 'waiting at the hotel' : t * 1000 > endMs - trip.startMs ? 'back at the hotel' : 'driving';
    if (phase !== lastPhase) log(phase);
    lastPhase = phase;
    await new Promise((r) => setTimeout(r, EVERY_MS));
  }
  log('Done.');
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(1);
  });
}
