/**
 * Live trips end to end (engine + alert dispatcher, in-memory store):
 * a live trip on a pattern, one with planned stops (an itinerary), one with
 * neither; precedence against a scheduled trip on the same vehicle; alerts
 * for live-trip subscriptions, cancellation and visible_until.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { serviceTime } from '../../src/core/time.ts';
import type { XY } from '../../src/geo/plane.ts';
import { ROUTE, Scenario, TZ, Track, VEHICLE, VEHICLE_2, audienceFollow, liveFollow, subscription, type Fix } from './harness.ts';
import { EXAMPLE_M, exampleRoute, exampleRun } from './routes.ts';

const DATE = '2026-11-24';
const local = (hhmm: string, s = 0): Date => {
  const [h, m] = hhmm.split(':').map(Number);
  return serviceTime(DATE, (h ?? 0) * 3600 + (m ?? 0) * 60 + s, TZ);
};

/** The example route's six stops driven from `start` (as exampleRun, without a schedule). */
function runPattern(s: Scenario, start: Date): Track {
  const t = new Track(s.shape, new Date(start.getTime() - 60_000));
  t.dwell(65);
  for (const m of [EXAMPLE_M[2], EXAMPLE_M[3], EXAMPLE_M[4], EXAMPLE_M[5], EXAMPLE_M[6]]) t.drive(m - 2, 30).dwell(30);
  t.goTo({ x: 4000, y: 300 }, 15);
  return t;
}

const ALL_SIX = ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived', '3:departed', '4:arrived', '4:departed', '5:arrived', '5:departed', '6:arrived', '6:departed'];

// A tour without a route: hotel (1) → temple (2, 09:10–09:20) → museum (3, 09:30).
const HOTEL: XY = { x: 0, y: 2000 };
const TEMPLE: XY = { x: 2000, y: 2000 };
const MUSEUM: XY = { x: 2000, y: 3500 };
const tourStops = [
  { sequence: 1, at: HOTEL, plannedDeparture: local('09:00') },
  { sequence: 2, at: TEMPLE, plannedArrival: local('09:10'), plannedDeparture: local('09:20') },
  { sequence: 3, at: MUSEUM, plannedArrival: local('09:30') },
];
const liveSub = (id: string, seq: number, over = {}) => liveFollow(id, 'L2', seq, over);

/** Feeds fixes one at a time until the live trip is no longer active in the engine; returns how many were fed. */
async function feedUntilReleased(s: Scenario, fixes: readonly Fix[], liveId: string): Promise<number> {
  for (let i = 0; i < fixes.length; i++) {
    await s.feed(fixes.slice(i, i + 1));
    if (s.engine.trips.get(liveId)?.progress.status !== 'active') return i + 1;
  }
  return fixes.length;
}

function tourRun(s: Scenario): Track {
  const t = new Track(s.shape, local('08:58'), { startXY: HOTEL, intervalS: 10 });
  // Leaves at 09:00, at the temple from about 09:04 to 09:20.
  t.dwell(120).goTo(TEMPLE, 30).dwell(16 * 60).goTo(MUSEUM, 30).dwell(60);
  return t;
}

describe('live trip on a pattern', () => {
  it('is followed like a scheduled trip: auto start on the route, stop events created by the engine, completed at the end', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'L1', serviceDate: DATE, onPattern: true });
    await s.reload();
    assert.equal(s.store.instance('L1').stopEvents.length, 0);
    await s.feed(runPattern(s, local('10:00')).fixes);
    const row = s.store.instance('L1');
    assert.equal(row.status, 'completed');
    assert.equal(row.vehicleId, VEHICLE);
    assert.equal(row.startedBy, 'driver');
    assert.deepEqual(s.transitions('L1'), ALL_SIX);
    assert.equal(row.stopEvents.length, 6);
  });

  it('ETAs count from the actual start (no start time of its own)', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'L1', serviceDate: DATE, onPattern: true });
    await s.reload();
    const fixes = runPattern(s, local('15:00')).fixes;
    await s.feed(fixes.slice(0, 20));
    const tr = s.engine.trips.get('L1');
    assert.equal(tr?.progress.status, 'active');
    const startedAt = tr.progress.startedAt;
    assert.ok(startedAt);
    // Stop 6 is 960 s from the start in the pattern; the bus is roughly on time.
    const eta6 = tr.progress.stops.find((x) => x.sequence === 6)?.eta;
    assert.ok(eta6);
    const offset = (eta6.getTime() - startedAt.getTime()) / 1000;
    assert.ok(offset > 800 && offset < 1100, `ETA ${offset} s after the start`);
  });

  it('alerts the pattern subscribers with the live trip title and the trip instance in the data', async () => {
    const s = await Scenario.create(exampleRoute([]), {}, { subscriptions: [subscription('A', 4, { language: 'ja' })] });
    s.addLiveTrip({ id: 'L1', serviceDate: DATE, onPattern: true, title: { ja: 'アウェー戦', en: 'Away game' } });
    await s.reload();
    await s.feed(runPattern(s, local('10:00')).fixes);
    assert.deepEqual(s.sender.kinds(), ['approaching@4']);
    const m = s.sender.sent[0];
    assert.equal(m?.payload.notification.title, 'アウェー戦');
    assert.equal(m.payload.data.trip_instance_id, 'L1');
    assert.equal(m.payload.data.trip_kind, 'live');
    assert.equal(m.payload.data.route_id, ROUTE);
  });
});

