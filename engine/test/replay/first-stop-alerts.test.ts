/**
 * A scheduled trip's first stop before departure (server#133): the trip
 * stays planned until the bus pulls away, so the alerts for riders there
 * come from the plan. At the rider's lead time before the scheduled
 * departure, one alert: "the bus is at <stop>, it leaves at 07:31" when the
 * bus waits there, else "planned to leave <stop> in 5 min (07:31)". A bus
 * that comes after the lead time, with nothing sent yet: "the bus is at
 * <stop>" when it comes. Exactly once per follow, trip and pass.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { serviceTime } from '../../src/core/time.ts';
import { Scenario, TZ, Track, liveFollow, subscription, type Fix } from './harness.ts';
import { STOP_M, germanSchool } from './routes.ts';

const DATE = '2026-12-07';
const TRIP = 'T1';
const local = (hhmm: string, s = 0): Date => {
  const [h, m] = hhmm.split(':').map(Number);
  return serviceTime(DATE, (h ?? 0) * 3600 + (m ?? 0) * 60 + s, TZ);
};

/** Trip 07:30 on the German School route: leaves its first stop at 07:31 (departure offset 60 s). */
async function setup(subs: Parameters<typeof subscription>[]): Promise<Scenario> {
  return Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]), {}, {
    subscriptions: subs.map((a) => subscription(...a)),
  });
}

/** Feeds fixes one by one and runs the periodic alert evaluation after each (every 30 s in main.ts). */
async function feedEvaluating(s: Scenario, fixes: readonly Fix[]): Promise<void> {
  for (const f of fixes) {
    await s.feed([f]);
    s.alerts.evaluatePlannedStarts();
    await s.alerts.idle();
  }
}

async function evaluateAt(s: Scenario, t: Date): Promise<void> {
  s.clock.set(t);
  s.alerts.evaluatePlannedStarts();
  await s.alerts.idle();
}

function sentTo(s: Scenario, id: string): typeof s.sender.sent {
  return s.sender.sent.filter((m) => m.payload.data.subscription_id === id);
}

/** Waits at the first stop from `from` until 07:31, then runs to stop 3. */
function waitThenRun(s: Scenario, from: Date): Track {
  const t = new Track(s.shape, from, { intervalS: 10 });
  t.dwell((local('07:31').getTime() - from.getTime()) / 1000);
  t.drive(STOP_M[2] - 5, 30).dwell(30);
  t.drive(STOP_M[3] - 2, 30).dwell(30);
  return t;
}

