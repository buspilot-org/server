/**
 * The last stops of a live trip in any order (server#120): a club's bus comes
 * back from an away game and drops children at the station and at the
 * club's ground; which one comes first is decided on the way. Engine and
 * alert dispatcher end to end, in-memory store.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { serviceTime } from '../../src/core/time.ts';
import type { XY } from '../../src/geo/plane.ts';
import { OPERATOR, Scenario, TZ, Track, VEHICLE, liveFollow, type Fix, type LiveTripDef } from './harness.ts';
import { exampleRoute } from './routes.ts';

const DATE = '2026-11-24';
const local = (hhmm: string): Date => {
  const [h, m] = hhmm.split(':').map(Number);
  return serviceTime(DATE, (h ?? 0) * 3600 + (m ?? 0) * 60, TZ);
};

const AWAY: XY = { x: 12_000, y: 2000 };
const STATION: XY = { x: 2000, y: 2000 };
const GROUND: XY = { x: 0, y: 4000 };
/** A road to the ground that does not come near the station. */
const BYPASS: XY = { x: 2000, y: 6000 };
const HOME: XY = { x: -3000, y: 6000 };

const stops: LiveTripDef['stops'] = [
  { sequence: 1, at: AWAY, plannedDeparture: local('16:00') },
  { sequence: 2, at: STATION, plannedArrival: local('16:20'), anyOrder: true },
  { sequence: 3, at: GROUND, plannedArrival: local('16:30'), anyOrder: true },
];

const follow = (id: string, seq: number, over = {}) => liveFollow(id, 'L', seq, { notifyPassed: true, ...over });

async function scenario(over: Partial<LiveTripDef> = {}, subscriptions = [follow('S', 2), follow('G', 3)]): Promise<Scenario> {
  const s = await Scenario.create(exampleRoute([]), {}, { subscriptions });
  s.addLiveTrip({ id: 'L', serviceDate: DATE, stops, ...over });
  await s.reload();
  return s;
}

function drive(s: Scenario): Track {
  return new Track(s.shape, local('15:58'), { startXY: AWAY, intervalS: 10 }).dwell(150);
}

/** Alerts of one follow, as kinds. */
const alertsOf = (s: Scenario, id: string): (string | undefined)[] =>
  s.sender.sent.filter((m) => m.payload.data.subscription_id === id).map((m) => m.payload.data.kind);

const etaOf = (s: Scenario, seq: number): Date | null | undefined =>
  s.engine.trips.get('L')?.progress.stops.find((x) => x.sequence === seq)?.eta;