describe('precedence on one vehicle', () => {
  it('both due at once: a live trip with a first planned time starts, the scheduled trip stays planned', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({
      id: 'L2', serviceDate: DATE, stops: [
        { sequence: 1, at: { x: 0, y: 0 }, plannedDeparture: local('07:35') },
        { sequence: 2, at: { x: 2400, y: 0 }, plannedArrival: local('07:45') },
        { sequence: 3, at: { x: 4000, y: 0 }, plannedArrival: local('07:50') },
      ],
    });
    await s.reload();
    const run = exampleRun(s, 'T1');
    await s.feed(run.fixes);
    assert.equal(s.store.instance('T1').status, 'planned');
    assert.deepEqual(s.transitions('T1'), []);
    assert.equal(s.store.instance('L2').startedAt?.getTime(), run.fixes[0]?.t.getTime());
    assert.deepEqual(s.transitions('L2').slice(0, 4), ['1:arrived', '1:departed', '2:arrived', '2:departed']);
  });

  it('a live trip without a first planned time, saved ahead, yields: the due scheduled trip runs; the live trip starts after it', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L1', serviceDate: DATE, onPattern: true, createdAt: local('06:00') });
    await s.reload();
    await s.feed(exampleRun(s, 'T1').fixes);
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.deepEqual(s.transitions('T1'), ALL_SIX);
    assert.equal(s.store.instance('L1').status, 'planned');
    // Later that day the bus drives the route again: now the live trip starts.
    await s.feed(runPattern(s, local('10:00')).fixes);
    assert.equal(s.store.instance('L1').status, 'completed');
    assert.deepEqual(s.transitions('L1'), ALL_SIX);
  });

  it('an untimed live trip waits while a scheduled trip of the vehicle is due, even one that never starts, and starts once its window has closed', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L3', serviceDate: DATE, createdAt: local('07:00') }); // Position only.
    await s.reload();
    // Parked at the depot all morning: T1 (window 07:15–08:16) never starts.
    await s.feed(new Track(s.shape, local('07:16'), { intervalS: 60 }).dwell(80 * 60).fixes);
    assert.equal(s.store.instance('T1').status, 'planned');
    const l3 = s.store.instance('L3');
    assert.equal(l3.status, 'active');
    assert.ok(l3.startedAt && l3.startedAt > local('08:16') && l3.startedAt <= local('08:18'), `started ${l3.startedAt?.toISOString() ?? ''}`);
  });

  it('a trip any vehicle may run does not hold back an untimed live trip', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30', vehicleId: null }]));
    s.addLiveTrip({ id: 'L3', serviceDate: DATE, createdAt: local('07:00') });
    await s.reload();
    await s.feed(new Track(s.shape, local('07:20'), { intervalS: 60 }).dwell(120).fixes);
    assert.equal(s.store.instance('L3').status, 'active');
  });

  it('a running scheduled trip is not pre-empted; the live trip starts once it has ended', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    const run = exampleRun(s, 'T1');
    await s.feed(run.fixes.slice(0, 30));
    assert.equal(s.store.instance('T1').status, 'active');
    // Staff save a trip (planned stops, no times) for the same vehicle while the morning run is under way.
    s.addLiveTrip({ id: 'L2', serviceDate: DATE, stops: tourStops.map(({ sequence, at }) => ({ sequence, at })), createdAt: local('07:35') });
    await s.reload();
    await s.feed(run.fixes.slice(30));
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.deepEqual(s.transitions('T1'), ALL_SIX);
    // The live trip started with the first fix after the scheduled trip ended, not before.
    const l2 = s.store.instance('L2');
    assert.equal(l2.status, 'active');
    const t1End = s.store.instance('T1').endedAt;
    assert.ok(t1End && l2.startedAt && l2.startedAt > t1End);
  });

  it('a live trip that has reached a stop keeps its vehicle: no scheduled trip starts on it', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    // No planned times; its first stop is the depot.
    s.addLiveTrip({ id: 'L3', serviceDate: DATE, stops: [{ sequence: 1, at: { x: 0, y: 0 } }, { sequence: 2, at: { x: 0, y: 5000 } }] });
    await s.reload();
    // Started at 06:30, when no scheduled trip of the vehicle was due, and arrived at the depot stop.
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(60).fixes);
    assert.equal(s.state('L3', 1), 'arrived');
    await s.feed(exampleRun(s, 'T1').fixes);
    assert.equal(s.store.instance('L3').status, 'active');
    assert.equal(s.store.instance('T1').status, 'planned');
    assert.deepEqual(s.store.releases, []);
    assert.equal(s.store.vehicleState.get(VEHICLE)?.tripInstanceId, 'L3');
  });

  it('06:00 saved, 06:30 depot fix, 07:30 school run: the school run takes over, the live trip starts again afterwards, its real run is alerted once (server#9)', async () => {
    const STADIUM: XY = { x: 0, y: 10_000 };
    // A rider follows the stadium (60 minutes before: the ETA from the depot is within that at once).
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]), {}, {
      subscriptions: [liveSub('A', 1, { tripInstanceId: 'L6', triggerValue: 60 })],
    });
    const seen: string[] = [];
    s.observers.push({
      tripUpdated: (u) => { if (u.instance.id === 'L6' && seen.at(-1) !== u.progress.status) seen.push(u.progress.status); },
      tripsReloaded: () => undefined,
    });
    await s.restart();
    s.addLiveTrip({ id: 'L6', serviceDate: DATE, createdAt: local('06:00'), stops: [{ sequence: 1, at: STADIUM }, { sequence: 2, at: { x: 0, y: 12_000 } }] });
    await s.reload();

    // 06:30: the bus is switched on at the depot. No scheduled trip is due: the live trip starts.
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(120).fixes);
    assert.equal(s.store.instance('L6').status, 'active');
    assert.equal(s.store.vehicleState.get(VEHICLE)?.tripInstanceId, 'L6');
    assert.deepEqual(s.sender.kinds(), ['approaching@1']);

    // 07:15 the school run is due. While the bus stands at the depot, nothing
    // changes: being due is not enough. It takes over when the bus pulls away
    // on the route, detected as any scheduled start.
    const run = exampleRun(s, 'T1');
    const pullAway = run.fixes.findIndex((f) => f.speedKmh > 0);
    await s.feed(run.fixes.slice(0, pullAway));
    assert.equal(s.store.instance('L6').status, 'active', 'still the live trip while the bus stands at the depot');
    assert.deepEqual(s.store.releases, []);
    const fed = pullAway + await feedUntilReleased(s, run.fixes.slice(pullAway), 'L6');
    assert.equal(s.store.instance('T1').status, 'active', 'the school run starts with the takeover');
    const l6 = s.store.instance('L6');
    assert.equal(l6.status, 'planned');
    assert.equal(l6.vehicleId, VEHICLE);
    assert.equal(l6.progressM, 0);
    assert.equal(l6.startedAt, null);
    assert.ok(l6.stopEvents.every((e) => e.state === 'upcoming' && e.eta === null));
    assert.equal(l6.run, 1, 'the release starts a new run');
    assert.deepEqual(s.store.releases, ['L6']);
    assert.equal(s.store.vehicleState.get(VEHICLE)?.tripInstanceId, 'T1', 'vehicle_state linked to the school run');

    await s.feed(run.fixes.slice(fed));
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.deepEqual(s.transitions('T1'), ALL_SIX);
    // Once the school run has ended, the live trip starts again and is followed to the stadium.
    const restarted = s.store.instance('L6');
    assert.equal(restarted.status, 'active');
    const t1End = s.store.instance('T1').endedAt;
    assert.ok(t1End && restarted.startedAt && restarted.startedAt > t1End);
    const toStadium = new Track(s.shape, run.time, { startXY: { x: 4000, y: 300 }, intervalS: 10 }).goTo(STADIUM, 40).fixes;
    const half = Math.floor(toStadium.length / 2);
    await s.feed(toStadium.slice(0, half));
    // The real run gets its own approaching alert (server#9): the early start's does not use it up.
    assert.deepEqual(s.sender.kinds(), ['approaching@1', 'approaching@1']);
    // An engine restart on the way, and the phone resending its last positions: not again.
    await s.restart();
    await s.feed(toStadium.slice(half - 3));
    await s.feed(new Track(s.shape, s.clock.now(), { startXY: STADIUM, intervalS: 10 }).dwell(60).fixes);
    assert.equal(s.state('L6', 1), 'arrived');
    assert.equal(s.store.vehicleState.get(VEHICLE)?.tripInstanceId, 'L6');

    // Alerts: once per run. "At your stop" shares the approaching key, so the
    // real run's arrival adds nothing; exactly once per subscription, trip, run, stop, kind.
    assert.deepEqual(s.sender.kinds(), ['approaching@1', 'approaching@1']);
    assert.deepEqual(s.store.deliveries.map((d) => `${d.tripInstanceId}:${d.run ?? 0}:${d.stopSequence}:${d.kind}`), ['L6:0:1:approaching', 'L6:1:1:approaching']);
    assert.deepEqual(seen, ['active', 'planned', 'active']);
  });

  it('a status flip by staff that keeps the progress is no new run; a run counted elsewhere is taken from the database (server#9)', async () => {
    const STADIUM: XY = { x: 0, y: 10_000 };
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]), {}, {
      subscriptions: [liveSub('A', 1, { tripInstanceId: 'L8', triggerValue: 60 })],
    });
    s.addLiveTrip({ id: 'L8', serviceDate: DATE, createdAt: local('06:00'), stops: [{ sequence: 1, at: STADIUM }, { sequence: 2, at: { x: 0, y: 12_000 } }] });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(120).fixes);
    assert.equal(s.store.instance('L8').status, 'active');
    assert.deepEqual(s.sender.kinds(), ['approaching@1']);

    // Staff set the running trip to planned by hand, keeping its progress:
    // the database counts no run (trip_instance_run), so nothing is alerted again.
    const row = s.store.instance('L8');
    Object.assign(row, { status: 'planned', progressM: Math.max(row.progressM, 100) });
    await s.reload();
    await s.feed(new Track(s.shape, s.clock.now(), { intervalS: 60 }).dwell(5).fixes);
    assert.deepEqual(s.sender.kinds(), ['approaching@1'], 'no new run, no alert again');

    // Another engine released it (the database counted run 1): this engine
    // takes the row, and the trip's next start is the new run, alerted once.
    Object.assign(row, { status: 'planned', progressM: 0, progressAt: null, startedAt: null, endedAt: null, lastConfirmedStopSequence: null, run: row.run + 1 });
    for (const e of row.stopEvents) e.eta = null;
    await s.reload();
    assert.equal(s.engine.trips.get('L8')?.progress.run, 1, 'run taken from the database');
    await s.feed(new Track(s.shape, s.clock.now(), { intervalS: 60 }).dwell(5).fixes);
    assert.equal(s.store.instance('L8').status, 'active');
    assert.deepEqual(s.sender.kinds(), ['approaching@1', 'approaching@1']);
    assert.deepEqual(s.store.deliveries.map((d) => `${d.run ?? 0}:${d.kind}`), ['0:approaching', '1:approaching']);

    // Released and started again elsewhere while this engine has it running: the database's run is taken.
    Object.assign(row, { run: row.run + 1, progressM: 0, progressAt: null });
    await s.reload();
    assert.equal(s.engine.trips.get('L8')?.progress.run, 2);
    assert.equal(s.engine.trips.get('L8')?.progress.status, 'active');
  });

  it('set to planned by hand (not started, progress kept), then the school run takes over: no new run, no alert again (server#9)', async () => {
    const STADIUM: XY = { x: 0, y: 10_000 };
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]), {}, {
      subscriptions: [liveSub('A', 1, { tripInstanceId: 'L9', triggerValue: 60 })],
    });
    s.addLiveTrip({ id: 'L9', serviceDate: DATE, createdAt: local('06:00'), stops: [{ sequence: 1, at: STADIUM }, { sequence: 2, at: { x: 0, y: 12_000 } }] });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(120).fixes);
    assert.deepEqual(s.sender.kinds(), ['approaching@1']);
    // Staff: planned and not started, but with its progress: not a release (the database counts no run).
    const row = s.store.instance('L9');
    Object.assign(row, { status: 'planned', startedAt: null, progressM: Math.max(row.progressM, 100) });
    await s.reload();
    // The school run: the engine's release finds the row planned, but not as a release leaves it.
    await s.feed(exampleRun(s, 'T1').fixes);
    assert.equal(s.store.instance('L9').run, 0);
    assert.notEqual(s.engine.trips.get('L9')?.progress.run, 1, 'memory never counts a run the database did not');
    assert.ok(s.store.deliveries.every((d) => (d.run ?? 0) === 0), 'no alert claimed for a run that does not exist');
    assert.deepEqual(s.sender.kinds(), ['approaching@1']);
  });

  it('a reload whose snapshot was read before the release does not undo it', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L7', serviceDate: DATE, createdAt: local('06:00') });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(60).fixes);
    const stale = structuredClone(s.store.rows);
    const run = exampleRun(s, 'T1');
    const fed = await feedUntilReleased(s, run.fixes, 'L7');
    assert.deepEqual(s.store.releases, ['L7']);
    const load = s.store.loadSnapshot.bind(s.store);
    s.store.loadSnapshot = () => Promise.resolve(structuredClone(stale));
    await s.reload();
    s.store.loadSnapshot = load;
    assert.equal(s.engine.trips.get('L7')?.progress.status, 'planned');
    await s.feed(run.fixes.slice(fed));
    assert.deepEqual(s.transitions('T1'), ALL_SIX);
    assert.equal(s.store.instance('L7').status, 'active', 'started again after the school run');
  });

  it('a release the database refuses (staff cancelled the live trip meanwhile) writes no scheduled start with it', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L7', serviceDate: DATE, createdAt: local('06:00') });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(60).fixes);
    s.store.instance('L7').status = 'cancelled'; // Not reloaded yet.
    await s.feed(exampleRun(s, 'T1').fixes);
    assert.deepEqual(s.store.releases, []);
    assert.equal(s.engine.trips.get('L7')?.progress.status, 'cancelled', 'taken from the database at once');
    assert.deepEqual(s.transitions('T1'), ALL_SIX, 'the school run is followed');
  });

  it('a release whose write failed after committing, then a reload before any retry: the database wins, the school run is followed', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L7', serviceDate: DATE, createdAt: local('06:00') });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(60).fixes);
    const run = exampleRun(s, 'T1');
    // The write with the release commits but its acknowledgement is lost.
    const persist = s.store.persist.bind(s.store);
    s.store.persist = async (w) => {
      const res = await persist(w);
      if (w.release === null) return res;
      s.store.persist = persist;
      throw new Error('connection lost after commit');
    };
    let fed = 0;
    for (; fed < run.fixes.length && s.store.releases.length === 0; fed++) {
      const fix = run.fixes.slice(fed, fed + 1);
      if (s.store.persist === persist) await s.feed(fix);
      else await s.feed(fix).catch(() => undefined);
    }
    assert.deepEqual(s.store.releases, ['L7']);
    assert.equal(s.store.instance('L7').status, 'planned');
    assert.equal(s.engine.trips.get('L7')?.progress.status, 'active', 'memory did not see it');
    await s.reload();
    assert.equal(s.engine.trips.get('L7')?.progress.status, 'planned');
    await s.feed(run.fixes.slice(fed));
    assert.deepEqual(s.transitions('T1'), ALL_SIX);
  });

  it('a takeover write that failed: a stopped bus right after sends it again at once; the released trip is never followed meanwhile', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L6', serviceDate: DATE, createdAt: local('06:00'), stops: [{ sequence: 1, at: { x: 0, y: 10_000 } }, { sequence: 2, at: { x: 0, y: 12_000 } }] });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(60).fixes);
    const run = exampleRun(s, 'T1');
    const persist = s.store.persist.bind(s.store);
    const lost = { done: false };
    s.store.persist = async (w) => {
      const res = await persist(w);
      if (w.release !== null && !lost.done) {
        lost.done = true;
        throw new Error('connection lost after commit');
      }
      return res;
    };
    let fed = 0;
    for (; fed < run.fixes.length && !lost.done; fed++) await s.feed(run.fixes.slice(fed, fed + 1)).catch(() => undefined);
    assert.equal(s.store.instance('L6').status, 'planned');
    // Right after, the bus stops (a red light): no start is detected, yet nothing of L6 is followed.
    const last = run.fixes[fed - 1];
    assert.ok(last);
    await s.feed(new Track(s.shape, last.t, { startXY: last.xy, intervalS: 10 }).dwell(240).fixes);
    const l6 = s.store.instance('L6');
    assert.equal(l6.status, 'planned');
    assert.ok(l6.stopEvents.every((e) => e.eta === null), 'no ETAs for the released trip');
    assert.equal(s.store.vehicleState.get(VEHICLE)?.tripInstanceId, 'T1');
    assert.equal(s.engine.trips.get('L6')?.progress.status, 'planned');
    assert.equal(s.engine.trips.get('T1')?.progress.status, 'active');
  });

  it('the takeover starts the scheduled trip it detected, also when a timed live trip of the vehicle is due then', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L7', serviceDate: DATE, createdAt: local('06:00') });
    s.addLiveTrip({ id: 'L8', serviceDate: DATE, stops: [{ sequence: 1, at: { x: 0, y: 10_000 }, plannedDeparture: local('07:40') }, { sequence: 2, at: { x: 0, y: 12_000 } }] });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(60).fixes);
    await feedUntilReleased(s, exampleRun(s, 'T1').fixes, 'L7');
    assert.equal(s.store.instance('T1').status, 'active');
    assert.equal(s.store.instance('L8').status, 'planned');
  });

  it('a release refused because staff moved the live trip to another vehicle: nothing of this run stays with it', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L7', serviceDate: DATE, createdAt: local('06:00') });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(60).fixes);
    s.store.instance('L7').vehicleId = VEHICLE_2; // Not reloaded yet.
    const run = exampleRun(s, 'T1');
    const fed = await feedUntilReleased(s, run.fixes, 'L7');
    const p = s.engine.trips.get('L7')?.progress;
    assert.equal(p?.vehicleId, VEHICLE_2);
    assert.equal(p.startedAt, null);
    assert.equal(p.run, 0, 'not released in the database: the same run (server#9)');
    assert.equal(s.store.instance('L7').run, 0);
    // Never linked to the live trip staff moved away: the school run ran meanwhile.
    assert.notEqual(s.store.vehicleState.get(VEHICLE)?.tripInstanceId, 'L7');
    await s.feed(run.fixes.slice(fed));
    assert.deepEqual(s.transitions('T1'), ALL_SIX, 'the school run starts at the next position');
  });

  it('a position-only live trip far from the route (an away game) is never taken over: the due scheduled trip stays planned', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L9', serviceDate: DATE, createdAt: local('06:00') });
    await s.reload();
    // 06:30 to 09:00: driving and standing 40 km away, through T1's window (07:15–08:16).
    const away = new Track(s.shape, local('06:30'), { startXY: { x: 0, y: 40_000 }, intervalS: 30 });
    away.goTo({ x: 20_000, y: 40_000 }, 50).dwell(30 * 60).goTo({ x: 0, y: 40_000 }, 50).dwell(60 * 60);
    await s.feed(away.fixes);
    assert.ok((away.fixes.at(-1)?.t ?? new Date(0)) > local('08:30'));
    assert.deepEqual(s.store.releases, []);
    assert.equal(s.store.instance('L9').status, 'active');
    assert.equal(s.store.instance('T1').status, 'planned');
    assert.equal(s.store.vehicleState.get(VEHICLE)?.tripInstanceId, 'L9');
  });

  it('a position-only live trip started early is taken over too; a timed one never', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L7', serviceDate: DATE, createdAt: local('06:00') });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { intervalS: 60 }).dwell(60).fixes);
    assert.equal(s.store.instance('L7').status, 'active');
    await s.feed(exampleRun(s, 'T1').fixes);
    assert.deepEqual(s.transitions('T1'), ALL_SIX);
    assert.deepEqual(s.store.releases, ['L7']);
    assert.equal(s.store.instance('L7').status, 'active', 'started again after the school run');

    const s2 = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s2.addLiveTrip({ id: 'L8', serviceDate: DATE, stops: [{ sequence: 1, at: { x: 0, y: 10_000 }, plannedDeparture: local('06:40') }, { sequence: 2, at: { x: 0, y: 12_000 } }] });
    await s2.reload();
    await s2.feed(new Track(s2.shape, local('06:30'), { intervalS: 60 }).dwell(60).fixes);
    await s2.feed(exampleRun(s2, 'T1').fixes);
    assert.deepEqual(s2.store.releases, []);
    assert.equal(s2.store.instance('L8').status, 'active');
    assert.equal(s2.store.instance('T1').status, 'planned');
  });

  it('a live trip of another vehicle, or without a vehicle, is not started by this one', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L4', serviceDate: DATE, onPattern: true, vehicleId: VEHICLE_2 });
    s.addLiveTrip({ id: 'L5', serviceDate: DATE, onPattern: true, vehicleId: null });
    await s.reload();
    await s.feed(exampleRun(s, 'T1').fixes);
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.equal(s.store.instance('L4').status, 'planned');
    assert.equal(s.store.instance('L5').status, 'planned');
  });

  it('a timed live trip does not start before its window (first planned time − tripWindowBeforeS)', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'L2', serviceDate: DATE, stops: tourStops });
    await s.reload();
    const t = new Track(s.shape, local('08:30'), { startXY: HOTEL, intervalS: 30 }).dwell(10 * 60);
    await s.feed(t.fixes);
    assert.equal(s.store.instance('L2').status, 'planned');
    await s.feed(new Track(s.shape, local('08:45'), { startXY: HOTEL, intervalS: 30 }).dwell(60).fixes);
    assert.equal(s.store.instance('L2').status, 'active');
    assert.equal(s.state('L2', 1), 'arrived');
  });
});

