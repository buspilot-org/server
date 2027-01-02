/**
 * At the last stop of a loop, the finished trip must not hide the next
 * departure (server#551): it ends once the bus has stood there long enough to
 * let everybody off, if the bus's next trip starts there.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { nextTripFromFinalStop } from '../../src/core/assigner.ts';
import type { TripInstance, TripProgress, TripRuntime } from '../../src/core/types.ts';
import { DEVICE, OPERATOR, Scenario, subscription, Track, VEHICLE, VEHICLE_2, type RouteDef, type TripDef } from './harness.ts';

const DATE = '2026-12-08';
const S = 1000;
const MIN = 60 * S;
const plus = (t: Date, ms: number): Date => new Date(t.getTime() + ms);

/** Round a block of 900 m by 300 m, from the hotel back to the hotel: 2400 m, planned in 10 min. */
function block(trips: TripDef[], end = { x: 0, y: 0 }): RouteDef {
  return {
    shape: [{ x: 0, y: 0 }, { x: 900, y: 0 }, { x: 900, y: 300 }, { x: 0, y: 300 }, end],
    stops: [
      { sequence: 1, at: { x: 0, y: 0 }, distM: 0, arrivalOffsetS: 0, departureOffsetS: 0, stopId: 'hotel' },
      { sequence: 2, at: { x: 900, y: 300 }, distM: 1200, arrivalOffsetS: 240, departureOffsetS: 300, stopId: 'station' },
      { sequence: 3, at: end, arrivalOffsetS: 600, departureOffsetS: 600, stopId: end.y === 0 ? 'hotel' : 'museum' },
    ],
    trips,
  };
}

const trip = (id: string, start: string, o: Partial<TripDef> = {}): TripDef => ({ id, serviceDate: DATE, start, ...o });

/** Runs T1 (08:00) and stops at its last stop; the track goes on from there. */
async function runFirst(s: Scenario): Promise<Track> {
  const t = new Track(s.shape, plus(s.tripStart('T1'), -MIN));
  t.dwell(60).drive(1200, 25).dwell(60).drive(s.shape.length, 25);
  await s.feed(t.fixes, { tickEveryS: 10 });
  const t2 = new Track(s.shape, t.time, { startM: s.shape.length });
  t2.dwell(10);
  await s.feed(t2.fixes, { tickEveryS: 10 });
  assert.equal(s.state('T1', 3), 'arrived');
  assert.equal(s.store.instance('T1').status, 'active', 'time to get off');
  return t2;
}

/** The bus stands where it is until then. */
async function stand(s: Scenario, t: Track, until: Date): Promise<Track> {
  const next = new Track(s.shape, t.time, { startM: s.shape.length });
  next.dwell((until.getTime() - t.time.getTime()) / S);
  await s.feed(next.fixes, { tickEveryS: 10 });
  return next;
}

const arrivedAt = (s: Scenario, id: string, seq: number): Date => {
  const a = s.store.transitions.find((x) => x.tripInstanceId === id && x.sequence === seq && x.state === 'arrived');
  assert.ok(a, `${id} arrived at ${String(seq)}`);
  return a.at;
};
const endedAfterS = (s: Scenario): number => {
  const e = s.store.instance('T1').endedAt;
  assert.ok(e, 'T1 has ended');
  return (e.getTime() - arrivedAt(s, 'T1', 3).getTime()) / S;
};

