/**
 * GTFS-Realtime (server#45): replayed drives, read back over HTTP with the
 * official package and compared with the static file of the same timetable.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCsv } from '../../../gtfs/src/csv.ts';
import type { RoutePost } from '../../src/gtfs-rt/feeds.ts';
import type { LiveInstanceRow } from '../../src/live/types.ts';
import { OPERATOR, PATTERN, ROUTE, Track, VEHICLE, type Scenario } from './harness.ts';
import { CODE, rtSetup, type Decoded, type RtSetup } from './gtfs-rt.ts';
import { stopId } from './live.ts';
import { STOP_M, germanSchool, loopRoute, normalRun } from './routes.ts';

const DATE = '2026-11-27';
const NIGHT = '2026-11-26';
const TRIP = '00000000-0000-4000-8000-0000000007a1';
const FROM = '2026-11-26';
const setup = (start = '07:30', serviceDate = DATE): Promise<RtSetup> => rtSetup(germanSchool([{ id: TRIP, serviceDate, start }]), FROM);
const URL = `/v1/public/gtfs-rt/${CODE}`;

const rows = (t: RtSetup, file: string): Record<string, string>[] => parseCsv(t.built.files.get(file) ?? '').rows.map((r) => ({ ...r }));

/** On the way from stop 2 to stop 3. */
function firstHalf(s: Scenario): Track {
  return new Track(s.shape, new Date(s.tripStart(TRIP).getTime() - 60_000)).dwell(120).drive(STOP_M[2] - 5, 30).dwell(30).drive(1200, 30);
}
/** The start gives the trip its bus in the database, which the live state then reads again. */
async function drive(t: RtSetup, fixes: Track['fixes']): Promise<void> {
  await t.s.feed(fixes);
  await t.hub.reload();
}
const updates = (f: Decoded) => f.entity.map((e) => e.tripUpdate);
const times = (f: Decoded): [string, number | null, number | null][] => (updates(f)[0]?.stopTimeUpdate ?? []).map((u) => [
  ['SCHEDULED', 'SKIPPED', 'NO_DATA'][u.scheduleRelationship ?? 0] ?? '?', u.arrival ? Number(u.arrival.time) : null, u.departure ? Number(u.departure.time) : null,
]);
/** Every id in the feed is in the static file, at the same stop_sequence, and the times go up. */
function matchesFile(t: RtSetup, f: Decoded): void {
  for (const e of f.entity) {
    const trip = e.tripUpdate?.trip ?? e.vehicle?.trip;
    assert.ok(rows(t, 'trips.txt').some((r) => r.trip_id === trip?.tripId && r.route_id === trip?.routeId), 'a trip of the file');
    const stops = new Map(rows(t, 'stop_times.txt').filter((r) => r.trip_id === trip?.tripId).map((r) => [Number(r.stop_sequence), r.stop_id]));
    let last = 0;
    for (const u of e.tripUpdate?.stopTimeUpdate ?? []) {
      assert.equal(stops.get(u.stopSequence ?? -1), u.stopId);
      if (!u.arrival) continue;
      assert.ok(Number(u.arrival.time) > last, 'after the stop before');
      last = Number(u.departure?.time ?? u.arrival.time);
      assert.ok(last >= Number(u.arrival.time));
    }
    if (e.vehicle?.stopId) assert.equal(stops.get(e.vehicle.currentStopSequence ?? -1), e.vehicle.stopId);
  }
}