// A club's away game (server#121): outbound with planned times, return without.
// Club ground (1) 07:00 → station (2) 07:20 → away ground (3, no time); back:
// away ground → station → club ground, no times.
const CLUB: XY = { x: 0, y: 6000 };
const STATION: XY = { x: 1500, y: 6000 };
const AWAY: XY = { x: 25_000, y: 6000 };
const DEPOT: XY = { x: -3000, y: 6000 };
const outbound = [
  { sequence: 1, at: CLUB, plannedDeparture: local('07:00') },
  { sequence: 2, at: STATION, plannedArrival: local('07:20'), plannedDeparture: local('07:20') },
  { sequence: 3, at: AWAY },
];
const ret = [{ sequence: 1, at: AWAY }, { sequence: 2, at: STATION }, { sequence: 3, at: CLUB }];
const SAVED_DAY_BEFORE = local('20:00', -24 * 3600);

/** The game day from `from` at `startXY`: boarding at the club ground, the station, the game, back to station and ground. */
function gameDay(s: Scenario, from: Date, startXY: XY): Track {
  const t = new Track(s.shape, from, { startXY, intervalS: 30 });
  if (startXY !== CLUB) t.goTo(CLUB, 30);
  const atClub = t.fixes.at(-1)?.t ?? from;
  t.dwell(Math.max(60, (local('07:00').getTime() - atClub.getTime()) / 1000));
  t.goTo(STATION, 30).dwell(5 * 60).goTo(AWAY, 70);
  const atAway = t.fixes.at(-1)?.t ?? from;
  t.dwell((local('15:00').getTime() - atAway.getTime()) / 1000);
  return t.goTo(STATION, 70).dwell(5 * 60).goTo(CLUB, 30).dwell(5 * 60);
}