describe('replay: the next departure at the last stop of a loop (server#551)', () => {
  it('with a pause: the finished trip ends after two minutes, and the bus waits for the next one', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20')]));
    let t = await runFirst(s);
    t = await stand(s, t, plus(arrivedAt(s, 'T1', 3), 100 * S));
    assert.equal(s.store.instance('T1').status, 'active');
    assert.equal(s.engine.atStartStop('T2'), undefined);
    t = await stand(s, t, plus(t.time, MIN));
    assert.equal(s.store.instance('T1').status, 'completed');
    const after = endedAfterS(s);
    assert.ok(after >= 120 && after <= 135, `ended after ${String(after)} s`);
    assert.equal(s.engine.atStartStop('T2')?.sequence, 1);

    t = await stand(s, t, s.tripStart('T2'));
    const left = new Track(s.shape, t.time);
    left.drive(400, 25);
    await s.feed(left.fixes, { tickEveryS: 10 });
    const next = s.store.instance('T2');
    assert.equal(next.status, 'active');
    assert.ok(next.startedAt && next.startedAt.getTime() - s.tripStart('T2').getTime() <= 20 * S, 'at once');
    assert.deepEqual(s.transitions('T2'), ['1:arrived', '1:departed']);
  });

  it('the next trip comes due only later in the wait: the finished one ends then, also while the phone is silent', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:40')]));
    const t = await runFirst(s);
    await stand(s, t, plus(t.time, 5 * MIN));
    await s.tickAt(plus(s.tripStart('T2'), -15 * MIN - S));
    assert.equal(s.store.instance('T1').status, 'active');
    await s.tickAt(plus(s.tripStart('T2'), -15 * MIN + S));
    assert.equal(s.store.instance('T1').status, 'completed');
  });

  it('leaving soon, or late: a minute is enough', async () => {
    for (const start of ['08:07', '08:03']) {
      const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', start)]));
      const t = await runFirst(s);
      await stand(s, t, plus(t.time, 70 * S));
      const after = endedAfterS(s);
      assert.ok(after >= 60 && after <= 75, `${start}: ended after ${String(after)} s`);
    }
  });

  it('without a pause: the next trip starts as soon as the bus is seen leaving, and knows that it stood there', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:07')]));
    const t = await runFirst(s);
    assert.equal(s.store.instance('T1').status, 'active');
    const left = new Track(s.shape, t.time);
    left.drive(600, 25);
    await s.feed(left.fixes, { tickEveryS: 10 });
    const [done, next] = [s.store.instance('T1'), s.store.instance('T2')];
    assert.deepEqual(s.transitions('T1').at(-1), '3:departed');
    assert.ok(done.endedAt && next.startedAt);
    const fixEveryS = ((left.fixes[1]?.t.getTime() ?? 0) - (left.fixes[0]?.t.getTime() ?? 0)) / S;
    assert.ok(next.startedAt.getTime() - done.endedAt.getTime() <= fixEveryS * S, 'with the next position');
    assert.deepEqual(s.transitions('T2'), ['1:arrived', '1:departed']);
  });

  const stays = async (name: string, def: RouteDef, prepare?: (s: Scenario) => void): Promise<void> => {
    const s = await Scenario.create(def);
    prepare?.(s);
    await s.reload();
    const t = await runFirst(s);
    await stand(s, t, plus(t.time, 6 * MIN));
    assert.equal(s.store.instance('T1').status, 'active', name);
  };

  it('stays open as before without a next trip, or with one that is not its own or not due yet', async () => {
    await stays('no next trip', block([trip('T1', '08:00')]));
    await stays('not due yet', block([trip('T1', '08:00'), trip('T2', '09:00')]));
    await stays("another bus's", block([trip('T1', '08:00'), trip('T2', '08:20', { vehicleId: VEHICLE_2 })]));
    await stays('any bus may run it', block([trip('T1', '08:00'), trip('T2', '08:20', { vehicleId: null })]));
  });

  it('stays open when the next trip starts elsewhere', async () => {
    await stays('200 m away', block([trip('T1', '08:00'), trip('T2', '08:20')], { x: 0, y: 200 }));
  });

  it('a trip nobody drove before this one is not the next one', async () => {
    await stays('missed', block([trip('T0', '07:50'), trip('T1', '08:00')]), (s) => {
      // T0 was given to this bus and never started: it is still due at 08:10.
      assert.equal(s.store.instance('T0').status, 'planned');
    });
  });

  it('positions sent later, from a time without signal: the trip ends as the bus drove', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20')]));
    const t = new Track(s.shape, plus(s.tripStart('T1'), -MIN));
    t.dwell(60).drive(1200, 25).dwell(60).drive(s.shape.length, 25).dwell(40);
    const left = new Track(s.shape, t.time);
    left.drive(600, 25);
    // All of it arrives 15 min late; the tick runs in between.
    await s.feed(t.fixes, { tickEveryS: 10, latencyS: 15 * 60 });
    assert.equal(s.store.instance('T1').status, 'active');
    await s.feed(left.fixes, { tickEveryS: 10, latencyS: 15 * 60 });
    assert.equal(s.transitions('T1').at(-1), '3:departed');
  });

  it('after an engine restart during the wait, too', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20')]));
    const t = await runFirst(s);
    await s.restart();
    await stand(s, t, plus(t.time, 3 * MIN));
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.ok(s.engine.atStartStop('T2'));
  });

  it('a bus that needs a sign-in: the same driver goes on, and the shift stays open', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20')]));
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => ({ ...v, deviceId: null, signInRequired: true }));
    s.store.rows.shifts = [{
      id: 'sato', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: DEVICE, startedAt: plus(s.tripStart('T1'), -10 * MIN), plannedEndAt: null, vehicleActive: true,
    }];
    await s.restart();
    const t = await runFirst(s);
    await stand(s, t, plus(t.time, 8 * MIN));
    assert.equal(s.store.instance('T1').status, 'completed');
    assert.ok(s.engine.atStartStop('T2'));
    assert.equal(s.store.rows.shifts.length, 1);
  });

  it('the phone pauses during the wait: the bus counts as at the first stop as soon as the finished trip ends', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:25')]));
    const t = await runFirst(s);
    // No position any more from a few minutes before the next trip is due.
    await stand(s, t, plus(s.tripStart('T2'), -16 * MIN));
    await s.tickAt(plus(s.tripStart('T2'), -14 * MIN));
    assert.equal(s.store.instance('T1').status, 'completed');
    const shown = s.engine.atStartStop('T2');
    assert.equal(shown?.sequence, 1);
    assert.equal(shown.since.getTime(), arrivedAt(s, 'T1', 3).getTime());
  });

  it('moving up to a bay, or off to the depot: the next trip does not start long before its time', async () => {
    for (const [waitS, upM] of [[20, 120], [180, 45], [20, 60], [180, 120]] as const) {
      const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20')]));
      const at = await stand(s, await runFirst(s), plus(s.clock.now(), waitS * S));
      const up = new Track(s.shape, at.time);
      up.drive(upM, 15).dwell(60);
      await s.feed(up.fixes, { tickEveryS: 10 });
      assert.equal(s.store.instance('T2').status, 'planned', `${String(upM)} m after ${String(waitS)} s`);

      // And it does start from there, on time.
      const left = new Track(s.shape, s.tripStart('T2'), { startM: upM });
      left.drive(upM + 200, 25);
      await s.feed(left.fixes, { tickEveryS: 10 });
      const next = s.store.instance('T2');
      assert.ok(next.startedAt && next.startedAt.getTime() - s.tripStart('T2').getTime() <= 30 * S, 'starts on time from the bay');
      assert.equal(s.transitions('T2')[0], '1:arrived');
    }
  });

  it('a trip nobody drove does not start in place of the one that is still too early', async () => {
    // 07:50 never driven, the bus moves up at 08:12.
    let s = await Scenario.create(block([trip('T0', '07:50'), trip('T1', '08:00'), trip('T2', '08:20')]));
    let t = await stand(s, await runFirst(s), plus(s.tripStart('T1'), 12 * MIN));
    await s.feed(new Track(s.shape, t.time).drive(60, 15).dwell(30).fixes, { tickEveryS: 10 });
    assert.deepEqual(['T0', 'T2'].map((id) => s.store.instance(id).status), ['planned', 'planned']);

    // The same while the next one is not due yet.
    s = await Scenario.create(block([trip('T0', '07:50'), trip('T1', '08:00'), trip('T2', '08:40')]));
    t = await stand(s, await runFirst(s), plus(s.tripStart('T1'), 12 * MIN));
    await s.feed(new Track(s.shape, t.time).drive(120, 15).dwell(30).fixes, { tickEveryS: 10 });
    assert.deepEqual(['T0', 'T2'].map((id) => s.store.instance(id).status), ['planned', 'planned']);

    // The bus stays for the 08:20, and leaves for the 08:40 a few minutes early.
    s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20'), trip('T3', '08:40')]));
    t = await stand(s, await runFirst(s), plus(s.tripStart('T3'), -4 * MIN));
    await s.feed(new Track(s.shape, t.time).drive(600, 25).fixes, { tickEveryS: 10 });
    assert.deepEqual(['T2', 'T3'].map((id) => s.store.instance(id).status), ['planned', 'active']);
  });

  it('the last position before the silence shows the bus moving: it does not count as waiting', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:25')]));
    const t = await stand(s, await runFirst(s), plus(s.tripStart('T2'), -16 * MIN));
    await s.feed([{ t: plus(t.time, 5 * S), xy: { x: 40, y: 0 }, speedKmh: 20 }]);
    await s.tickAt(plus(s.tripStart('T2'), -13 * MIN));
    assert.equal(s.engine.atStartStop('T2'), undefined);
  });

  it('leaving early for good: the next trip starts after 150 m', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20')]));
    const t = await stand(s, await runFirst(s), plus(s.clock.now(), 3 * MIN));
    const left = new Track(s.shape, t.time);
    left.drive(500, 25);
    await s.feed(left.fixes, { tickEveryS: 10 });
    assert.equal(s.store.instance('T2').status, 'active');
  });

  it('a live trip with planned times is the next one: it goes first, and the finished trip stays open', async () => {
    await stays('live trip elsewhere', block([trip('T1', '08:00'), trip('T2', '08:20')]), (s) => {
      s.addLiveTrip({
        id: 'L', serviceDate: DATE,
        stops: [{ sequence: 1, at: { x: 5000, y: 0 }, plannedDeparture: new Date(`${DATE}T08:20:00+09:00`) }, { sequence: 2, at: { x: 9000, y: 0 } }],
      });
    });
  });

  it('a restart while the bus leaves: the queued positions tell when the trip ended', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20')]));
    const t = await runFirst(s);
    s.clock.set(plus(t.time, 4 * MIN));
    await s.restart();
    await s.tickAt(plus(t.time, 4 * MIN + 5 * S));
    assert.equal(s.store.instance('T1').status, 'active');
    const left = new Track(s.shape, t.time);
    left.drive(600, 25);
    await s.feed(left.fixes, { tickEveryS: 10, latencyS: 250 });
    assert.equal(s.transitions('T1').at(-1), '3:departed');
  });

  it('two shifts on the bus: nothing ends while it is open whose phone is the bus', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20')]));
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => ({ ...v, deviceId: null, signInRequired: true }));
    const shift = (id: string, deviceId: string) => ({
      id, operatorId: OPERATOR, vehicleId: VEHICLE, deviceId, startedAt: plus(s.tripStart('T1'), -10 * MIN), plannedEndAt: null, vehicleActive: true,
    });
    s.store.rows.shifts = [shift('sato', DEVICE)];
    await s.restart();
    const t = await runFirst(s);
    s.store.rows.shifts = [shift('sato', DEVICE), shift('tanaka', 'PHONE-TANAKA')];
    await s.engine.reloadShifts();
    await s.tickAt(plus(t.time, 5 * MIN));
    assert.equal(s.store.instance('T1').status, 'active');
    s.store.rows.shifts = [shift('sato', DEVICE)];
    await s.engine.reloadShifts();
    await s.tickAt(plus(t.time, 6 * MIN));
    assert.equal(s.store.instance('T1').status, 'active', 'until the next position of that phone');
    await s.feed([{ t: plus(t.time, 7 * MIN), xy: { x: 0, y: 0 }, speedKmh: 0 }], { tickEveryS: 10 });
    assert.equal(s.store.instance('T1').status, 'completed');
  });

  it('not while the bus is seen leaving, a stop is still open, or the drive records a line', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20')]));
    const t = await runFirst(s);
    const [first, second] = ['T1', 'T2'].map((id) => s.engine.trips.get(id));
    assert.ok(first && second);
    const next = (progress: Partial<TripProgress>, instance: Partial<TripInstance> = {}): TripRuntime | undefined => nextTripFromFinalStop(
      { ...first, instance: { ...first.instance, ...instance }, progress: { ...first.progress, ...progress } }, [second], plus(t.time, 5 * MIN), s.thresholds,
    );
    assert.equal(next({}), second);
    // The bus's next trip starts elsewhere; the one after it, from here, does not count.
    const elsewhere = { ...second, instance: { ...second.instance, startAt: plus(second.instance.startAt, -8 * MIN), pattern: second.instance.pattern && { ...second.instance.pattern, stops: second.instance.pattern.stops.slice(1) } } };
    assert.equal(nextTripFromFinalStop(first, [second, elsewhere], plus(t.time, 3 * MIN), s.thresholds), undefined);
    assert.equal(next({ finalLeaveCount: 1 }), undefined);
    assert.equal(next({ stops: first.progress.stops.map((x) => (x.sequence === 2 ? { ...x, state: 'upcoming' } : x)) }), undefined);
    assert.equal(next({}, { recording: true }), undefined);
  });

  it('a follower of the last stop is told once, and a follower of the next trip that the bus is there', async () => {
    const s = await Scenario.create(block([trip('T1', '08:00'), trip('T2', '08:20')]), {}, {
      subscriptions: [
        subscription('last', 3, { scope: 'trip', stopId: 'hotel', tripId: 'trip-T1', stopSequence: 3 }),
        subscription('next', 1, { scope: 'trip', stopId: 'hotel', tripId: 'trip-T2', stopSequence: 1 }),
      ],
    });
    const told = (id: string): string[] => s.sender.sent.filter((m) => m.payload.data.subscription_id === id).map((m) => String(m.payload.data.kind));
    const t = await runFirst(s);
    const last = told('last');
    assert.ok(last.length > 0);
    assert.deepEqual(told('next'), []);
    const before = s.store.transitions.length;
    await stand(s, t, plus(s.tripStart('T2'), -4 * MIN));
    s.alerts.evaluatePlannedStarts(); // on its own timer in main.ts
    await s.alerts.idle();
    assert.equal(s.store.transitions.length, before, 'ending the trip changes no stop');
    assert.deepEqual(told('last'), last, 'nothing more about the finished trip');
    assert.deepEqual(told('next'), ['arrived'], 'the bus is there, not only planned to leave');
  });
});