describe('GTFS-Realtime: a replayed drive', () => {
  it('before the start nothing, on the way the bus and its times, afterwards the real times, then nothing', async () => {
    const t = await setup();
    const track = normalRun(t.s, TRIP);
    let seen = 0;
    for (const fix of track.fixes) {
      const before = t.s.store.instance(TRIP).status;
      await t.s.feed([fix]);
      if (t.s.store.instance(TRIP).status !== before) await t.hub.reload();
      const [vehicles, trips] = [await t.read('vehicle-positions'), await t.read('trip-updates')];
      matchesFile(t, vehicles);
      matchesFile(t, trips);
      const status = t.s.store.instance(TRIP).status;
      if (status !== 'active') assert.equal(vehicles.entity.length, 0, 'a position only during the trip');
      assert.equal(trips.entity.length, status === 'planned' ? 0 : 1);
      if (vehicles.entity.length > 0) seen++;
    }
    assert.ok(seen > 50, `${String(seen)} positions`);
    assert.equal(t.s.store.instance(TRIP).status, 'completed');
    const ev = t.s.store.instance(TRIP).stopEvents.map((e) => ['SCHEDULED', Math.floor(Number(e.arrivedAt) / 1000), Math.floor(Number(e.departedAt) / 1000)]);
    assert.deepEqual(times(await t.read('trip-updates')), ev);
    // Ten minutes after the later of the planned and the real end.
    const end = Math.max(t.s.tripStart(TRIP).getTime() + 900_000, Number(t.s.store.instance(TRIP).endedAt));
    t.s.clock.set(new Date(end + 9 * 60_000));
    assert.equal((await t.read('trip-updates')).entity.length, 1);
    t.s.clock.set(new Date(end + 11 * 60_000));
    assert.equal((await t.read('trip-updates')).entity.length, 0);
  });

  it('writes what the engine knows', async () => {
    const t = await setup();
    await drive(t, firstHalf(t.s).fixes);
    const now = Math.floor(t.s.clock.now().getTime() / 1000);
    const v = await t.read('vehicle-positions');
    assert.deepEqual([v.header.gtfsRealtimeVersion, v.header.incrementality, Number(v.header.timestamp), v.header.feedVersion], ['2.0', 0, now, 'v1']);
    const bus = v.entity[0]?.vehicle;
    assert.deepEqual([bus?.trip?.tripId, bus?.trip?.routeId, bus?.trip?.startDate], [`trip-${TRIP}`, 'route/1', '20261127']);
    const fix = firstHalf(t.s).fixes.at(-1);
    const at = t.s.plane.toLonLat(fix?.xy ?? { x: 0, y: 0 });
    assert.ok(Math.abs((bus?.position?.latitude ?? 0) - at.lat) < 1e-5 && Math.abs((bus?.position?.longitude ?? 0) - at.lon) < 2e-5);
    assert.ok(Math.abs((bus?.position?.speed ?? 0) - 30 / 3.6) < 0.05, 'metres per second');
    assert.deepEqual([bus?.currentStopSequence, bus?.currentStatus, bus?.stopId], [3, 2, stopId(3)]);
    assert.equal(Number(bus?.timestamp), now - 1);

    const u = await t.read('trip-updates');
    const got = times(u);
    assert.deepEqual(got.map((x) => x[0]), Array(5).fill('SCHEDULED'));
    const events = t.s.store.instance(TRIP).stopEvents;
    assert.equal(got[1]?.[1], Math.floor(Number(events[1]?.arrivedAt) / 1000));
    const eta = t.s.engine.trips.get(TRIP)?.progress.stops[2]?.eta;
    assert.deepEqual(got[2]?.slice(1), [Math.floor(Number(eta) / 1000), Math.floor(Number(eta) / 1000) + 30]);
    assert.equal(u.entity[0]?.tripUpdate?.vehicle?.id, bus?.vehicle?.id);
  });

  it('standing at a stop, the bus leaves on time, or now if it is late', async () => {
    const t = await setup();
    await drive(t, new Track(t.s.shape, new Date(t.s.tripStart(TRIP).getTime() - 60_000)).dwell(120).drive(STOP_M[2] - 5, 30).dwell(10).fixes);
    const start = t.s.tripStart(TRIP).getTime() / 1000;
    assert.equal((await t.read('vehicle-positions')).entity[0]?.vehicle?.currentStatus, 1);
    assert.equal(times(await t.read('trip-updates'))[1]?.[2], start + 330);
    await drive(t, new Track(t.s.shape, new Date((start + 340) * 1000), { startM: STOP_M[2] - 5 }).dwell(10).fixes);
    assert.equal(times(await t.read('trip-updates'))[1]?.[2], Math.floor(t.s.clock.now().getTime() / 1000));
  });

  it('a stop still ahead is never in the past', async () => {
    const t = await setup();
    await drive(t, firstHalf(t.s).fixes);
    const eta = Number(t.s.engine.trips.get(TRIP)?.progress.stops[2]?.eta);
    const at = t.s.clock.now().getTime() + 100_000;
    assert.ok(eta < at);
    t.s.clock.set(new Date(at));
    const f = await t.read('trip-updates');
    matchesFile(t, f);
    assert.deepEqual(times(f)[2]?.slice(0, 2), ['SCHEDULED', Math.floor(at / 1000)]);
  });

  it('a loop that serves one stop twice', async () => {
    const t = await rtSetup(loopRoute([{ id: TRIP, serviceDate: DATE, start: '07:30' }]), FROM);
    const track = new Track(t.s.shape, new Date(t.s.tripStart(TRIP).getTime() - 60_000)).dwell(120);
    for (const stop of t.s.def.stops.slice(1)) track.drive(Math.max(0, (stop.distM ?? 0) - 2), 30).dwell(30);
    let seen = 0;
    for (const fix of track.fixes) {
      await t.s.feed([fix]);
      if (seen === 0) await t.hub.reload();
      const [v, u] = [await t.read('vehicle-positions'), await t.read('trip-updates')];
      matchesFile(t, v);
      matchesFile(t, u);
      seen += v.entity.length;
    }
    assert.ok(seen > 50);
    assert.equal(new Set((updates(await t.read('trip-updates'))[0]?.stopTimeUpdate ?? []).map((x) => x.stopSequence)).size, 6);
  });

  it('a trip after midnight keeps the day it belongs to', async () => {
    const t = await setup('25:10', NIGHT);
    await drive(t, firstHalf(t.s).fixes);
    assert.match(t.s.clock.now().toISOString(), /^2026-11-26T16:/); // 01:1x on the 27th in Japan
    for (const f of [await t.read('vehicle-positions'), await t.read('trip-updates')]) {
      matchesFile(t, f);
      assert.equal((f.entity[0]?.vehicle ?? f.entity[0]?.tripUpdate)?.trip?.startDate, '20261126');
    }
    assert.ok(rows(t, 'stop_times.txt')[0]?.arrival_time?.startsWith('25:10'));
  });

  it('no guesses when the position is old or the bus is off its route', async () => {
    const t = await setup();
    await drive(t, firstHalf(t.s).fixes);
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 180_000));
    assert.equal((await t.read('vehicle-positions')).entity.length, 0);
    const u = await t.read('trip-updates');
    assert.deepEqual(times(u).map((x) => x[0]), ['SCHEDULED', 'SCHEDULED', 'NO_DATA', 'NO_DATA', 'NO_DATA']);

    const off = await setup();
    await drive(off, firstHalf(off.s).goTo({ x: 400, y: 900 }, 30).dwell(120).fixes);
    assert.ok(off.s.engine.trips.get(TRIP)?.progress.offRouteSince);
    assert.equal((await off.read('vehicle-positions')).entity.length, 0);
    assert.deepEqual(times(await off.read('trip-updates')).slice(2).map((x) => x[0]), ['NO_DATA', 'NO_DATA', 'NO_DATA']);
  });

  it('a cancelled trip is cancelled, also one of a later day', async () => {
    const t = await setup('07:30', '2026-11-28');
    t.s.clock.set(new Date('2026-11-27T01:00:00Z'));
    t.s.store.instance(TRIP).status = 'cancelled';
    await t.s.reload();
    await t.changed();
    const u = updates(await t.read('trip-updates'));
    assert.deepEqual(u.map((x) => [x?.trip.tripId, x?.trip.startDate, x?.trip.scheduleRelationship, x?.stopTimeUpdate?.length]), [[`trip-${TRIP}`, '20261128', 3, 0]]);
    // Also when the stops were changed since the file.
    const feed = t.store.feeds[0];
    assert.ok(feed);
    t.store.feeds = [{ ...feed, row: 'stops', index: { ...feed.index, patterns: { [PATTERN]: (feed.index.patterns[PATTERN] ?? []).slice(1) } } }];
    await t.feeds.reload();
    assert.equal((await t.read('trip-updates')).entity.length, 1);
    t.s.clock.set(new Date('2026-11-28T01:00:00Z'));
    assert.equal((await t.read('trip-updates')).entity.length, 0, 'over');
  });
});