describe('a scheduled trip\'s first stop before departure (server#133)', () => {
  it('the bus waits there early: "the bus is at <stop>, leaves at 07:31" at the lead time, once', async () => {
    const s = await setup([
      ['A', 1, { language: 'ja' }],
      ['B', 1, { language: 'en' }],
      // A middle stop still counts to the arrival, once the trip runs.
      ['C', 3, { language: 'en' }],
    ]);
    await feedEvaluating(s, waitThenRun(s, local('07:18')).fixes);
    assert.equal(s.store.instance(TRIP).status, 'active');
    const a = sentTo(s, 'A');
    assert.deepEqual(a.map((m) => m.payload.data.kind), ['arrived']);
    assert.equal(a[0]?.payload.notification.body, 'バスが停留所1に来ています。07:31発です。');
    assert.equal(a[0].payload.data.scheduled_departure, local('07:31').toISOString());
    assert.equal(a[0].payload.data.trip_instance_id, TRIP);
    // There since 07:18, but the rider chose 5 min before: told at 07:26.
    assert.ok(a[0].at >= local('07:26') && a[0].at < local('07:26', 30), a[0].at.toISOString());
    assert.equal(sentTo(s, 'B')[0]?.payload.notification.body, 'The bus is at Stop 1. It leaves at 07:31.');
    assert.deepEqual(sentTo(s, 'C').map((m) => m.payload.data.kind), ['approaching']);
  });

  it('the bus waits there and its phone has paused (vehicle-app#197): still "the bus is at <stop>" at the lead time', async () => {
    const s = await setup([['A', 1, { language: 'en' }]]);
    await s.feed(new Track(s.shape, local('07:16'), { intervalS: 10 }).dwell(300).fixes, { tickEveryS: 30 });
    await s.tickAt(local('07:26'));
    await evaluateAt(s, local('07:26'));
    assert.deepEqual(sentTo(s, 'A').map((m) => m.payload.notification.body), ['The bus is at Stop 1. It leaves at 07:31.']);
  });

  it('the bus is not there at the lead time: "planned to leave in 5 min (07:31)", nothing more when it comes', async () => {
    const s = await setup([['A', 1, { language: 'ja' }], ['B', 1, { language: 'en' }]]);
    await evaluateAt(s, local('07:25', 50));
    assert.deepEqual(s.sender.sent, [], 'not before the lead time');
    await evaluateAt(s, local('07:26'));
    const a = sentTo(s, 'A');
    assert.deepEqual(a.map((m) => m.payload.data.kind), ['approaching']);
    assert.equal(a[0]?.payload.notification.body, '予定では5分後（07:31）に停留所1を出発します。');
    assert.equal(a[0].payload.data.eta, local('07:31').toISOString());
    assert.equal(a[0].payload.data.scheduled_departure, local('07:31').toISOString());
    assert.equal(a[0].payload.data.source, 'plan');
    assert.equal(sentTo(s, 'B')[0]?.payload.notification.body, 'The bus is planned to leave Stop 1 in 5 min (07:31).');
    // The bus comes at 07:29 and leaves at 07:31: already told, nothing more.
    await feedEvaluating(s, waitThenRun(s, local('07:29')).fixes);
    assert.equal(s.store.instance(TRIP).status, 'active');
    assert.deepEqual(s.sender.kinds(), ['approaching@1', 'approaching@1']);
  });

  it('the bus comes after the lead time, nothing sent yet: "the bus is at <stop>" when it comes', async () => {
    const s = await setup([]);
    // The rider follows the stop at 07:28, after the lead time; the evaluation runs before the bus comes.
    s.clock.set(local('07:28'));
    s.store.subscriptions = [subscription('A', 1, { language: 'ja' })];
    await s.alerts.reloadSubscriptions();
    // The bus comes at 07:29:30; told at once, without waiting for the periodic evaluation.
    await s.feed(waitThenRun(s, local('07:29', 30)).fixes.slice(0, 2));
    await s.alerts.idle();
    const a = sentTo(s, 'A');
    assert.deepEqual(a.map((m) => m.payload.data.kind), ['arrived']);
    assert.equal(a[0]?.payload.notification.body, 'バスが停留所1に来ています。07:31発です。');
    assert.ok(a[0].at < local('07:30'), a[0].at.toISOString());
  });

  it('"N stops before" (no stop before the first): 5 min before the departure; a longer lead counts from its minutes', async () => {
    const s = await setup([['S', 1, { trigger: 'stops', triggerValue: 2 }], ['L', 1, { triggerValue: 15 }]]);
    await evaluateAt(s, local('07:15', 50));
    assert.deepEqual(s.sender.sent, []);
    await evaluateAt(s, local('07:16'));
    assert.deepEqual(s.sender.kinds(), ['approaching@1']);
    assert.equal(sentTo(s, 'L').length, 1);
    await evaluateAt(s, local('07:25', 50));
    assert.equal(s.sender.sent.length, 1);
    await evaluateAt(s, local('07:26'));
    assert.deepEqual(sentTo(s, 'S').map((m) => m.payload.notification.body), ['The bus is planned to leave Stop 1 in 5 min (07:31).']);
  });

  it('nothing while muted, nothing once the scheduled departure has passed', async () => {
    const s = await setup([['M', 1, { mutedUntil: local('08:00') }]]);
    await evaluateAt(s, local('07:26'));
    assert.deepEqual(s.sender.sent, []);
    const late = await setup([['A', 1, {}]]);
    await evaluateAt(late, local('07:31', 10));
    assert.deepEqual(late.sender.sent, [], 'not once the scheduled departure has passed');
  });

  it('a restart does not send it again (claimed in the database)', async () => {
    const s = await setup([['A', 1, {}]]);
    await evaluateAt(s, local('07:26'));
    assert.equal(s.sender.sent.length, 1);
    await s.restart();
    await evaluateAt(s, local('07:27'));
    assert.equal(s.sender.sent.length, 1);
  });

  it('a live trip with planned stops that has not started: the plan text at the lead time', async () => {
    const s = await Scenario.create(germanSchool([]), {}, { subscriptions: [liveFollow('A', 'L1', 1, { language: 'ja' })] });
    s.addLiveTrip({
      id: 'L1', serviceDate: DATE, vehicleId: null,
      stops: [{ sequence: 1, at: { x: 0, y: 2000 }, plannedDeparture: local('09:00') }, { sequence: 2, at: { x: 2000, y: 2000 }, plannedArrival: local('09:20') }],
    });
    s.clock.set(local('08:30'));
    await s.reload();
    await evaluateAt(s, local('08:54', 50));
    assert.deepEqual(s.sender.sent, []);
    await evaluateAt(s, local('08:55'));
    assert.deepEqual(sentTo(s, 'A').map((m) => m.payload.notification.body), ['予定では5分後（09:00）に停留所1を出発します。']);
  });

  it('a cancelled trip gets the cancellation, not a departure alert', async () => {
    const s = await setup([['A', 1, {}]]);
    s.clock.set(local('07:00'));
    s.store.instance(TRIP).status = 'cancelled';
    await s.reload();
    await evaluateAt(s, local('07:26'));
    assert.deepEqual(s.sender.kinds(), ['cancelled@1']);
  });
});
