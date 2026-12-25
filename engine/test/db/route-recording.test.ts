/**
 * The line of a pattern from one drive (server#488), against the local
 * Supabase database: a timetabled trip on a pattern without a line is left
 * out; a driver starts a recording, the engine follows the drive, an editor
 * accepts the line, and the timetabled trip is followed along it.
 *
 * Works on 2027-03-08 with an operator of its own; removes it afterwards.
 */
import assert from 'node:assert/strict';
import { after, before, it } from 'node:test';
import type postgres from 'postgres';
import { defaultThresholds } from '../../src/config.ts';
import { buildCache } from '../../src/core/cache.ts';
import { Engine } from '../../src/core/engine.ts';
import { LocalPlane, Polyline, type XY } from '../../src/geo/plane.ts';
import { silentLogger } from '../../src/log.ts';
import { PgStore } from '../../src/store/pg.ts';
import { FakeClock, Track, type Fix } from '../replay/harness.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const DATE = '2027-03-08';
const id = (n: string): string => `b4880000-0000-4000-8000-${n.padStart(12, '0')}`;
const OPERATOR = id('1');
const ROUTE = id('2');
const PATTERN = id('3');
const VEHICLE = id('4');
const CALENDAR = id('5');
const TRIP = id('6');
const INSTANCE = id('7');
const EDITOR = id('e');
const DRIVER = id('d');
const DEVICE = 'route-recording-test-phone';
const jst = (hhmm: string): Date => new Date(`${DATE}T${hhmm}:00+09:00`);

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;
const plane = LocalPlane.around([{ lon: 135.7, lat: 35 }]);

// A street with a bend; the bus leaves the depot, drives it once and goes back.
const DEPOT: XY = { x: -800, y: -600 };
const STOPS: XY[] = [{ x: 0, y: 0 }, { x: 1200, y: 0 }, { x: 1200, y: 900 }];

async function cleanup(): Promise<void> {
  await sql`delete from public.trip_track where operator_id = ${OPERATOR}`;
  await sql`delete from public.trip_instance where operator_id = ${OPERATOR}`;
  await sql`delete from public.operator where id = ${OPERATOR}`;
  await sql`delete from auth.users where id = any(${[EDITOR, DRIVER]}::uuid[])`;
}

