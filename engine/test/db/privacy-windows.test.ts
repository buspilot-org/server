/**
 * Privacy windows against the local Supabase database (server#17): how
 * PgStore writes vehicle_state in each phase. Uses the seed (Bus 1, the
 * 07:30 trip of the demo school's loop) on 2027-03-03 (a Wednesday, far from
 * today) and removes what it created; Bus 1's vehicle_state is restored.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { VehicleStateWrite, Writes } from '../../src/core/types.ts';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const VEHICLE = 'd0000000-0000-4000-8000-000000000701';
const OTHER_VEHICLE = 'e0000000-0000-4000-8000-0000000007fe';
const TRIP_0730 = 'd0000000-0000-4000-8000-000000000801';
const PATTERN = 'd0000000-0000-4000-8000-000000000301';
const DATE = '2027-03-03';

const store = new PgStore(DATABASE_URL, { max: 2 });
const sql = store.sql;
let saved: Record<string, unknown>[] = [];
let instanceId = '';
let firstStopId = '';
let t = new Date('2027-03-02T22:00:00Z').getTime();

interface Row {
  phase: string;
  trip_instance_id: string | null;
  at_stop_id: string | null;
  has_location: boolean;
  speed_kmh: number | null;
  recorded_at: Date;
  last_trip_ended_at: Date | null;
}

async function row(): Promise<Row> {
  const [r] = await sql<Row[]>`
    select phase, trip_instance_id, at_stop_id, location is not null as has_location, speed_kmh, recorded_at, last_trip_ended_at
      from public.vehicle_state where vehicle_id = ${VEHICLE}`;
  assert.ok(r, 'vehicle_state row');
  return r;
}

function write(vs: Partial<VehicleStateWrite>): Writes {
  t += 10_000;
  return {
    vehicleId: VEHICLE, release: null, trip: null, stopEvents: [], etas: [],
    vehicleState: {
      vehicleId: VEHICLE, operatorId: OPERATOR, phase: 'off_duty', tripInstanceId: null, atStopSequence: null, position: null,
      recordedAt: new Date(t), lastTripEndedAt: null, ...vs,
    },
  };
}

const POSITION = { lon: 135.19, lat: 34.7, speedKmh: 25, heading: 90, accuracyM: 5 };

async function cleanup(): Promise<void> {
  // Kept positions and archived tracks of the test dates (2027), from any DB test.
  await sql`delete from public.recent_position where fix_time >= '2027-01-01'`;
  await sql`delete from public.trip_track where service_date >= '2027-01-01'`;
  await sql`delete from public.trip_instance where service_date in ('2027-03-03', '2027-03-04')`;
  await sql`delete from public.vehicle_state where vehicle_id = ${VEHICLE}`;
}

describe('PgStore: vehicle_state in privacy windows', () => {
  before(async () => {
    saved = await sql`select * from public.vehicle_state where vehicle_id = ${VEHICLE}`;
    await cleanup();
    await store.createTripInstances(new Date('2027-03-02T16:00:00Z')); // 01:00 JST on 03-03
    const [i] = await sql<{ id: string }[]>`select id from public.trip_instance where service_date = ${DATE} and trip_id = ${TRIP_0730}`;
    const [s] = await sql<{ stop_id: string }[]>`select stop_id from public.pattern_stop where pattern_id = ${PATTERN} and stop_sequence = 1`;
    assert.ok(i && s, 'seed trip missing: run npx supabase db reset');
    instanceId = i.id;
    firstStopId = s.stop_id;
  });

  after(async () => {
    await cleanup();
    const r = saved[0];
    if (r) await sql`insert into public.vehicle_state ${sql(r)}`;
    await store.close();
  });

  it('off duty: last seen only', async () => {
    await store.persist(write({}));
    const r = await row();
    assert.equal(r.phase, 'off_duty');
    assert.equal(r.has_location, false);
    assert.equal(r.recorded_at.getTime(), t);
    const snap = await store.loadSnapshot(new Date(t));
    assert.equal(snap.vehicles.find((v) => v.id === VEHICLE)?.phase, 'off_duty', 'the snapshot carries the phase (restart)');
  });

  it('at the start stop: the stop resolved from the pattern, no coordinates', async () => {
    await store.persist(write({ phase: 'at_start_stop', tripInstanceId: instanceId, atStopSequence: 1 }));
    const r = await row();
    assert.equal(r.phase, 'at_start_stop');
    assert.equal(r.trip_instance_id, instanceId);
    assert.equal(r.at_stop_id, firstStopId);
    assert.equal(r.has_location, false);
  });

  it('on a trip the database does not give this vehicle: written off duty, nothing of the trip', async () => {
    // The trip is still planned without a vehicle (the trip default): not "running" for on_trip.
    await store.persist(write({ phase: 'on_trip', tripInstanceId: instanceId, position: POSITION }));
    const r = await row();
    assert.equal(r.phase, 'off_duty');
    assert.equal(r.trip_instance_id, null);
    assert.equal(r.at_stop_id, null);
    assert.equal(r.has_location, false);
    assert.equal(r.speed_kmh, null);
  });

  it('before departure for a trip another vehicle took: off duty', async () => {
    await sql`insert into public.vehicle (id, operator_id, name) values (${OTHER_VEHICLE}, ${OPERATOR}, 'privacy test bus')`;
    try {
      await sql`update public.trip_instance set vehicle_id = ${OTHER_VEHICLE} where id = ${instanceId}`;
      await store.persist(write({ phase: 'at_start_stop', tripInstanceId: instanceId, atStopSequence: 1 }));
      const r = await row();
      assert.equal(r.phase, 'off_duty');
      assert.equal(r.at_stop_id, null);
    } finally {
      await sql`update public.trip_instance set vehicle_id = null where id = ${instanceId}`;
      await sql`delete from public.vehicle where id = ${OTHER_VEHICLE}`;
    }
  });

  it('on the trip and after it: coordinates; last_trip_ended_at never moves back', async () => {
    const startedAt = new Date(t);
    await sql`update public.trip_instance set vehicle_id = ${VEHICLE}, status = 'active', started_at = ${startedAt} where id = ${instanceId}`;
    await store.persist(write({ phase: 'on_trip', tripInstanceId: instanceId, position: POSITION }));
    let r = await row();
    assert.equal(r.phase, 'on_trip');
    assert.equal(r.trip_instance_id, instanceId);
    assert.equal(r.has_location, true);
    assert.equal(r.speed_kmh, 25);

    const endedAt = new Date(t + 1000);
    await sql`update public.trip_instance set status = 'completed', ended_at = ${endedAt} where id = ${instanceId}`;
    await store.persist(write({ phase: 'after_trip', tripInstanceId: instanceId, position: POSITION, lastTripEndedAt: endedAt }));
    r = await row();
    assert.equal(r.phase, 'after_trip');
    assert.equal(r.trip_instance_id, instanceId);
    assert.equal(r.has_location, true);
    assert.equal(r.last_trip_ended_at?.getTime(), endedAt.getTime());

    // A write that knows of no ended trip (e.g. after the trip left memory) keeps it.
    await store.persist(write({ phase: 'off_duty' }));
    r = await row();
    assert.equal(r.has_location, false);
    assert.equal(r.last_trip_ended_at?.getTime(), endedAt.getTime());
  });

  it('a tick clears coordinates without moving recorded_at', async () => {
    await store.persist(write({ phase: 'after_trip', tripInstanceId: instanceId, position: POSITION }));
    const before = await row();
    assert.equal(before.has_location, true);
    const later = new Date(t + 3600_000);
    await store.persist({
      vehicleId: VEHICLE, release: null, vehicleState: null, vehicleOffDuty: { vehicleId: VEHICLE, lastTripEndedAt: later },
      trip: null, stopEvents: [], etas: [],
    });
    const r = await row();
    assert.equal(r.phase, 'off_duty');
    assert.equal(r.trip_instance_id, null);
    assert.equal(r.has_location, false);
    assert.equal(r.speed_kmh, null);
    assert.equal(r.recorded_at.getTime(), before.recorded_at.getTime());
    assert.equal(r.last_trip_ended_at?.getTime(), later.getTime());
  });

  it('an older fix changes nothing', async () => {
    const before = await row();
    await store.persist({ ...write({ phase: 'on_trip', tripInstanceId: instanceId, position: POSITION }), vehicleState: {
      vehicleId: VEHICLE, operatorId: OPERATOR, phase: 'after_trip', tripInstanceId: instanceId, atStopSequence: null, position: POSITION,
      recordedAt: new Date(before.recorded_at.getTime() - 60_000), lastTripEndedAt: null,
    } });
    const r = await row();
    assert.equal(r.phase, before.phase);
    assert.equal(r.has_location, false);
  });
});
