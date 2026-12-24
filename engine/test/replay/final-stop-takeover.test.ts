/**
 * Taking over a bus that is parked at its final stop (server#436): the trip
 * is still active then and completes in the new driver's time, but the driver
 * before ran it, so it does not end the new driver's shift. Replayed through
 * positions, shift reloads and ticks.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ShiftRow } from '../../src/store/store.ts';
import { OPERATOR, Scenario, VEHICLE, VEHICLE_2, type Fix } from './harness.ts';
import { exampleRoute, exampleRun } from './routes.ts';

const D30 = '2026-11-30';
const D1 = '2026-12-01';
const TANAKA = 'PHONE-TANAKA';
const SATO = 'PHONE-SATO';
const FINAL_STOP = 6;
const jst = (day: string, time: string): Date => new Date(`${day}T${time}:00+09:00`);
const plus = (t: Date, min: number): Date => new Date(t.getTime() + min * 60_000);

function shift(o: Pick<ShiftRow, 'id' | 'deviceId' | 'startedAt'> & Partial<ShiftRow>): ShiftRow {
  return { operatorId: OPERATOR, vehicleId: VEHICLE_2, plannedEndAt: null, vehicleActive: true, ...o };
}

async function setShifts(s: Scenario, shifts: ShiftRow[]): Promise<void> {
  s.store.rows.shifts = shifts;
  await s.engine.reloadShifts();
}

/** All trips are Bus 2's. Sato's shift is open there, Tanaka's on Bus 1 if they have one. */
async function setup(trips: { id: string; serviceDate: string; start: string }[], o: { signIn?: boolean; tanakaFrom?: Date } = {}): Promise<Scenario> {
  const s = await Scenario.create(exampleRoute(trips.map((t) => ({ ...t, vehicleId: VEHICLE_2 }))));
  s.store.rows.vehicles = s.store.rows.vehicles.map((v) => ({ ...v, deviceId: null, signInRequired: o.signIn ?? true }));
  await s.restart();
  const first = trips[0];
  assert.ok(first);
  await setShifts(s, [
    shift({ id: 'sato', deviceId: SATO, startedAt: plus(s.tripStart(first.id), -10) }),
    ...(o.tanakaFrom ? [shift({ id: 'tanaka', deviceId: TANAKA, vehicleId: VEHICLE, startedAt: o.tanakaFrom })] : []),
  ]);
  return s;
}

/** A run of the trip in parts: to the middle of the route, on to the final stop (parked there), and away from it. */
function parts(s: Scenario, tripId: string): { toMiddle: Fix[]; toEnd: Fix[]; leaving: Fix[] } {
  const all = exampleRun(s, tripId).fixes;
  const middle = all.findIndex((f) => f.xy.x > 2000);
  const away = all.findIndex((f) => f.xy.y > 0);
  return { toMiddle: all.slice(0, middle), toEnd: all.slice(middle, away), leaving: all.slice(away) };
}

const by = (fixes: Fix[], deviceId: string, laterMin = 0): Fix[] => fixes.map((f) => ({ ...f, t: plus(f.t, laterMin), deviceId }));

/** Sato drives the trip to its final stop and parks; when the last position came. */
async function satoParks(s: Scenario, tripId: string): Promise<Date> {
  const { toMiddle, toEnd } = parts(s, tripId);
  await s.feed(by([...toMiddle, ...toEnd], SATO));
  assert.equal(s.store.instance(tripId).status, 'active');
  assert.equal(s.state(tripId, FINAL_STOP), 'arrived');
  const last = toEnd.at(-1);
  assert.ok(last);
  return last.t;
}

/** Sato's shift is over and Tanaka starts one on Bus 2. */
const startOnBus2 = (s: Scenario, at: Date): Promise<void> => setShifts(s, [shift({ id: 'tanaka', deviceId: TANAKA, startedAt: at })]);

/** Sato's shift is over and Tanaka uses "Change bus": from Bus 1 to Bus 2. */
async function changeToBus2(s: Scenario, at: Date): Promise<void> {
  const tanaka = s.store.rows.shifts.find((r) => r.id === 'tanaka');
  assert.ok(tanaka);
  s.store.leftBuses = [{ shiftId: 'tanaka', vehicleId: VEHICLE, from: tanaka.startedAt, to: at }];
  await setShifts(s, [{ ...tanaka, vehicleId: VEHICLE_2, vehicleSince: at }]);
}