/** Runs a statement with the rights of a signed-in person, as the Data API does. */
async function as<T>(user: string, run: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
  let result!: T;
  await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: user, role: 'authenticated' })}, true)`;
    await tx`set local role authenticated`;
    result = await run(tx);
  });
  return result;
}

before(async () => {
  await cleanup();
  await sql`insert into auth.users (id, email, is_anonymous) values (${EDITOR}, 'editor-recording@example.test', false), (${DRIVER}, 'driver-recording@example.test', false)`;
  // A slug is never used again, also not after its operator is deleted.
  await sql`insert into public.operator (id, slug, name) values (${OPERATOR}, ${`route-recording-${Date.now()}`}, ${sql.json({ en: 'Recording' })})`;
  await sql`insert into public.staff_role (operator_id, user_id, role) values (${OPERATOR}, ${EDITOR}, 'editor'), (${OPERATOR}, ${DRIVER}, 'driver')`;
  await sql`insert into public.vehicle (id, operator_id, name, traccar_device_id, sign_in_required) values (${VEHICLE}, ${OPERATOR}, 'Bus', ${DEVICE}, false)`;
  await sql`insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values (${OPERATOR}, ${DRIVER}, ${VEHICLE})`;
  await sql`insert into public.route (id, operator_id, name) values (${ROUTE}, ${OPERATOR}, ${sql.json({ en: 'Route' })})`;
  await sql`insert into public.trip_pattern (id, operator_id, route_id, name) values (${PATTERN}, ${OPERATOR}, ${ROUTE}, 'Morning')`;
  for (const [i, xy] of STOPS.entries()) {
    const ll = plane.toLonLat(xy);
    await sql`
      insert into public.stop (id, operator_id, name, location)
      values (${id(`a${i}`)}, ${OPERATOR}, ${sql.json({ en: `Stop ${i + 1}` })}, extensions.st_setsrid(extensions.st_makepoint(${ll.lon}, ${ll.lat}), 4326))`;
    await sql`
      insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
      values (${OPERATOR}, ${PATTERN}, ${i + 1}, ${id(`a${i}`)}, ${i * 240}, ${i * 240 + (i === 2 ? 0 : 30)})`;
  }
  await sql`insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values (${CALENDAR}, ${OPERATOR}, 'Daily', 127, '2027-01-01', '2027-12-31')`;
  await sql`insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values (${TRIP}, ${OPERATOR}, ${PATTERN}, ${CALENDAR}, ${15 * 3600}, ${VEHICLE})`;
  await sql`insert into public.trip_instance (id, operator_id, service_date, kind, trip_id) values (${INSTANCE}, ${OPERATOR}, ${DATE}, 'scheduled', ${TRIP})`;
});

after(async () => {
  await cleanup();
  await store.close();
});

it('a route without a line: driven once, checked by a person, then its timetabled trips are followed', async () => {
  let cache = buildCache(await store.loadSnapshot(jst('09:00')));
  assert.ok(cache.skippedPatterns.includes(PATTERN));
  assert.equal(cache.instances.has(INSTANCE), false, 'the timetabled trip is left out without a line');

  const [started] = await as(DRIVER, (tx) => tx<{ r: { id: string; trip_instance_id: string; status: string } }[]>`
    select public.start_route_recording(${PATTERN}, ${VEHICLE}, ${DATE}::date) as r`);
  assert.ok(started);
  const drive = started.r;
  assert.equal(drive.status, 'started');

  const clock = new FakeClock(jst('09:00'));
  const engine = new Engine({ store, thresholds: defaultThresholds, clock, log: silentLogger });
  await engine.reload();
  assert.equal(engine.trips.get(drive.trip_instance_id)?.instance.recording, true);
  const feed = async (fixes: readonly Fix[]): Promise<void> => {
    for (const f of fixes) {
      clock.set(new Date(f.t.getTime() + 1000));
      const ll = plane.toLonLat(f.xy);
      await engine.handlePosition({ deviceId: DEVICE, fixTime: f.t, lon: ll.lon, lat: ll.lat, speedKmh: f.speedKmh, course: f.course ?? null, accuracyM: 5, valid: true });
    }
  };
  const [first, bend, last] = STOPS as [XY, XY, XY];
  const line = new Polyline(STOPS);
  const track = (start: string): Track => new Track(line, jst(start), { startXY: DEPOT, intervalS: 5 })
    .goTo(first, 30).dwell(30).goTo(bend, 30).dwell(30).goTo(last, 30).dwell(30).goTo({ x: 1200, y: 1300 }, 30);
  await feed(track('10:00').fixes);
  const [ended] = await sql<{ trip: string; recording: string }[]>`
    select ti.status as trip, rr.status as recording from public.route_recording rr join public.trip_instance ti on ti.id = rr.trip_instance_id where rr.id = ${drive.id}`;
  assert.deepEqual({ ...ended }, { trip: 'completed', recording: 'review' });

  interface Proposed { length_m: number; problem: string | null; version: string; stops: { dist_m: number; off_m: number }[] }
  const [looked] = await as(EDITOR, (tx) => tx<{ r: Proposed }[]>`select public.route_recording_line(${drive.id}) as r`);
  assert.ok(looked);
  assert.equal(looked.r.problem, null);
  assert.ok(Math.abs(looked.r.length_m - 2100) < 20, `${looked.r.length_m} m, without the way from and to the depot`);
  assert.deepEqual(looked.r.stops.map((s) => Math.round(s.dist_m / 100)), [0, 12, 21]);

  await as(EDITOR, (tx) => tx`select public.accept_route_recording(${drive.id}, ${looked.r.version})`);
  cache = buildCache(await store.loadSnapshot(clock.now()));
  assert.equal(cache.skippedPatterns.includes(PATTERN), false);
  const pattern = cache.patterns.get(PATTERN);
  assert.ok(pattern);
  assert.deepEqual(pattern.stops.map((s) => Math.round(s.distM / 100)), [0, 12, 21]);

  // In service the engine reloads on the database's notification.
  await engine.reload();
  await feed(track('14:56').fixes);
  const events = await sql<{ state: string }[]>`select state from public.stop_event where trip_instance_id = ${INSTANCE} order by stop_sequence`;
  assert.deepEqual(events.map((e) => e.state), ['departed', 'departed', 'departed']);
  const [run] = await sql<{ status: string }[]>`select status from public.trip_instance where id = ${INSTANCE}`;
  assert.equal(run?.status, 'completed', 'the timetabled trip ran along the recorded line');
});