describe('GTFS-Realtime: alerts', () => {
  const post = (t: RtSetup, over: Partial<RoutePost> = {}): RoutePost => ({
    id: '00000000-0000-4000-8000-0000000007c1', operatorId: OPERATOR, routeId: ROUTE, tripInstanceId: null, category: 'cancellation',
    title: { ja: '本日運休', 'ja-Hrkt': 'ほんじつうんきゅう', en: 'No bus today' }, body: { ja: '大雪のため', en: '' },
    publishedAt: new Date(t.s.clock.now().getTime() - 60_000), expiresAt: new Date(t.s.clock.now().getTime() + 60_000), ...over,
  });
  const show = async (t: RtSetup, over: Partial<RoutePost> = {}): Promise<Decoded> => {
    t.store.posts = [post(t, over)];
    await t.feeds.reload();
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 5_000));
    return t.read('alerts');
  };

  it('a post on a public route, with its route in the file, times and languages', async () => {
    const t = await setup();
    const p = post(t);
    const a = (await show(t)).entity[0]?.alert;
    assert.deepEqual(a?.informedEntity?.map((x) => x.routeId), ['route/1']);
    assert.deepEqual(a.activePeriod?.map((x) => [Number(x.start), Number(x.end)]), [[Math.floor(p.publishedAt.getTime() / 1000), Math.floor(Number(p.expiresAt) / 1000)]]);
    assert.deepEqual([a.cause, a.effect], [1, 2]);
    assert.deepEqual(a.headerText?.translation?.map((x) => [x.language, x.text]), [['ja', '本日運休'], ['en', 'No bus today']]);
    assert.deepEqual(a.descriptionText?.translation?.map((x) => [x.language, x.text]), [['ja', '大雪のため']]);
    const late = (await show(t, { category: 'delay', expiresAt: null, body: { ja: ' ' } })).entity[0]?.alert;
    assert.deepEqual([late?.effect, late?.descriptionText, late?.activePeriod?.length], [3, null, 1]);
    // "10 minutes late" without an end counts for a day, a cancellation until it is taken back.
    const old = { publishedAt: new Date(t.s.clock.now().getTime() - 25 * 3600_000), expiresAt: null };
    assert.equal((await show(t, { ...old, category: 'delay' })).entity.length, 0);
    const open = (await show(t, old)).entity[0]?.alert;
    assert.equal(Number(open?.activePeriod?.[0]?.end ?? 0), 0);
    assert.equal((await t.read('trip-updates')).entity.length, 0);
  });

  it('a late message from the crew names its trip, never the whole route', async () => {
    const t = await setup();
    const late = { category: 'delay' as const, tripInstanceId: TRIP };
    const entity = async (over: Partial<RoutePost> = {}): Promise<unknown> => (await show(t, { ...late, ...over })).entity[0]?.alert?.informedEntity?.map((x) => [x.routeId, x.trip?.tripId, x.trip?.startDate, x.trip?.routeId]);
    // Also before the trip starts, when it has no trip update yet.
    const tripId = t.built.realtime.trips[`trip-${TRIP}`]?.[0];
    const named = [['', tripId, '20261127', 'route/1']];
    assert.ok(tripId !== undefined);
    assert.deepEqual(await entity(), named);
    await drive(t, firstHalf(t.s).fixes);
    assert.deepEqual(await entity(), named);
    // Called off, it is said as in the trip updates.
    t.s.store.instance(TRIP).status = 'cancelled';
    await t.changed();
    assert.equal((await show(t, late)).entity[0]?.alert?.informedEntity?.[0]?.trip?.scheduleRelationship, 3);
    t.s.store.instance(TRIP).status = 'active';
    await t.changed();
    // A trip the engine does not know, and one with a title for a group on the same public route.
    assert.equal(await entity({ tripInstanceId: '00000000-0000-4000-8000-0000000007b9' }), undefined);
    const base = (await t.live.loadLiveSnapshot()).instances[0];
    assert.ok(base);
    const group: LiveInstanceRow = { ...base, id: '00000000-0000-4000-8000-0000000007b1', kind: 'live', tripId: null, title: { ja: '遠足' } };
    t.live.extras.instances = [group];
    await t.changed();
    assert.equal(await entity({ tripInstanceId: group.id, title: { ja: '遠足：約10分遅れ' } }), undefined);
    assert.doesNotMatch(await (await t.get(`${URL}/alerts.json`)).text(), /遠足/);
    // In the feed, but not in the published file any more.
    const feed = t.store.feeds[0];
    assert.ok(feed);
    t.store.feeds = [{ ...feed, row: 'no trips', index: { ...feed.index, trips: {} } }];
    assert.equal(await entity(), undefined);
  });

  it('times no feed can say', async () => {
    const t = await setup();
    const open = (await show(t, { expiresAt: new Date(NaN) })).entity[0]?.alert;
    assert.equal(Number(open?.activePeriod?.[0]?.end ?? 0), 0);
    assert.equal((await show(t, { publishedAt: new Date(NaN) })).entity.length, 0);
    assert.equal((await show(t, { publishedAt: new Date('1960-01-01') })).entity.length, 0);
  });

  it('only while it is published, on time without a reload', async () => {
    const t = await setup();
    const now = t.s.clock.now().getTime();
    const count = async (at: number): Promise<number> => { t.s.clock.set(new Date(at)); return (await t.read('alerts')).entity.length; };
    assert.equal((await show(t, { publishedAt: new Date(now + 30_000), expiresAt: new Date(now + 60_000) })).entity.length, 0);
    assert.deepEqual([await count(now + 30_000), await count(now + 55_000), await count(now + 60_000)], [1, 1, 0]);
  });

  it('never of a route that is not public, not in the file, or of another operator', async () => {
    const t = await setup();
    assert.equal((await show(t)).entity.length, 1);
    assert.equal((await show(t, { routeId: 'another route' })).entity.length, 0);
    assert.equal((await show(t, { operatorId: 'another operator' })).entity.length, 0);
    for (const visibility of ['invited_map', 'invited_eta', null] as const) {
      t.live.extras.visibility = visibility;
      await t.changed();
      assert.equal((await show(t)).entity.length, 0, String(visibility));
    }
    t.live.extras.visibility = 'public';
    t.live.extras.active = false;
    await t.changed();
    assert.equal((await show(t)).entity.length, 0, 'inactive');
  });
});