/** Tanaka's phone keeps sending from the depot; the shift stays open. */
async function staysOpen(s: Scenario, from: Date): Promise<void> {
  for (const min of [10, 31, 32, 60, 120]) {
    const t = plus(from, min);
    assert.deepEqual(await s.feed([{ t, xy: { x: 4000, y: 5000 }, speedKmh: 0, deviceId: TANAKA }]), ['processed']);
    await s.tickAt(t);
    assert.deepEqual(s.store.endedShifts, [], `${min} minutes later`);
  }
}

async function endsAfterMargin(s: Scenario, id: string, endedAt: Date): Promise<void> {
  await s.tickAt(plus(endedAt, 29));
  assert.deepEqual(s.store.endedShifts, []);
  await s.tickAt(plus(endedAt, 30));
  assert.deepEqual(s.store.endedShifts, [{ id, at: plus(endedAt, 30) }]);
}

function endOf(s: Scenario, tripId: string): Date {
  const row = s.store.instance(tripId);
  assert.equal(row.status, 'completed');
  assert.ok(row.endedAt);
  return row.endedAt;
}

describe('taking over a bus parked at its final stop (server#436)', () => {
  const T1 = { id: 'T1', serviceDate: D30, start: '10:30' };
  const takeovers = [
    { how: 'a new shift', take: startOnBus2, tanakaFrom: undefined },
    { how: '"Change bus"', take: changeToBus2, tanakaFrom: jst(D30, '08:00') },
  ];

  for (const { how, take, tanakaFrom } of takeovers) {
    const start = (signIn = true): Promise<Scenario> => setup([T1], { signIn, ...(tanakaFrom ? { tanakaFrom } : {}) });

    it(`${how}: the trip completes at the next tick and does not end the shift`, async () => {
      const s = await start();
      const at = plus(await satoParks(s, 'T1'), 1);
      await take(s, at);
      await s.tickAt(plus(at, 0.5));
      assert.deepEqual(endOf(s, 'T1'), plus(at, 0.5), 'in the new driver\'s time');
      await staysOpen(s, at);
      // Forgotten without signal, it still ends.
      await s.tickAt(plus(at, 240));
      assert.deepEqual(s.store.endedShifts.map((e) => e.id), ['tanaka']);
    });

    it(`${how}: the trip completes when the new driver drives off, and does not end the shift`, async () => {
      // Without sign-in the trip waits until the bus leaves the final stop.
      const s = await start(false);
      const at = plus(await satoParks(s, 'T1'), 1);
      await take(s, at);
      await s.tickAt(plus(at, 0.5));
      assert.equal(s.store.instance('T1').status, 'active');
      await s.feed(by(parts(s, 'T1').leaving, TANAKA, 3));
      const endedAt = endOf(s, 'T1');
      assert.ok(endedAt > at);
      await staysOpen(s, endedAt);
    });

    it(`${how}: also after an engine restart`, async () => {
      const s = await start(false);
      const at = plus(await satoParks(s, 'T1'), 1);
      await take(s, at);
      await s.feed(by(parts(s, 'T1').leaving, TANAKA, 3));
      const endedAt = endOf(s, 'T1');
      await s.restart();
      await s.engine.reloadShifts();
      await staysOpen(s, endedAt);
    });

    it(`${how} halfway: the trip is the new driver's and ends the shift after the margin`, async () => {
      const s = await start();
      const { toMiddle, toEnd, leaving } = parts(s, 'T1');
      await s.feed(by(toMiddle, SATO));
      const at = toMiddle.at(-1)?.t;
      assert.ok(at);
      await take(s, plus(at, 0.05));
      await s.feed(by([...toEnd, ...leaving], TANAKA));
      await endsAfterMargin(s, 'tanaka', endOf(s, 'T1'));
    });
  }

  it('after a restart, also a bus last seen still rolling into the final stop', async () => {
    const s = await setup([T1]);
    const { toMiddle, toEnd } = parts(s, 'T1');
    const near = toEnd.findIndex((f) => f.xy.x > 3975);
    await s.feed(by([...toMiddle, ...toEnd.slice(0, near + 1)], SATO));
    assert.equal(s.state('T1', FINAL_STOP), 'upcoming');
    const at = plus(toEnd[near]?.t ?? new Date(NaN), 1);
    await startOnBus2(s, at);
    await s.tickAt(plus(at, 0.5));
    endOf(s, 'T1');
    await s.restart();
    await s.engine.reloadShifts();
    await staysOpen(s, at);
  });

  describe('the bus was last seen still rolling into the final stop, then the engine restarts (server#440)', () => {
    /** Sato's phone sends nothing more from 25 m before the final stop, faster than an arrival; Tanaka's shift starts a minute later. */
    async function rolledIn(s: Scenario, o: { restartFirst?: boolean } = {}): Promise<Date> {
      const { toMiddle, toEnd } = parts(s, 'T1');
      const near = toEnd.findIndex((f) => f.xy.x > 3970);
      await s.feed(by([...toMiddle, ...toEnd.slice(0, near + 1)], SATO));
      assert.equal(s.state('T1', FINAL_STOP), 'upcoming');
      const at = plus(toEnd[near]?.t ?? new Date(NaN), 1);
      if (o.restartFirst === true) await restart(s);
      await startOnBus2(s, at);
      return at;
    }
    const restart = async (s: Scenario): Promise<void> => {
      await s.restart();
      await s.engine.reloadShifts();
    };
    const parkedAt = (x: number, t: Date): Fix => ({ t, xy: { x, y: 0 }, speedKmh: 0, deviceId: TANAKA });

    for (const x of [3990, 3955]) {
      it(`the new driver's phone sends from ${4000 - x} m before it, and the trip completes before the restart`, async () => {
        const s = await setup([T1]);
        const at = await rolledIn(s);
        await s.feed([parkedAt(x, plus(at, 0.2)), parkedAt(x, plus(at, 0.3))]);
        await s.tickAt(plus(at, 0.5));
        endOf(s, 'T1');
        await restart(s);
        await staysOpen(s, at);
      });
    }

    it('restarted while the trip is active: it completes at the next tick', async () => {
      const s = await setup([T1]);
      const at = await rolledIn(s, { restartFirst: true });
      await s.tickAt(plus(at, 0.5));
      assert.deepEqual(endOf(s, 'T1'), plus(at, 0.5));
      await staysOpen(s, at);
    });

    it('restarted while the trip is active, and the new driver drives off', async () => {
      const s = await setup([T1], { signIn: false });
      const at = await rolledIn(s, { restartFirst: true });
      await s.feed([parkedAt(3990, plus(at, 0.2)), ...by(parts(s, 'T1').leaving, TANAKA, 3)]);
      const endedAt = endOf(s, 'T1');
      await restart(s);
      await staysOpen(s, endedAt);
    });

    it('the new driver drives off without a position from the parked bus', async () => {
      const s = await setup([T1], { signIn: false });
      await rolledIn(s);
      await s.feed(by(parts(s, 'T1').leaving, TANAKA, 3));
      const endedAt = endOf(s, 'T1');
      await restart(s);
      await staysOpen(s, endedAt);
    });

    it('a night trip of the driver before does not make it a night shift', async () => {
      const s = await setup([
        { id: 'T1', serviceDate: D30, start: '25:00' }, { id: 'T2', serviceDate: D1, start: '03:30' }, { id: 'T3', serviceDate: D1, start: '15:00' },
      ]);
      const at = await rolledIn(s);
      await s.feed([parkedAt(3990, plus(at, 0.2))]);
      await s.tickAt(plus(at, 0.5));
      await restart(s);
      await s.feed(by(exampleRun(s, 'T2').fixes, TANAKA));
      await s.tickAt(plus(endOf(s, 'T2'), 31));
      assert.deepEqual(s.store.endedShifts, []);
    });
  });

  it('a trip saved before server#440, its progress time moved on by the new driver\'s phone: the arrival counts', async () => {
    const s = await setup([T1], { signIn: false });
    const at = plus(await satoParks(s, 'T1'), 1);
    await startOnBus2(s, at);
    await s.feed(by(parts(s, 'T1').leaving, TANAKA, 3));
    const endedAt = endOf(s, 'T1');
    assert.equal(s.state('T1', FINAL_STOP), 'departed');
    s.store.instance('T1').progressAt = plus(at, 0.5);
    await s.restart();
    await s.engine.reloadShifts();
    await staysOpen(s, endedAt);
  });

  it('taken over halfway and never seen at the final stop: still the new driver\'s trip after a restart', async () => {
    const s = await setup([T1]);
    const { toMiddle } = parts(s, 'T1');
    await s.feed(by(toMiddle, SATO));
    const at = plus(toMiddle.at(-1)?.t ?? new Date(NaN), 0.05);
    await startOnBus2(s, at);
    // The window closes with the bus still on the way.
    let t = at;
    while (s.store.instance('T1').status === 'active') await s.tickAt((t = plus(t, 1)));
    const endedAt = endOf(s, 'T1');
    await s.restart();
    await s.engine.reloadShifts();
    // It sends again, so that only its last trip can end the shift.
    await s.feed([{ t: plus(endedAt, 29), xy: { x: 4000, y: 5000 }, speedKmh: 0, deviceId: TANAKA }]);
    await endsAfterMargin(s, 'tanaka', endedAt);
  });

  it('the wrong bus for a moment: the trip still waits for its driver to leave the final stop', async () => {
    const s = await setup([T1]);
    const parked = await satoParks(s, 'T1');
    const [sato] = s.store.rows.shifts;
    assert.ok(sato);
    s.store.leftBuses = [
      { shiftId: 'sato', vehicleId: VEHICLE_2, from: sato.startedAt, to: plus(parked, 1) },
      { shiftId: 'sato', vehicleId: VEHICLE, from: plus(parked, 1), to: plus(parked, 2) },
    ];
    await setShifts(s, [{ ...sato, vehicleSince: plus(parked, 2) }]);
    await s.tickAt(plus(parked, 2.5));
    assert.equal(s.store.instance('T1').status, 'active');
  });

  it('the pause before a trip of the next service day counts from the bus\'s last trip, whoever ran it', async () => {
    const s = await setup([{ id: 'T1', serviceDate: D30, start: '23:20' }, { id: 'T2', serviceDate: D1, start: '03:30' }], { signIn: false });
    const at = plus(await satoParks(s, 'T1'), 1);
    assert.ok(at < jst(D1, '00:00'));
    await startOnBus2(s, at);
    await s.feed(by(parts(s, 'T1').leaving, TANAKA, 60));
    const endedAt = endOf(s, 'T1');
    assert.ok(endedAt > jst(D1, '00:30'));
    await s.tickAt(plus(endedAt, 125));
    assert.deepEqual(s.store.endedShifts, [], 'parked without signal before the trip');
  });

  it('the driver who drove it keeps the rule: the shift ends 30 minutes after its own last trip', async () => {
    const s = await setup([T1]);
    await satoParks(s, 'T1');
    await s.feed(by(parts(s, 'T1').leaving, SATO));
    await endsAfterMargin(s, 'sato', endOf(s, 'T1'));
  });

  it('a trip the new driver runs after the takeover ends the shift after the margin', async () => {
    const s = await setup([T1, { id: 'T2', serviceDate: D30, start: '13:00' }]);
    const at = plus(await satoParks(s, 'T1'), 1);
    await startOnBus2(s, at);
    await s.tickAt(plus(at, 0.5));
    await s.feed(by(exampleRun(s, 'T2').fixes, TANAKA));
    await endsAfterMargin(s, 'tanaka', endOf(s, 'T2'));
  });

  it('a night trip of the driver before does not make it a night shift: the afternoon trip is left', async () => {
    const s = await setup([
      { id: 'T1', serviceDate: D30, start: '25:00' }, { id: 'T2', serviceDate: D1, start: '03:30' }, { id: 'T3', serviceDate: D1, start: '15:00' },
    ]);
    const at = plus(await satoParks(s, 'T1'), 1);
    await startOnBus2(s, at);
    await s.feed(by(parts(s, 'T1').leaving, TANAKA, 3));
    endOf(s, 'T1');
    await s.restart();
    await s.engine.reloadShifts();
    await s.feed(by(exampleRun(s, 'T2').fixes, TANAKA));
    await s.tickAt(plus(endOf(s, 'T2'), 31));
    assert.deepEqual(s.store.endedShifts, []);
  });
});
