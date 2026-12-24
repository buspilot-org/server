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
import { Scenario, TZ, Track, liveFollow, type LiveTripDef } from './harness.ts';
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