// The outbound keeps the bus while it is parked at the away ground (its last
// stop stays arrived until the bus leaves), so the return starts when the bus
// drives off: its first stop is passed, the station and the club ground are
// arrived (and alerted) as usual.
const OUT_ALL = ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived', '3:departed'];
const RET_ALL = ['1:passed', '2:arrived', '2:departed', '3:arrived'];

describe('two live trips on one bus (server#121)', () => {
  it('known limit without an earliest start: positions at the club ground before the outbound is due start the return, which reaches its last stop there', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'OUT', serviceDate: DATE, stops: outbound, createdAt: SAVED_DAY_BEFORE });
    s.addLiveTrip({ id: 'RET', serviceDate: DATE, stops: ret, createdAt: SAVED_DAY_BEFORE });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { startXY: CLUB, intervalS: 30 }).dwell(10 * 60).fixes);
    assert.equal(s.store.instance('RET').status, 'active');
    assert.deepEqual(s.transitions('RET'), ['1:passed', '2:passed', '3:arrived'], 'skipped to its last stop, where the children board');
    await s.feed(gameDay(s, local('06:41'), CLUB).fixes);
    assert.equal(s.store.instance('RET').status, 'completed', 'over when the bus leaves in the morning; no return in the afternoon');
    assert.deepEqual(s.transitions('OUT'), ['1:passed', '2:arrived', '2:departed', '3:arrived', '3:departed'], 'the outbound starts only after it');
  });

  it('with an earliest start the return waits; both trips run in order', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'OUT', serviceDate: DATE, stops: outbound, createdAt: SAVED_DAY_BEFORE });
    s.addLiveTrip({ id: 'RET', serviceDate: DATE, stops: ret, createdAt: SAVED_DAY_BEFORE, notBefore: local('12:00') });
    await s.reload();
    await s.feed(gameDay(s, local('06:30'), CLUB).fixes);
    assert.deepEqual(s.transitions('OUT'), OUT_ALL);
    const o = s.store.instance('OUT');
    const r = s.store.instance('RET');
    assert.ok(o.endedAt && r.startedAt && r.startedAt >= o.endedAt && r.startedAt >= local('15:00'), `started ${r.startedAt?.toISOString() ?? ''}`);
    assert.deepEqual(s.transitions('RET'), RET_ALL);
    assert.deepEqual(s.store.releases, []);
  });

  it('without one, the return (saved the day before) yields when both are due: the outbound runs first', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'OUT', serviceDate: DATE, stops: outbound, createdAt: SAVED_DAY_BEFORE });
    s.addLiveTrip({ id: 'RET', serviceDate: DATE, stops: ret, createdAt: SAVED_DAY_BEFORE });
    await s.reload();
    await s.feed(gameDay(s, local('06:46'), CLUB).fixes);
    assert.deepEqual(s.transitions('OUT'), OUT_ALL);
    assert.deepEqual(s.transitions('RET'), RET_ALL);
    assert.deepEqual(s.store.releases, []);
  });

  it('without one, a return started early at the depot is taken over once the outbound is due, before it reached a stop', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'OUT', serviceDate: DATE, stops: outbound, createdAt: SAVED_DAY_BEFORE });
    s.addLiveTrip({ id: 'RET', serviceDate: DATE, stops: ret, createdAt: SAVED_DAY_BEFORE });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:35'), { startXY: DEPOT, intervalS: 30 }).dwell(5 * 60).fixes);
    assert.equal(s.store.instance('RET').status, 'active', 'started with the first position (nothing else due)');
    await s.feed(gameDay(s, local('06:41'), DEPOT).fixes);
    assert.deepEqual(s.store.releases, ['RET']);
    assert.ok((s.store.instance('OUT').startedAt ?? new Date(0)) >= local('06:45'));
    assert.deepEqual(s.transitions('OUT'), OUT_ALL);
    assert.deepEqual(s.transitions('RET'), RET_ALL);
  });

  it('an earliest start set while the return runs (started too early, no stop reached) sends it back to planned; it runs in the afternoon', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'OUT', serviceDate: DATE, stops: outbound, createdAt: SAVED_DAY_BEFORE });
    s.addLiveTrip({ id: 'RET', serviceDate: DATE, stops: ret, createdAt: SAVED_DAY_BEFORE });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:00'), { startXY: DEPOT, intervalS: 30 }).dwell(5 * 60).fixes);
    assert.equal(s.store.instance('RET').status, 'active');
    // Staff see it and set "not before 12:00"; the engine reloads.
    s.store.instance('RET').notBefore = local('12:00');
    await s.reload();
    await s.feed(new Track(s.shape, local('06:06'), { startXY: DEPOT, intervalS: 30 }).dwell(60).fixes);
    assert.deepEqual(s.store.releases, ['RET']);
    assert.equal(s.store.instance('RET').status, 'planned', 'not completed: it runs later');
    await s.feed(gameDay(s, local('06:41'), DEPOT).fixes);
    assert.deepEqual(s.transitions('OUT'), OUT_ALL);
    assert.deepEqual(s.transitions('RET'), RET_ALL);
  });

  it('a due scheduled trip the bus is not starting (away from its route) does not keep the outbound from taking over', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:00' }]));
    s.addLiveTrip({ id: 'OUT', serviceDate: DATE, stops: outbound, createdAt: SAVED_DAY_BEFORE });
    s.addLiveTrip({ id: 'RET', serviceDate: DATE, stops: ret, createdAt: SAVED_DAY_BEFORE });
    await s.reload();
    await s.feed(new Track(s.shape, local('06:30'), { startXY: DEPOT, intervalS: 30 }).dwell(5 * 60).fixes);
    assert.equal(s.store.instance('RET').status, 'active', 'nothing due at 06:30');
    await s.feed(gameDay(s, local('06:41'), DEPOT).fixes);
    assert.deepEqual(s.store.releases, ['RET']);
    assert.deepEqual(s.transitions('OUT'), OUT_ALL);
    assert.equal(s.store.instance('T1').status, 'planned');
  });
});