describe('GTFS-Realtime: what must not get out', () => {
  const both = async (t: RtSetup): Promise<number[]> => [(await t.read('vehicle-positions')).entity.length, (await t.read('trip-updates')).entity.length];

  it('a route that is not public, whatever the published file says', async () => {
    const t = await setup();
    await drive(t, firstHalf(t.s).fixes);
    assert.deepEqual(await both(t), [1, 1]);
    for (const change of [{ visibility: 'invited_map' as const, active: true }, { visibility: 'invited_eta' as const, active: true }, { visibility: null, active: true }, { visibility: 'public' as const, active: false }]) {
      t.live.extras = { ...t.live.extras, ...change };
      await t.changed();
      t.s.clock.set(new Date(t.s.clock.now().getTime() + 5_000));
      assert.deepEqual(await both(t), [0, 0], JSON.stringify(change));
    }
    // By the operator's default.
    t.live.extras = { ...t.live.extras, visibility: null, active: true, defaultVisibility: 'public' };
    await t.changed();
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 5_000));
    assert.deepEqual(await both(t), [1, 1]);
  });

  it('the position of a bus that staff took off the trip', async () => {
    const t = await setup();
    await drive(t, firstHalf(t.s).fixes);
    t.s.store.instance(TRIP).vehicleId = 'another bus';
    await t.changed();
    assert.equal((await t.read('vehicle-positions')).entity.length, 0);
  });

  it('live trips, also on a public route', async () => {
    const t = await setup();
    await drive(t, firstHalf(t.s).fixes);
    const base = (await t.live.loadLiveSnapshot()).instances[0];
    assert.ok(base);
    const extra: LiveInstanceRow = { ...base, id: '00000000-0000-4000-8000-0000000007b1', kind: 'live', tripId: null, title: { ja: '遠足' }, status: 'cancelled' };
    t.live.extras.instances = [extra, { ...extra, id: '00000000-0000-4000-8000-0000000007b2', tripId: base.tripId }];
    await t.changed();
    const f = await t.read('trip-updates');
    assert.deepEqual(updates(f).map((x) => x?.trip.scheduleRelationship), [0]);
    assert.doesNotMatch(await (await t.get(`${URL}/trip-updates.json`)).text(), /遠足|07b/);
  });

  it('trips, days and stops that are not in the published file', async () => {
    const t = await setup();
    await drive(t, firstHalf(t.s).fixes);
    const feed = t.store.feeds[0];
    assert.ok(feed);
    const { index } = feed;
    const trip = `trip-${TRIP}`;
    const pattern = index.patterns[PATTERN] ?? [];
    const cases: [string, typeof index][] = [
      ['trip', { ...index, trips: {} }],
      ['day', { ...index, calendars: { 'cal-1': ['2026-11-26', '2026-11-28'] } }],
      ['a stop less', { ...index, patterns: { [PATTERN]: pattern.slice(1) } }],
      ['another stop', { ...index, patterns: { [PATTERN]: pattern.map((x, i) => (i === 2 ? [x[0], x[1], 'other'] : x)) } }],
      ['other numbers', { ...index, patterns: { [PATTERN]: pattern.map(([n, a, b]) => [n + 1, a, b]) } }],
      ['another route', { ...index, routes: { ...index.routes, other: 'other' }, trips: { [trip]: [trip, 'other', PATTERN, 'cal-1'] } }],
    ];
    for (const [i, [what, changed]] of cases.entries()) {
      t.store.feeds = [{ ...feed, row: `x${String(i)}`, index: changed }];
      await t.feeds.reload();
      assert.deepEqual(await both(t), [0, 0], what);
    }
    t.store.feeds = [{ ...feed, row: 'other operator', operatorId: 'someone else' }];
    await t.feeds.reload();
    assert.deepEqual(await both(t), [0, 0], 'operator');
  });

  it('nothing about the crew or the bus itself, and another vehicle id every day', async () => {
    const t = await setup();
    await drive(t, firstHalf(t.s).fixes);
    const seen: unknown[] = [];
    for (const kind of ['vehicle-positions', 'trip-updates']) {
      const json = await (await t.get(`${URL}/${kind}.json`)).text();
      assert.ok(!json.includes(VEHICLE) && !json.includes(OPERATOR) && !json.includes(ROUTE) && !/driver|crew|label|plate|accuracy/i.test(json), json);
      seen.push(json);
    }
    const id = (await t.read('vehicle-positions')).entity[0]?.vehicle?.vehicle?.id;
    assert.match(id ?? '', /^[\w-]{16}$/);
    const next = await setup('07:30', '2026-11-28');
    await drive(next, firstHalf(next.s).fixes);
    assert.notEqual((await next.read('vehicle-positions')).entity[0]?.vehicle?.vehicle?.id, id);
  });
});

