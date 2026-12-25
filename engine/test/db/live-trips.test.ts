/**
 * Live trips against the local Supabase database (`npx supabase db reset`
 * first): loading live trips with planned stops, subscriptions to a planned
 * stop (access through the trip's audiences), and a live trip on the seed's
 * pattern run end to end by the engine (its stop events created by the
 * engine, written as for scheduled trips).
 *
 * Works on 2027-03-05 with its own trip instances and anonymous devices;
 * removes everything it created and restores Bus 1's vehicle_state.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AlertDispatcher, defaultAlertConfig } from '../../src/alerts/dispatcher.ts';
import { defaultThresholds } from '../../src/config.ts';
import { buildCache, progressFromRow } from '../../src/core/cache.ts';
import { Engine } from '../../src/core/engine.ts';
import { LocalPlane, Polyline } from '../../src/geo/plane.ts';
import { silentLogger } from '../../src/log.ts';
import { PgStore } from '../../src/store/pg.ts';
import { FakeClock, FakeSender, Track } from '../replay/harness.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const DATE = '2027-03-05';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const PATTERN = 'd0000000-0000-4000-8000-000000000301';
const SHAPE = 'd0000000-0000-4000-8000-000000000401';
const AUDIENCE = 'd0000000-0000-4000-8000-000000000601';
const VEHICLE = 'd0000000-0000-4000-8000-000000000701';
const DEVICE = '23273424';
const START = new Date('2027-03-04T22:30:00Z'); // 07:30 JST on 03-05

const L_PATTERN = 'b1170000-0000-4000-8000-000000000001';
const L_TOUR = 'b1170000-0000-4000-8000-000000000002';
const L_EARLY = 'b1170000-0000-4000-8000-000000000003';
const L_REACHED = 'b1170000-0000-4000-8000-000000000004';
const L_OPEN = 'b1170000-0000-4000-8000-000000000005';
const EDITOR = 'b1170000-0000-4000-8000-0000000000f1';
const DEV = { member: 'b1170000-0000-4000-8000-0000000000d1', outsider: 'b1170000-0000-4000-8000-0000000000d2' } as const;
const SUB = { member: 'b1170000-0000-4000-8000-0000000000e1', outsider: 'b1170000-0000-4000-8000-0000000000e2' } as const;

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;
let savedVehicleState: Record<string, unknown>[] = [];

async function cleanup(): Promise<void> {
  // Kept positions and archived tracks of the test dates (2027), from any DB test.
  await sql`delete from public.recent_position where fix_time >= '2027-01-01'`;
  await sql`delete from public.trip_track where service_date >= '2027-01-01'`;
  await sql`delete from public.trip_instance where id = any(${[L_PATTERN, L_TOUR, L_EARLY, L_REACHED, L_OPEN]}::uuid[])`;
  await sql`delete from auth.users where id = any(${[...Object.values(DEV), EDITOR]}::uuid[])`;
}

describe('live trips against the seeded database', () => {
  let stopIds: string[] = [];

  before(async () => {
    savedVehicleState = await sql`select * from public.vehicle_state where vehicle_id = ${VEHICLE}`;
    await cleanup();
    stopIds = (await sql<{ stop_id: string }[]>`
      select stop_id from public.pattern_stop where pattern_id = ${PATTERN} order by stop_sequence`).map((r) => r.stop_id);
    assert.ok(stopIds.length >= 4, 'seed pattern missing: run npx supabase db reset');
    // A tour without a route, seen by the demo audience: three planned stops.
    await sql`
      insert into public.trip_instance (id, operator_id, service_date, kind, started_by, title, vehicle_id, visible_until)
      values (${L_TOUR}, ${OPERATOR}, ${DATE}, 'live', 'driver', ${sql.json({ ja: '遠足', en: 'Excursion' })}, null, null)`;
    await sql`
      insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id, planned_arrival, planned_departure) values
        (${OPERATOR}, ${L_TOUR}, 10, ${stopIds[0] ?? ''}, null, '2027-03-05T09:00:00+09:00'),
        (${OPERATOR}, ${L_TOUR}, 20, ${stopIds[2] ?? ''}, '2027-03-05T09:20:00+09:00', '2027-03-05T10:30:00+09:00'),
        (${OPERATOR}, ${L_TOUR}, 30, ${stopIds[3] ?? ''}, '2027-03-05T11:00:00+09:00', null)`;
    await sql`insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id) values (${OPERATOR}, ${L_TOUR}, ${AUDIENCE})`;
    await sql`insert into auth.users (id, is_anonymous) select unnest(${Object.values(DEV)}::uuid[]), true`;
    await sql`
      insert into public.device (id, push_token, platform, language) values
        (${DEV.member}, 'fid-live-member', 'android', 'en'),
        (${DEV.outsider}, 'fid-live-outsider', 'android', 'ja')`;
    await sql`insert into public.membership (operator_id, device_id, audience_id) values (${OPERATOR}, ${DEV.member}, ${AUDIENCE})`;
    // The outsider's subscription is inserted directly (RLS would refuse it); the engine must not alert it.
    await sql`
      insert into public.subscription (id, operator_id, device_id, trip_instance_id, stop_sequence, trigger, trigger_value) values
        (${SUB.member}, ${OPERATOR}, ${DEV.member}, ${L_TOUR}, 20, 'minutes', 5),
        (${SUB.outsider}, ${OPERATOR}, ${DEV.outsider}, ${L_TOUR}, 20, 'minutes', 5)`;
    // A live trip on the seed's pattern for Bus 1.
    await sql`
      insert into public.trip_instance (id, operator_id, service_date, kind, started_by, title, vehicle_id, pattern_id)
      values (${L_PATTERN}, ${OPERATOR}, ${DATE}, 'live', 'driver', ${sql.json({ ja: '臨時便', en: 'Extra run' })}, ${VEHICLE}, ${PATTERN})`;
  });

  after(async () => {
    await cleanup();
    await sql`delete from public.vehicle_state where vehicle_id = ${VEHICLE}`;
    const saved = savedVehicleState[0];
    if (saved) await sql`insert into public.vehicle_state ${sql(saved)}`;
    await store.close();
  });

  it('loads live trips: planned stops with their location and times, the title, the pattern', async () => {
    const rows = await store.loadSnapshot(START);
    const tour = rows.instances.find((i) => i.id === L_TOUR);
    assert.ok(tour);
    assert.equal(tour.kind, 'live');
    assert.equal(tour.patternId, null);
    assert.deepEqual(tour.title, { ja: '遠足', en: 'Excursion' });
    assert.deepEqual(tour.plannedStops.map((p) => p.sequence), [10, 20, 30]);
    assert.equal(tour.plannedStops[1]?.plannedArrival?.toISOString(), '2027-03-05T00:20:00.000Z');
    assert.ok(tour.plannedStops.every((p) => p.lon > 135 && p.lat > 34));
    const created = await sql<{ state: string }[]>`select state from public.stop_event where trip_instance_id = ${L_TOUR} order by stop_sequence`;
    assert.deepEqual(created.map((e) => e.state), ['upcoming', 'upcoming', 'upcoming'], 'created by the planned-stop trigger');
    assert.equal(tour.stopEvents.length, 0, 'blank stop events are not loaded (server#239)');
    const onPattern = rows.instances.find((i) => i.id === L_PATTERN);
    assert.equal(onPattern?.patternId, PATTERN);
    assert.equal(onPattern.stopEvents.length, 0);
    assert.equal(onPattern.plannedStart, null);

    const cache = buildCache(rows);
    const inst = cache.instances.get(L_TOUR)?.instance;
    assert.ok(inst?.itinerary);
    assert.equal(inst.itinerary.stops.length, 3);
    assert.equal(inst.timedStart, true);
    assert.equal(inst.timedEnd, true);
    assert.equal(inst.startAt.toISOString(), '2027-03-05T00:00:00.000Z');
    assert.equal(cache.instances.get(L_PATTERN)?.instance.pattern?.id, PATTERN);
  });

  it('loads stops in any order for the engine and the live API, and takes back an arrival time (server#120)', async () => {
    const eta = async () => (await sql<{ eta: Date | null }[]>`
      select eta from public.stop_event where trip_instance_id = ${L_TOUR} and stop_sequence = 30`)[0]?.eta ?? null;
    await sql`update public.trip_instance_stop set any_order = true where trip_instance_id = ${L_TOUR} and stop_sequence >= 20`;
    await sql`update public.trip_instance set vehicle_id = ${VEHICLE} where id = ${L_TOUR}`;
    try {
      const inst = buildCache(await store.loadSnapshot(START)).instances.get(L_TOUR)?.instance;
      assert.equal(inst?.itinerary?.anyOrderFrom, 1);
      const [live] = await store.loadLiveInstances([L_TOUR]);
      assert.deepEqual(live?.plannedStops.map((p) => p.anyOrder), [false, true, true]);
      const write = (at: Date | null) => store.persist({
        vehicleId: VEHICLE, release: null, vehicleState: null, trip: null, stopEvents: [], etas: [{ tripInstanceId: L_TOUR, sequence: 30, eta: at }],
      });
      await write(START);
      assert.equal((await eta())?.getTime(), START.getTime());
      await write(null);
      assert.equal(await eta(), null);
    } finally {
      await sql`update public.trip_instance_stop set any_order = false where trip_instance_id = ${L_TOUR}`;
      await sql`update public.trip_instance set vehicle_id = null where id = ${L_TOUR}`;
    }
  });

  it('loads the planned start of a live trip on a pattern, for the engine and the live API (server#355)', async () => {
    await sql`update public.trip_instance set planned_start = ${START} where id = ${L_PATTERN}`;
    try {
      const inst = buildCache(await store.loadSnapshot(START)).instances.get(L_PATTERN)?.instance;
      assert.equal(inst?.startAt.toISOString(), START.toISOString());
      assert.equal(inst.timedStart, true);
      // Subscribed trips are in the live part whatever their date (tour above), this one while it is active.
      await sql`update public.trip_instance set status = 'active', started_at = ${START} where id = ${L_PATTERN}`;
      const rows = await store.loadLiveInstances([L_PATTERN]);
      assert.equal(rows[0]?.plannedStart?.toISOString(), START.toISOString());
    } finally {
      await sql`update public.trip_instance set planned_start = null, status = 'planned', started_at = null where id = ${L_PATTERN}`;
      await sql`delete from public.stop_event where trip_instance_id = ${L_PATTERN}`;
    }
  });

  it('loads subscriptions to a planned stop for devices that may see the trip (its audiences)', async () => {
    const subs = (await store.loadSubscriptions()).subscriptions.filter((s) => Object.values(SUB).includes(s.id as never));
    assert.deepEqual(subs.map((s) => s.id), [SUB.member]);
    const [s] = subs;
    assert.ok(s);
    assert.equal(s.scope, 'live_trip', 'the old insert shape (trip_instance_id, stop_sequence) gets scope live_trip');
    assert.equal(s.tripInstanceId, L_TOUR);
    assert.equal(s.routeIds.size, 0);
    assert.equal(s.stopSequence, 20);
    assert.equal(s.pushToken, 'fid-live-member');
  });

  it('alerts a live-trip subscription once, with the trip title, and records it in alert_delivery', async () => {
    const now = new Date('2027-03-05T00:16:00Z'); // 09:16 JST
    const clock = new FakeClock(now);
    const cache = buildCache(await store.loadSnapshot(now));
    const entry = cache.instances.get(L_TOUR);
    assert.ok(entry);
    const progress = { ...progressFromRow(entry.row, entry.instance), status: 'active' as const };
    const sender = new FakeSender(clock);
    const d = new AlertDispatcher({ store, sender, clock, log: silentLogger, config: { ...defaultAlertConfig, staleAfterS: 120 } });
    await d.reloadSubscriptions();
    const update = { instance: entry.instance, progress, etas: new Map([[20, new Date(now.getTime() + 240_000)]]), fixAt: now };
    d.tripUpdated(update);
    d.tripUpdated(update);
    await d.idle();
    assert.equal(sender.sent.length, 1);
    const m = sender.sent[0];
    assert.equal(m?.target, 'fid-live-member');
    assert.equal(m.payload.notification.title, 'Excursion');
    assert.equal(m.payload.data.trip_instance_id, L_TOUR);
    assert.equal(m.payload.data.trip_kind, 'live');
    const rows = await sql<{ subscription_id: string; stop_sequence: number; kind: string; result: string }[]>`
      select subscription_id, stop_sequence, kind::text as kind, result from public.alert_delivery where trip_instance_id = ${L_TOUR}`;
    assert.deepEqual([...rows], [{ subscription_id: SUB.member, stop_sequence: 20, kind: 'approaching', result: 'sent' }]);
  });

  it('ended with one of the last stops in any order not served: only its rider is told, once, also after a restart (server#516)', async () => {
    const follows = { served: 'b1170000-0000-4000-8000-0000000000e3', open: 'b1170000-0000-4000-8000-0000000000e4' };
    await sql`
      insert into public.trip_instance (id, operator_id, service_date, kind, started_by, title)
      values (${L_OPEN}, ${OPERATOR}, ${DATE}, 'live', 'driver', ${sql.json({ en: 'Back from the game' })})`;
    await sql`
      insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id, any_order) values
        (${OPERATOR}, ${L_OPEN}, 10, ${stopIds[0] ?? ''}, false),
        (${OPERATOR}, ${L_OPEN}, 20, ${stopIds[2] ?? ''}, true),
        (${OPERATOR}, ${L_OPEN}, 30, ${stopIds[3] ?? ''}, true)`;
    await sql`insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id) values (${OPERATOR}, ${L_OPEN}, ${AUDIENCE})`;
    await sql`
      insert into public.subscription (id, operator_id, device_id, trip_instance_id, stop_sequence, trigger, trigger_value) values
        (${follows.open}, ${OPERATOR}, ${DEV.member}, ${L_OPEN}, 20, 'minutes', 5),
        (${follows.served}, ${OPERATOR}, ${DEV.member}, ${L_OPEN}, 30, 'minutes', 5)`;
    await sql`insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values (${EDITOR}, 'open-stops-editor@example.test', false, '{}')`;
    await sql`insert into public.staff_role (operator_id, user_id, role) values (${OPERATOR}, ${EDITOR}, 'editor')`;
    await sql`update public.trip_instance set status = 'active', started_at = now() where id = ${L_OPEN}`;
    await sql`
      update public.stop_event set state = 'departed', arrived_at = now(), departed_at = now()
       where trip_instance_id = ${L_OPEN} and stop_sequence in (10, 30)`;

    const answer = await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: EDITOR, role: 'authenticated' })}, true)`;
      await tx`set local role authenticated`;
      return (await tx<{ r: unknown }[]>`select public.end_trip_early(${L_OPEN}) as r`)[0]?.r;
    });
    assert.deepEqual(answer, { status: 'ended' });

    const clock = new FakeClock(new Date('2027-03-05T00:16:00Z'));
    const sender = new FakeSender(clock);
    for (let start = 0; start < 2; start++) {
      const entry = buildCache(await store.loadSnapshot(clock.now())).instances.get(L_OPEN);
      assert.ok(entry);
      const trip = { instance: entry.instance, scheduledVehicleId: null, progress: progressFromRow(entry.row, entry.instance) };
      const d = new AlertDispatcher({ store, sender, clock, log: silentLogger, config: { ...defaultAlertConfig, staleAfterS: 120 } });
      await d.reloadSubscriptions();
      d.tripsReloaded([trip]);
      d.tripsChanged([trip], []);
      await d.idle();
    }
    assert.deepEqual(sender.sent.map((m) => [m.payload.data.subscription_id, m.payload.data.kind]), [[follows.open, 'cancelled']]);
    assert.match(sender.sent[0]?.payload.notification.body ?? '', /^This trip has ended early\. The bus won't come to /);
    assert.deepEqual([...await sql`select stop_sequence, kind::text as kind, result from public.alert_delivery where trip_instance_id = ${L_OPEN}`],
      [{ stop_sequence: 20, kind: 'cancelled', result: 'sent' }]);
  });

  it('runs a live trip on the seed pattern: auto start, stop events created and moved forward, completed', async () => {
    const [s] = await sql<{ coordinates: [number, number][]; length_m: number }[]>`
      select (extensions.st_asgeojson(geom::extensions.geometry)::json -> 'coordinates') as coordinates,
             extensions.st_length(geom) as length_m
        from public.shape where id = ${SHAPE}`;
    assert.ok(s);
    const plane = LocalPlane.around(s.coordinates.map(([lon, lat]) => ({ lon, lat })));
    const shape = new Polyline(s.coordinates.map(([lon, lat]) => plane.toXY({ lon, lat })), s.length_m);
    const stopM = (await sql<{ dist_along_shape: number }[]>`
      select dist_along_shape from public.pattern_stop where pattern_id = ${PATTERN} order by stop_sequence`).map((r) => r.dist_along_shape);
    const t = new Track(shape, new Date(START.getTime() - 5 * 60_000), { intervalS: 5 });
    t.dwell(6 * 60);
    for (const m of stopM.slice(1)) t.drive(m - 3, 30).dwell(30);
    const end = shape.pointAt(shape.length);
    t.goTo({ x: end.x - 150, y: end.y + 150 }, 15);

    const clock = new FakeClock(START);
    const engine = new Engine({ store, thresholds: defaultThresholds, clock, log: silentLogger });
    await engine.reload();
    for (const f of t.fixes) {
      clock.set(new Date(f.t.getTime() + 1000));
      const ll = plane.toLonLat(f.xy);
      await engine.handlePosition({
        deviceId: DEVICE, fixTime: f.t, lon: ll.lon, lat: ll.lat,
        speedKmh: f.speedKmh, course: f.course ?? null, accuracyM: 5, valid: true,
      });
    }
    const [inst] = await sql<{ status: string; started_by: string; vehicle_id: string; progress_m: number }[]>`
      select status::text as status, started_by::text as started_by, vehicle_id, progress_m from public.trip_instance where id = ${L_PATTERN}`;
    assert.equal(inst?.status, 'completed');
    assert.equal(inst.started_by, 'driver');
    assert.equal(inst.vehicle_id, VEHICLE);
    const events = await sql<{ state: string }[]>`
      select state::text as state from public.stop_event where trip_instance_id = ${L_PATTERN} order by stop_sequence`;
    assert.deepEqual(events.map((e) => e.state), Array(stopM.length).fill('departed'));
    // The tour (no vehicle) was not started by Bus 1.
    const [tour] = await sql<{ status: string }[]>`select status::text as status from public.trip_instance where id = ${L_TOUR}`;
    assert.equal(tour?.status, 'planned');
  });

  it('releases a live trip started too early: planned again, no progress or ETAs; refused once it reached a stop', async () => {
    const started = '2027-03-05T06:30:00+09:00';
    await sql`
      insert into public.trip_instance (id, operator_id, service_date, kind, started_by, title, vehicle_id, status, started_at, progress_m, progress_at)
      values (${L_EARLY}, ${OPERATOR}, ${DATE}, 'live', 'driver', ${sql.json({ en: 'Early' })}, ${VEHICLE}, 'active', ${started}, 250, ${started}),
             (${L_REACHED}, ${OPERATOR}, ${DATE}, 'live', 'driver', ${sql.json({ en: 'Reached' })}, ${VEHICLE}, 'active', ${started}, 250, ${started})`;
    await sql`
      insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id) values
        (${OPERATOR}, ${L_EARLY}, 1, ${stopIds[0] ?? ''}), (${OPERATOR}, ${L_REACHED}, 1, ${stopIds[0] ?? ''})`;
    await sql`update public.stop_event set eta = ${started} where trip_instance_id = ${L_EARLY}`;
    await sql`update public.stop_event set state = 'arrived', arrived_at = ${started} where trip_instance_id = ${L_REACHED}`;
    const release = (id: string) => store.persist({ vehicleId: VEHICLE, release: id, vehicleState: null, trip: null, stopEvents: [], etas: [] });

    assert.deepEqual(await release(L_EARLY), { tripApplied: true, releaseApplied: true });
    const [early] = await sql<{ status: string; progress_m: number; started_at: Date | null; progress_at: Date | null; vehicle_id: string }[]>`
      select status::text as status, progress_m, started_at, progress_at, vehicle_id from public.trip_instance where id = ${L_EARLY}`;
    assert.deepEqual(early, { status: 'planned', progress_m: 0, started_at: null, progress_at: null, vehicle_id: VEHICLE });
    const [ev] = await sql<{ state: string; eta: Date | null }[]>`select state::text as state, eta from public.stop_event where trip_instance_id = ${L_EARLY}`;
    assert.deepEqual(ev, { state: 'upcoming', eta: null });
    assert.equal((await release(L_EARLY)).releaseApplied, true, 'idempotent: a retried position finds it released');

    // A new run (server#9), counted once: the retried release does not count again; the engine loads it.
    const [run] = await sql<{ run: number }[]>`select run from public.trip_instance where id = ${L_EARLY}`;
    assert.equal(run?.run, 1);
    assert.equal((await store.loadSnapshot(START)).instances.find((i) => i.id === L_EARLY)?.run, 1);
    // Alerts once per run: the early start's claim does not use up the real run's.
    const claim = (r: number) => store.claimDelivery({ operatorId: OPERATOR, subscriptionId: SUB.member, tripInstanceId: L_EARLY, run: r, stopSequence: 1, kind: 'approaching' });
    assert.ok(await claim(0), 'run 0 claimed');
    assert.equal(await claim(0), null, 'run 0 once');
    assert.ok(await claim(1), 'run 1 claimed');
    assert.equal(await claim(1), null, 'run 1 once');
    // Set to planned by hand with its progress kept: no new run, and the engine's release is refused (not "already released").
    await sql`update public.trip_instance set status = 'active', started_at = ${started}, progress_m = 300 where id = ${L_EARLY}`;
    await sql`update public.trip_instance set status = 'planned', started_at = null where id = ${L_EARLY}`;
    assert.equal((await release(L_EARLY)).releaseApplied, false);
    const [kept] = await sql<{ run: number }[]>`select run from public.trip_instance where id = ${L_EARLY}`;
    assert.equal(kept?.run, 1);

    // Refused (it reached a stop): no trip start in the same write.
    const res = await store.persist({
      vehicleId: VEHICLE, release: L_REACHED, vehicleState: null,
      trip: { id: L_TOUR, status: 'active', vehicleId: VEHICLE, startedBy: 'driver', progressM: 0, progressAt: null, lastConfirmedStopSequence: null, offRouteSince: null, startedAt: new Date(), endedAt: null },
      stopEvents: [], etas: [],
    });
    assert.deepEqual(res, { tripApplied: false, releaseApplied: false, releasedRow: { status: 'active', vehicleId: VEHICLE } });
    const [tour] = await sql<{ status: string; vehicle_id: string | null }[]>`select status::text as status, vehicle_id from public.trip_instance where id = ${L_TOUR}`;
    assert.deepEqual(tour, { status: 'planned', vehicle_id: null }, 'the start was not written');
    const [reached] = await sql<{ status: string; progress_m: number }[]>`select status::text as status, progress_m from public.trip_instance where id = ${L_REACHED}`;
    assert.deepEqual(reached, { status: 'active', progress_m: 250 });
  });
});