describe('stops in any order: positions that arrive late (server#374)', () => {
  const PHONE = 'PHONE-TANAKA';

  it('after the engine closed the trip and ended the shift: kept up to the last stop, whatever the order; nothing for riders', async () => {
    const s = await scenario();
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
    await s.restart();
    s.store.rows.shifts.push({ id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: PHONE, startedAt: local('15:00'), plannedEndAt: null, vehicleActive: true });
    await s.engine.reloadShifts();
    const phone = (fixes: readonly Fix[]): Fix[] => fixes.map((f) => ({ ...f, deviceId: PHONE }));
    const start = drive(s).goTo({ x: 9000, y: 2000 }, 40);
    await s.feed(phone(start.fixes));
    const sent = s.sender.sent.length;
    // No signal for hours; in fact the bus stood in a jam and then went to the ground first.
    for (let h = 17; h <= 21 && s.store.endedShifts.length === 0; h++) await s.tickAt(local(`${h}:00`));
    const end = s.store.endedShifts[0]?.at;
    assert.ok(end);
    assert.equal(s.store.instance('L').status, 'completed');
    const on = new Track(s.shape, new Date(end.getTime() + 60_000), { startXY: { x: 9000, y: 2000 }, intervalS: 10 })
      .goTo(BYPASS, 40).goTo(GROUND, 40).dwell(90).goTo(STATION, 40);
    const last = on.time;
    const all = phone(on.dwell(90).goTo(HOME, 40).fixes);
    await s.feed(all, { latencyS: 3600 });
    const moved = s.store.endedShiftRows[0]?.endedAt;
    assert.ok(moved && moved >= last && moved.getTime() - last.getTime() < 180_000, 'the shift ends as the bus leaves the last stop');
    assert.ok(s.store.latePositions.length > 50);
    assert.equal(s.sender.sent.length, sent, 'no alerts');
  });

  it('late while the trip still runs: the stops are recorded, no arrival times stay, no alert', async () => {
    const s = await scenario();
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
    await s.restart();
    const shift = { id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: PHONE, startedAt: local('15:00') };
    s.store.rows.shifts.push({ ...shift, plannedEndAt: null, vehicleActive: true });
    await s.engine.reloadShifts();
    const track = drive(s).goTo({ x: 3500, y: 2000 }, 40);
    await s.feed(track.fixes.map((f) => ({ ...f, deviceId: PHONE })));
    assert.ok(etaOf(s, 2), 'on its way to the station');
    const sent = s.sender.sent.length;
    s.store.rows.shifts = [];
    const rest = new Track(s.shape, track.time, { startXY: { x: 3500, y: 2000 }, intervalS: 10 }).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(90).fixes;
    s.store.endedShiftRows.push({ ...shift, endedAt: local('17:00') });
    await s.engine.reloadShifts();
    await s.feed(rest.map((f) => ({ ...f, deviceId: PHONE })));
    assert.equal(s.state('L', 3), 'arrived');
    assert.equal(etaOf(s, 2), null);
    assert.equal(s.store.instance('L').stopEvents.find((e) => e.sequence === 2)?.eta, null, 'also in the database');
    assert.equal(s.sender.sent.length, sent);
  });
});