describe('live trip with planned stops (itinerary)', () => {
  it('stop events in order, progress, completion; alerts for subscribers of its planned stops', async () => {
    const s = await Scenario.create(exampleRoute([]), {}, {
      subscriptions: [liveSub('A', 2), liveSub('B', 3, { trigger: 'stops', triggerValue: 1, language: 'ja' })],
    });
    s.addLiveTrip({ id: 'L2', serviceDate: DATE, stops: tourStops, title: { ja: '京都ツアー', en: 'Kyoto tour' } });
    await s.reload();
    await s.feed(tourRun(s).fixes);
    assert.deepEqual(s.transitions('L2'), ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived']);
    assert.equal(s.store.instance('L2').status, 'active', 'the last stop stays arrived until the bus leaves it');
    assert.equal(Math.round(s.store.instance('L2').progressM), 3500);
    assert.deepEqual(s.sender.kinds(), ['approaching@2', 'approaching@3']);
    const [a, b] = s.sender.sent;
    assert.equal(a?.payload.notification.title, 'Kyoto tour');
    assert.equal(a.payload.data.trip_instance_id, 'L2');
    assert.equal(a.payload.data.pattern_id, '');
    assert.equal(a.payload.data.route_id, '');
    assert.equal(a.payload.data.trip_kind, 'live');
    assert.equal(b?.payload.notification.title, '京都ツアー');
    assert.equal(s.store.deliveries.length, 2);
    // Exactly once: the same positions again after a restart send nothing more.
    await s.restart();
    await s.feed(tourRun(s).fixes);
    assert.equal(s.sender.sent.length, 2);
  });

  it('a follow of the audience\'s trips at a stop alerts like a follow of the trip; not for trips of other audiences (server#122)', async () => {
    // The loader gives each audience follow its audience's current live trips (liveTripIds).
    const s = await Scenario.create(exampleRoute([]), {}, {
      subscriptions: [
        audienceFollow('TEAM', 'live-stop-2', ['L2']),
        audienceFollow('OTHER', 'live-stop-2', ['L9']),
        audienceFollow('MUSEUM', 'live-stop-3', ['L2'], { trigger: 'stops', triggerValue: 1 }),
      ],
    });
    s.addLiveTrip({ id: 'L2', serviceDate: DATE, stops: tourStops, title: { ja: '遠征', en: 'Away game' } });
    await s.reload();
    await s.feed(tourRun(s).fixes);
    assert.deepEqual(s.sender.sent.map((m) => `${m.payload.data.subscription_id ?? ''}:${m.payload.data.kind ?? ''}@${m.payload.data.stop_sequence ?? ''}`),
      ['TEAM:approaching@2', 'MUSEUM:approaching@3']);
    const [first] = s.sender.sent;
    assert.equal(first?.payload.data.scope, 'audience');
    assert.equal(first.payload.data.trip_instance_id, 'L2');
  });

  it('delayed is measured against the planned arrival, then approaching', async () => {
    const s = await Scenario.create(exampleRoute([]), {}, { subscriptions: [liveSub('A', 2, { trigger: 'minutes', triggerValue: 1 })] });
    s.addLiveTrip({ id: 'L2', serviceDate: DATE, stops: tourStops });
    await s.reload();
    // 14 min late leaving the hotel: delayed first (ETA ≥ 10 min after the planned 09:10), then approaching.
    const t = new Track(s.shape, local('09:14'), { startXY: HOTEL, intervalS: 10 });
    t.dwell(60).goTo(TEMPLE, 30).dwell(60);
    await s.feed(t.fixes);
    assert.deepEqual(s.sender.kinds(), ['delayed@2', 'approaching@2']);
  });

  it('a planned stop added while the trip runs is followed; reached stops keep their state', async () => {
    const s = await Scenario.create(exampleRoute([]));
    s.addLiveTrip({ id: 'L2', serviceDate: DATE, stops: tourStops });
    await s.reload();
    const run = tourRun(s);
    const half = run.fixes.findIndex((f) => f.t >= local('09:15'));
    await s.feed(run.fixes.slice(0, half));
    assert.equal(s.state('L2', 2), 'arrived');
    const row = s.store.instance('L2');
    const ll = s.plane.toLonLat({ x: 0, y: 3500 });
    row.plannedStops = [...row.plannedStops, { sequence: 4, lon: ll.lon, lat: ll.lat, plannedArrival: local('09:45'), plannedDeparture: null }];
    row.stopEvents = [...row.stopEvents, { sequence: 4, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: null }];
    await s.reload();
    await s.feed(run.fixes.slice(half));
    await s.feed(new Track(s.shape, run.time, { startXY: MUSEUM, intervalS: 10 }).goTo({ x: 0, y: 3500 }, 30).dwell(60).fixes);
    assert.deepEqual(s.transitions('L2'), ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived', '3:departed', '4:arrived']);
  });

  it('cancelled by staff: a cancellation alert for every stop not yet served, with the live text', async () => {
    const s = await Scenario.create(exampleRoute([]), {}, { subscriptions: [liveSub('A', 2), liveSub('B', 3, { language: 'ja' })] });
    s.addLiveTrip({ id: 'L2', serviceDate: DATE, stops: tourStops });
    await s.reload();
    s.clock.set(local('08:00'));
    s.store.instance('L2').status = 'cancelled';
    await s.reload();
    assert.deepEqual(s.sender.kinds().sort(), ['cancelled@2', 'cancelled@3']);
    const en = s.sender.sent.find((m) => m.payload.data.subscription_id === 'A');
    const ja = s.sender.sent.find((m) => m.payload.data.subscription_id === 'B');
    assert.equal(en?.payload.notification.body, 'This trip is cancelled.');
    assert.equal(en.payload.notification.title, 'Away game');
    assert.equal(ja?.payload.notification.body, 'この運行は中止になりました。');
    // Once: another reload sends nothing.
    await s.reload();
    assert.equal(s.sender.sent.length, 2);
  });

  it('visible_until: the engine stops following the trip then, and no alerts go out after it', async () => {
    const s = await Scenario.create(exampleRoute([]), {}, { subscriptions: [liveSub('A', 3)] });
    s.addLiveTrip({ id: 'L2', serviceDate: DATE, stops: tourStops, visibleUntil: local('09:15') });
    await s.reload();
    await s.feed(tourRun(s).fixes, { tickEveryS: 60 });
    const row = s.store.instance('L2');
    assert.equal(row.status, 'completed');
    assert.ok(row.endedAt && row.endedAt <= new Date(local('09:15').getTime() + 30_000));
    assert.equal(s.state('L2', 3), 'upcoming');
    assert.deepEqual(s.sender.kinds(), []);
  });
});

describe('live trip without route or planned stops', () => {
  it('position only: linked in vehicle_state, no stop events, no alerts; completed when its day is over', async () => {
    const s = await Scenario.create(exampleRoute([]), {}, { subscriptions: [subscription('A', 2)] });
    s.addLiveTrip({ id: 'L3', serviceDate: DATE });
    await s.reload();
    await s.feed(runPattern(s, local('10:00')).fixes);
    assert.equal(s.store.instance('L3').status, 'active');
    assert.equal(s.store.vehicleState.get(VEHICLE)?.tripInstanceId, 'L3');
    assert.deepEqual(s.transitions('L3'), []);
    assert.deepEqual(s.sender.kinds(), []);
    await s.tickAt(local('24:31'));
    assert.equal(s.store.instance('L3').status, 'completed');
  });
});

describe('live trips: the first stop counts to the departure (server#123)', () => {
  it('a bus that comes early and waits at the first stop: "it leaves at 09:00", never "arrives"; "has left" when it goes', async () => {
    const s = await Scenario.create(exampleRoute([]), {}, {
      subscriptions: [liveSub('A', 1, { language: 'ja', notifyPassed: true }), liveSub('B', 2, { language: 'en', notifyPassed: true })],
    });
    s.addLiveTrip({ id: 'L2', serviceDate: DATE, stops: tourStops });
    await s.reload();
    // 08:46 two km before the hotel, there at 08:50, waits until 09:00, then to the temple.
    const t = new Track(s.shape, local('08:46'), { startXY: { x: -2000, y: 2000 }, intervalS: 10 });
    t.goTo(HOTEL, 30).dwell(10 * 60 + 30).goTo(TEMPLE, 30).dwell(60);
    await s.feed(t.fixes);
    assert.equal(s.state('L2', 1), 'departed');
    const a = s.sender.sent.filter((m) => m.payload.data.subscription_id === 'A');
    assert.deepEqual(a.map((m) => m.payload.data.kind), ['arrived', 'passed']);
    assert.match(a[0]?.payload.notification.body ?? '', /^バスが.+に来ています。09:00発です。$/);
    assert.equal(a[0]?.payload.data.scheduled_departure, local('09:00').toISOString());
    assert.match(a[1]?.payload.notification.body ?? '', /^バスは.+を出発しました。$/);
    // There at 08:50, but the rider chose 5 min before: told at 08:55, not at once.
    assert.ok(a[0].at.getTime() >= local('08:55').getTime() && a[0].at.getTime() < local('08:56').getTime(), a[0].at.toISOString());
    // The temple (a middle stop) still counts to the arrival.
    const b = s.sender.sent.filter((m) => m.payload.data.subscription_id === 'B');
    assert.equal(b[0]?.payload.data.kind, 'approaching');
    assert.match(b[0].payload.notification.body, /^The bus arrives at .+ in about \d+ min\.$/);
    assert.equal(b[0].payload.data.scheduled_departure, '');
  });
});