describe('GTFS-Realtime: over HTTP', () => {
  it('is cached for 5 s, built once in that time, and 304 for a known one', async () => {
    const t = await setup();
    await drive(t, firstHalf(t.s).fixes);
    const first = await t.get(`${URL}/vehicle-positions.pb`);
    assert.deepEqual([first.status, first.headers.get('content-type'), first.headers.get('cache-control'), first.headers.get('access-control-allow-origin')],
      [200, 'application/x-protobuf', 'public, max-age=5, s-maxage=5', '*']);
    const tag = first.headers.get('etag') ?? '';
    const at = t.s.clock.now().getTime();
    t.s.clock.set(new Date(at + 4_000));
    assert.equal((await t.get(`${URL}/vehicle-positions.pb`, { 'If-None-Match': tag })).status, 304);
    assert.equal((await t.get(`${URL}/vehicle-positions.json`, { 'If-None-Match': tag })).status, 200, 'the JSON is another file');
    t.s.clock.set(new Date(at + 5_000));
    assert.equal((await t.get(`${URL}/vehicle-positions.pb`, { 'If-None-Match': tag })).status, 200);
  });

  it('404 without a published file, also right after it went', async () => {
    const t = await setup();
    for (const path of ['zzz9999/trip-updates.pb', `${CODE}/trip-updates.txt`, `${CODE}/other.pb`, `${CODE}/trip-updates`]) {
      const res = await t.get(`/v1/public/gtfs-rt/${path}`);
      assert.deepEqual([res.status, res.headers.get('cache-control')], [404, 'public, max-age=30, s-maxage=30'], path);
    }
    assert.equal((await t.get(`${URL}/trip-updates.pb`)).status, 200);
    t.store.feeds = [];
    t.store.notify();
    await new Promise((r) => { setTimeout(r, 10); });
    assert.equal((await t.get(`${URL}/trip-updates.pb`)).status, 404);
  });

  it('503 while nobody knows whether publishing is still on', async () => {
    const t = await setup();
    t.store.fail = true;
    await assert.rejects(t.feeds.reload(), /down/);
    assert.equal((await t.get(`${URL}/trip-updates.pb`)).status, 200, 'for a while');
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 8 * 24 * 3600_000));
    const res = await t.get(`${URL}/trip-updates.pb`);
    assert.deepEqual([res.status, res.headers.get('cache-control')], [503, 'no-store']);
  });

  it('no feed rather than the ids of an earlier file', async () => {
    const t = await setup();
    const feed = t.store.feeds[0];
    assert.ok(feed);
    t.store.feeds = [{ ...feed, row: '2', version: 'v2' }];
    t.store.failIndex = true;
    await assert.rejects(t.feeds.reload(), /too slow/);
    assert.equal((await t.get(`${URL}/trip-updates.pb`)).status, 503);
    t.store.failIndex = false;
    await t.feeds.reload();
    assert.equal((await t.read('trip-updates')).header.feedVersion, 'v2');
  });

  it('without the posts only the alerts stop, and a new file is still read', async () => {
    const t = await setup();
    const feed = t.store.feeds[0];
    assert.ok(feed);
    t.store.failPosts = true;
    t.store.feeds = [{ ...feed, row: '2', version: 'v2' }];
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 8 * 24 * 3600_000));
    await t.hub.reload();
    await assert.rejects(t.feeds.reload(), /no posts/);
    assert.equal((await t.read('trip-updates')).header.feedVersion, 'v2');
    assert.equal((await t.get(`${URL}/alerts.pb`)).status, 503);
    t.store.failPosts = false;
    await t.feeds.reload();
    assert.equal((await t.get(`${URL}/alerts.pb`)).status, 200);
  });

  it('reads an index again only when it changed, and none it does not know', async () => {
    const t = await setup();
    const feed = t.store.feeds[0];
    assert.ok(feed);
    await t.feeds.reload();
    assert.deepEqual(t.store.loads, [[CODE]]);
    t.store.feeds = [{ ...feed, row: '2', index: { ...feed.index, v: 2 as 1 } }];
    await t.feeds.reload();
    assert.deepEqual(t.store.loads, [[CODE], [CODE]]);
    assert.equal((await t.get(`${URL}/trip-updates.pb`)).status, 404);
  });
});