describe('stops in any order: both orders of two drop-off stops', () => {
  it('as planned (station, then ground): one approaching alert each, no stop passed, the trip ends after the last one', async () => {
    const s = await scenario();
    await s.feed(drive(s).goTo(STATION, 40).dwell(90).goTo(GROUND, 40).dwell(90).goTo(HOME, 40).fixes);
    assert.deepEqual(s.transitions('L'), ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived', '3:departed']);
    assert.equal(s.store.instance('L').status, 'completed');
    assert.deepEqual(alertsOf(s, 'S'), ['approaching', 'passed'], 'the station: coming, then "has left"');
    assert.deepEqual(alertsOf(s, 'G'), ['approaching'], 'the ground: the trip ends there');
  });

  it('the other way round (ground, then station): the same, the other stop as the last', async () => {
    const s = await scenario();
    await s.feed(drive(s).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(90).goTo(STATION, 40).dwell(90).goTo({ x: 5000, y: 0 }, 40).fixes);
    assert.deepEqual(s.transitions('L'), ['1:arrived', '1:departed', '3:arrived', '3:departed', '2:arrived', '2:departed']);
    assert.equal(s.store.instance('L').status, 'completed');
    assert.deepEqual(alertsOf(s, 'S'), ['approaching']);
    assert.deepEqual(alertsOf(s, 'G'), ['approaching', 'passed']);
    const sent = (id: string) => s.sender.sent.find((m) => m.payload.data.subscription_id === id)?.at ?? new Date(0);
    assert.ok(sent('G') < sent('S'), 'the ground is told first');
    const left = s.store.instance('L').stopEvents.find((e) => e.sequence === 3)?.arrivedAt;
    assert.ok(left && sent('S') >= left, 'the station only once it is the next one');
  });

  it('not marked, the same drive closes the station as passed: what the mark is for', async () => {
    const s = await scenario({ stops: stops.map((x) => ({ ...x, anyOrder: false })) });
    await s.feed(drive(s).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(240).goTo(STATION, 40).dwell(90).fixes);
    assert.ok(s.transitions('L').includes('2:passed'));
  });

  it('driving past the station on the way to the ground: it stays open, one approaching alert each, never "passed"', async () => {
    const s = await scenario();
    const past = drive(s).goTo(STATION, 40);
    await s.feed(past.fixes);
    assert.equal(s.state('L', 2), 'upcoming', 'near it at speed is no arrival');
    assert.ok(etaOf(s, 2), 'on its way there');
    await s.feed(new Track(s.shape, past.time, { startXY: STATION, intervalS: 10 }).goTo(GROUND, 40).dwell(90).fixes);
    assert.equal(s.state('L', 2), 'upcoming');
    assert.deepEqual(s.transitions('L'), ['1:arrived', '1:departed', '3:arrived']);
    await s.feed(new Track(s.shape, new Date(past.time.getTime() + 600_000), { startXY: GROUND, intervalS: 10 }).goTo(STATION, 40).dwell(90).fixes);
    assert.deepEqual(s.transitions('L').slice(2), ['3:arrived', '3:departed', '2:arrived']);
    assert.deepEqual(alertsOf(s, 'S'), ['approaching']);
    assert.deepEqual(alertsOf(s, 'G'), ['approaching', 'passed']);
  });

  it('positions sent again after an engine restart half-way change nothing and send nothing twice', async () => {
    const s = await scenario();
    const run = drive(s).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(90).goTo(STATION, 40).dwell(90).fixes;
    const half = run.findIndex((f) => f.xy.x === GROUND.x && f.xy.y === GROUND.y) + 6;
    await s.feed(run.slice(0, half));
    assert.equal(s.state('L', 3), 'arrived');
    await s.restart();
    await s.feed(run);
    assert.deepEqual(s.transitions('L'), ['1:arrived', '1:departed', '3:arrived', '3:departed', '2:arrived']);
    assert.deepEqual(alertsOf(s, 'S'), ['approaching']);
    assert.deepEqual(alertsOf(s, 'G'), ['approaching', 'passed']);
  });
});

describe('stops in any order: arrival times', () => {
  it('none while the order is open, one for the stop the bus is clearly on its way to, taken back when it turns away', async () => {
    const s = await scenario({}, []);
    const start = drive(s);
    await s.feed(start.fixes);
    assert.equal(etaOf(s, 2), null, 'at the away ground');
    assert.equal(etaOf(s, 3), null);
    const near = new Track(s.shape, start.time, { startXY: AWAY, intervalS: 10 }).goTo({ x: 3000, y: 2000 }, 40);
    await s.feed(near.fixes);
    assert.ok(etaOf(s, 2), '1 km before the station');
    assert.equal(etaOf(s, 3), null, 'the ground stays open');
    await s.feed(new Track(s.shape, near.time, { startXY: { x: 3000, y: 2000 }, intervalS: 10 }).goTo({ x: 2000, y: 5000 }, 40).fixes);
    assert.equal(etaOf(s, 2), null, 'turned away: no time that is no longer true');
    assert.equal(s.store.instance('L').stopEvents.find((e) => e.sequence === 2)?.eta, null, 'nor in the database');
  });

  it('the stop left has an arrival time while the bus still stands at the other one', async () => {
    const s = await scenario({}, []);
    await s.feed(drive(s).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(60).fixes);
    assert.equal(s.state('L', 3), 'arrived');
    assert.ok(etaOf(s, 2));
  });

  it('the station reached second is not "delayed" before the latest planned time of both', async () => {
    // Planned 16:20 (station) and 16:45 (ground); the station is reached at about 16:36.
    const s = await scenario({ stops: stops.map((x) => (x.sequence === 3 ? { ...x, plannedArrival: local('16:45') } : x)) });
    await s.feed(drive(s).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(600).goTo(STATION, 40).dwell(60).fixes);
    assert.equal(s.state('L', 2), 'arrived');
    assert.ok(!alertsOf(s, 'S').includes('delayed'));
  });
});

describe('stops in any order: two stops close together', () => {
  it('both are told minutes ahead although the order is open, without naming minutes', async () => {
    const s = await scenario({ stops: stops.map((x) => (x.sequence === 3 ? { ...x, at: { x: 2000, y: 2300 } } : x)) });
    await s.feed(drive(s).goTo(STATION, 40).dwell(60).fixes);
    assert.deepEqual([alertsOf(s, 'S'), alertsOf(s, 'G')], [['approaching'], ['approaching']]);
    const arrived = s.store.instance('L').stopEvents.find((e) => e.sequence === 2)?.arrivedAt;
    assert.ok(arrived);
    for (const m of s.sender.sent) {
      assert.ok(arrived.getTime() - m.at.getTime() > 60_000, 'more than a minute ahead');
      assert.equal(m.payload.data.eta, '');
      assert.doesNotMatch(m.payload.notification.body, /\d+ min/);
    }
  });
});

describe('stops in any order: the end of the trip', () => {
  it('a stop never served keeps the trip open until its window closes, 30 min after the latest planned time', async () => {
    // The ground is planned earlier than the station: the station's 16:40 counts.
    const s = await scenario({
      stops: [
        { sequence: 1, at: AWAY, plannedDeparture: local('16:00') },
        { sequence: 2, at: STATION, plannedArrival: local('16:40'), anyOrder: true },
        { sequence: 3, at: GROUND, plannedArrival: local('16:30'), anyOrder: true },
      ],
    });
    await s.feed(drive(s).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(90).goTo(HOME, 40).fixes);
    assert.equal(s.store.instance('L').status, 'active');
    await s.tickAt(local('17:05'));
    assert.equal(s.store.instance('L').status, 'active');
    await s.tickAt(local('17:11'));
    assert.equal(s.store.instance('L').status, 'completed');
    assert.equal(s.state('L', 2), 'upcoming', 'never a false "passed"');
    assert.ok(!alertsOf(s, 'S').includes('passed'));
  });
});

describe('stops in any order: the trip is ended before every stop is served (server#516)', () => {
  /** Ends the running trip as end_trip_early stores it with a stop left to serve. */
  async function endEarly(s: Scenario): Promise<void> {
    Object.assign(s.store.instance('L'), { status: 'cancelled', endedAt: s.clock.now() });
    await s.reload();
    await s.reload();
  }

  it('the rider at the open stop is told once that the bus won\'t come; the one already served hears nothing new', async () => {
    const s = await scenario();
    await s.feed(drive(s).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(90).goTo(HOME, 40).fixes);
    const served = alertsOf(s, 'G');
    await endEarly(s);
    await s.restart();
    assert.equal(alertsOf(s, 'S').filter((k) => k === 'cancelled').length, 1);
    assert.deepEqual(alertsOf(s, 'G'), served);
    const m = s.sender.sent.find((x) => x.payload.data.kind === 'cancelled');
    assert.match(m?.payload.notification.body ?? '', /途中で終了しました|has ended early/);
  });

  it('while the bus stands at the other stop: its riders are not told that the bus won\'t come', async () => {
    const s = await scenario();
    await s.feed(drive(s).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(90).fixes);
    assert.equal(s.state('L', 3), 'arrived');
    await endEarly(s);
    assert.equal(alertsOf(s, 'S').filter((k) => k === 'cancelled').length, 1);
    assert.ok(!alertsOf(s, 'G').includes('cancelled'));
  });

  it('nor are those of a second stop at the same place', async () => {
    const s = await scenario({
      stops: [
        { sequence: 1, at: AWAY, plannedDeparture: local('16:00') },
        { sequence: 2, at: STATION, plannedArrival: local('16:20'), anyOrder: true },
        { sequence: 3, at: { x: 2000, y: 2050 }, plannedArrival: local('16:40'), anyOrder: true },
        { sequence: 4, at: GROUND, plannedArrival: local('16:45'), anyOrder: true },
      ],
    }, [follow('S', 2), follow('T', 3), follow('G', 4)]);
    await s.feed(drive(s).goTo(STATION, 40).dwell(90).fixes);
    assert.deepEqual([s.state('L', 2), s.state('L', 3), s.state('L', 4)], ['arrived', 'upcoming', 'upcoming']);
    await endEarly(s);
    assert.deepEqual(['S', 'T', 'G'].map((id) => alertsOf(s, id).includes('cancelled')), [false, false, true]);
  });

  it('stops in order: everyone from the stop the bus is at on is told, as before', async () => {
    const s = await scenario({ stops: stops.map((x) => ({ ...x, anyOrder: false })) });
    await s.feed(drive(s).goTo(STATION, 40).dwell(60).fixes);
    assert.equal(s.state('L', 2), 'arrived');
    await endEarly(s);
    assert.deepEqual(['S', 'G'].map((id) => alertsOf(s, id).filter((k) => k === 'cancelled').length), [1, 1]);
  });
});

describe('stops in any order: "N stops before"', () => {
  it('counts the other open stop as one before: two stops before when the bus leaves the away ground, one before when the other is served', async () => {
    const s = await scenario({}, [
      follow('S1', 2, { trigger: 'stops', triggerValue: 1, notifyPassed: false }),
      follow('S2', 2, { trigger: 'stops', triggerValue: 2, notifyPassed: false }),
    ]);
    await s.feed(drive(s).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(90).goTo(STATION, 40).dwell(60).fixes);
    const at = (id: string) => s.sender.sent.find((m) => m.payload.data.subscription_id === id)?.at ?? new Date(0);
    assert.deepEqual([alertsOf(s, 'S1'), alertsOf(s, 'S2')], [['approaching'], ['approaching']]);
    const event = (seq: number) => s.store.instance('L').stopEvents.find((e) => e.sequence === seq)?.departedAt ?? new Date(0);
    assert.ok(Math.abs(at('S2').getTime() - event(1).getTime()) < 5000);
    assert.ok(Math.abs(at('S1').getTime() - event(3).getTime()) < 5000);
  });
});

describe('stops in any order: the bus comes back to where it started', () => {
  // School → two drop-offs → school, the last three in any order.
  const tour = (back: Date | null): LiveTripDef['stops'] => [
    { sequence: 1, at: AWAY, plannedDeparture: local('16:00') },
    { sequence: 2, at: STATION, anyOrder: true },
    { sequence: 3, at: GROUND, anyOrder: true },
    { sequence: 4, at: AWAY, plannedArrival: back, anyOrder: true },
  ];

  it('waiting there past the departure is not the return', async () => {
    const s = await scenario({ stops: tour(null) }, [follow('B', 4)]);
    await s.feed(drive(s).dwell(150).goTo(STATION, 40).dwell(60).goTo(GROUND, 40).dwell(60).goTo(AWAY, 40).dwell(60).goTo(HOME, 40).fixes);
    assert.deepEqual(s.transitions('L'), ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived', '3:departed', '4:arrived', '4:departed']);
    assert.deepEqual(alertsOf(s, 'B'), ['approaching']);
    assert.equal(s.store.instance('L').status, 'completed');
  });

  it('nor is a short way back for something forgotten', async () => {
    const s = await scenario({ stops: tour(local('18:00')) }, [follow('B', 4)]);
    await s.feed(drive(s).goTo({ x: 11_000, y: 2000 }, 40).goTo(AWAY, 40).dwell(60).goTo(STATION, 40).dwell(60).fixes);
    assert.deepEqual(s.transitions('L'), ['1:arrived', '1:departed', '2:arrived']);
    assert.equal(s.state('L', 4), 'upcoming');
  });
});

describe('stops in any order: two of three at the same place', () => {
  // The other side of the road, 50 m away, and a third stop far off.
  const three: LiveTripDef['stops'] = [
    { sequence: 1, at: AWAY, plannedDeparture: local('16:00') },
    { sequence: 2, at: STATION, plannedArrival: local('16:20'), anyOrder: true },
    { sequence: 3, at: { x: 2000, y: 2050 }, plannedArrival: local('16:40'), anyOrder: true },
    { sequence: 4, at: GROUND, plannedArrival: local('16:45'), anyOrder: true },
  ];
  const all = [follow('S', 2), follow('T', 3), follow('G', 4)];

  it('stopping at each of the two: each arrived at, one approaching alert each, the trip ends', async () => {
    const s = await scenario({ stops: three }, all);
    await s.feed(drive(s).goTo(STATION, 40).dwell(90).goTo({ x: 2000, y: 2050 }, 10).dwell(20).goTo(GROUND, 40).dwell(60).goTo(HOME, 40).fixes);
    assert.deepEqual(s.transitions('L').slice(2), ['2:arrived', '2:departed', '3:arrived', '3:departed', '4:arrived', '4:departed']);
    for (const id of ['S', 'T', 'G']) assert.equal(alertsOf(s, id).filter((k) => k === 'approaching').length, 1, id);
    assert.ok(!s.sender.sent.some((m) => m.payload.data.kind === 'delayed'));
    assert.equal(s.store.instance('L').status, 'completed');
  });

  it('stopping once for both: the second is served with the first, not passed and not left open', async () => {
    const s = await scenario({ stops: three }, all);
    await s.feed(drive(s).goTo(STATION, 40).dwell(90).goTo({ x: 1000, y: 2000 }, 40).goTo(GROUND, 40).dwell(60).goTo(HOME, 40).fixes);
    assert.deepEqual([...s.transitions('L').slice(2)].sort(), ['2:arrived', '2:departed', '3:departed', '4:arrived', '4:departed']);
    const events = s.store.instance('L').stopEvents;
    assert.deepEqual(events.find((e) => e.sequence === 3)?.arrivedAt, events.find((e) => e.sequence === 2)?.arrivedAt);
    assert.equal(alertsOf(s, 'T').filter((k) => k === 'approaching').length, 1);
    assert.equal(s.store.instance('L').status, 'completed');
  });
});

describe('stops in any order: more cases of time', () => {
  it('a stay planned for the other order does not hold up the next arrival time', async () => {
    // The ground first, long before its planned stay ends at 16:50.
    const s = await scenario({
      stops: [
        { sequence: 1, at: AWAY, plannedDeparture: local('16:00') },
        { sequence: 2, at: STATION, plannedArrival: local('16:20'), plannedDeparture: local('16:22'), anyOrder: true },
        { sequence: 3, at: GROUND, plannedArrival: local('16:30'), plannedDeparture: local('16:50'), anyOrder: true },
      ],
    });
    const there = drive(s).goTo(BYPASS, 40).goTo(GROUND, 40).dwell(60);
    await s.feed(there.fixes);
    assert.equal(s.state('L', 3), 'arrived');
    const eta = etaOf(s, 2);
    assert.ok(eta && eta.getTime() - there.time.getTime() < 10 * 60_000, 'about 3 km away');
    await s.feed(new Track(s.shape, there.time, { startXY: GROUND, intervalS: 10 }).goTo(STATION, 40).dwell(60).fixes);
    assert.ok(!alertsOf(s, 'S').includes('delayed'));
  });

  it('two stops close together are told minutes ahead also when a third one is far away', async () => {
    const s = await scenario({
      stops: [
        { sequence: 1, at: AWAY, plannedDeparture: local('16:00') },
        { sequence: 2, at: STATION, anyOrder: true },
        { sequence: 3, at: { x: 2000, y: 2400 }, anyOrder: true },
        { sequence: 4, at: { x: -8000, y: 2000 }, anyOrder: true },
      ],
    });
    await s.feed(drive(s).goTo(STATION, 40).dwell(60).fixes);
    const arrived = s.store.instance('L').stopEvents.find((e) => e.sequence === 2)?.arrivedAt;
    const told = s.sender.sent.find((m) => m.payload.data.subscription_id === 'S');
    assert.ok(arrived && told && arrived.getTime() - told.at.getTime() > 120_000);
    assert.deepEqual(alertsOf(s, 'S'), ['approaching']);
  });

  it('a drop-off of 30 s counts, whenever the positions come', async () => {
    for (const wait of [0, 3, 7]) {
      const s = await scenario({}, []);
      const road = new Track(s.shape, local('15:58'), { startXY: AWAY, intervalS: 10 }).dwell(150 + wait).goTo(STATION, 40).dwell(30).goTo(GROUND, 40);
      await s.feed(road.fixes);
      assert.equal(s.state('L', 2), 'departed', `${wait} s later`);
    }
  });

  it('the end of the trip is the latest known time, also when the last stop in the plan has none', async () => {
    const s = await scenario({
      stops: [
        { sequence: 1, at: AWAY, plannedDeparture: local('16:00') },
        { sequence: 2, at: STATION, plannedArrival: local('16:40'), anyOrder: true },
        { sequence: 3, at: GROUND, anyOrder: true },
      ],
    }, []);
    await s.feed(drive(s).goTo(STATION, 40).dwell(60).goTo(HOME, 40).fixes);
    await s.tickAt(local('17:11'));
    assert.equal(s.store.instance('L').status, 'completed');
  });
});

describe('stops in any order: more stops at the same place', () => {
  const at = (sequence: number, xy: XY, planned: string | null = null) => ({ sequence, at: xy, plannedArrival: planned === null ? null : local(planned), anyOrder: true });
  const first = { sequence: 1, at: AWAY, plannedDeparture: local('16:00') };
  const by = (m: number): XY => ({ x: 2000 - m, y: 2000 });

  it('the second is told once when the bus is at the first, also "1 stop before", without a wrong delay', async () => {
    // Planned 20 minutes apart although they are 50 m apart; the bus comes long after the first time.
    const s = await scenario({ stops: [first, at(2, STATION, '16:00'), at(3, by(50), '16:20')] }, [
      follow('M', 3), follow('N', 3, { trigger: 'stops', triggerValue: 1 }),
    ]);
    await s.feed(drive(s).goTo(STATION, 40).dwell(90).goTo(HOME, 40).fixes);
    assert.deepEqual(alertsOf(s, 'M'), ['approaching']);
    assert.deepEqual(alertsOf(s, 'N'), ['approaching']);
    assert.equal(s.store.instance('L').status, 'completed');
  });

  it('a third stop just beside them is arrived at as any other', async () => {
    const s = await scenario({ stops: [first, at(2, STATION), at(3, by(50)), at(4, by(-110)), at(5, GROUND)] }, []);
    await s.feed(drive(s).goTo(STATION, 40).dwell(60).goTo(by(-110), 20).dwell(60).goTo(GROUND, 40).dwell(60).goTo(HOME, 40).fixes);
    for (const seq of [2, 3, 4, 5]) assert.equal(s.state('L', seq), 'departed', `stop ${seq}`);
    assert.equal(s.store.instance('L').status, 'completed');
  });

  it('in a row of stops, moving on to one side leaves the other side open', async () => {
    const s = await scenario({ stops: [first, at(2, STATION), at(3, by(60)), at(4, by(120)), at(5, GROUND)] }, [follow('E', 4)]);
    const there = drive(s).goTo(by(60), 40).dwell(60).goTo(STATION, 10).dwell(60);
    await s.feed(there.fixes);
    assert.deepEqual([3, 2, 4].map((seq) => s.state('L', seq)), ['departed', 'arrived', 'upcoming']);
    assert.ok(!alertsOf(s, 'E').includes('passed'));
  });

  it('the way back is not announced while the bus is still near the start', async () => {
    const s = await scenario({ stops: [first, at(2, STATION), at(3, GROUND), at(4, { x: AWAY.x, y: AWAY.y + 40 }, '18:00')] }, [follow('B', 4)]);
    const early = drive(s).goTo({ x: 11_400, y: 2000 }, 40).goTo({ x: 12_000, y: 2030 }, 40).dwell(60);
    await s.feed(early.fixes);
    assert.deepEqual(alertsOf(s, 'B'), []);
    await s.feed(new Track(s.shape, early.time, { startXY: { x: 12_000, y: 2030 }, intervalS: 10 }).goTo(STATION, 40).dwell(60).goTo(GROUND, 40).dwell(60).goTo(AWAY, 40).dwell(60).fixes);
    assert.deepEqual(alertsOf(s, 'B'), ['approaching']);
  });
});
