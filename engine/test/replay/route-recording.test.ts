/**
 * A drive that records the line of a pattern (server#488): followed by its
 * stops like any live trip without a line; the positions kept for its track
 * are what the line needs. In-memory store; with the database:
 * test/db/route-recording.test.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultThresholds } from '../../src/config.ts';
import { keepForLine } from '../../src/core/recording.ts';
import { serviceTime } from '../../src/core/time.ts';
import type { XY } from '../../src/geo/plane.ts';
import { OPERATOR, Scenario, TZ, Track, VEHICLE, type Fix } from './harness.ts';
import { exampleRoute, exampleRun } from './routes.ts';

const DATE = '2026-11-24';
const local = (hhmm: string): Date => {
  const [h, m] = hhmm.split(':').map(Number);
  return serviceTime(DATE, (h ?? 0) * 3600 + (m ?? 0) * 60, TZ);
};

const DEPOT: XY = { x: -1500, y: 4000 };
const A: XY = { x: 0, y: 4000 };
const B: XY = { x: 1000, y: 4000 };
const C: XY = { x: 1000, y: 5000 };
/** A loop: the first stop is the last one too. */
const stops = [{ sequence: 1, at: A }, { sequence: 2, at: B }, { sequence: 3, at: C }, { sequence: 4, at: A }];

async function scenario(recording: boolean): Promise<Scenario> {
  const s = await Scenario.create(exampleRoute([]));
  s.addLiveTrip({ id: 'L', serviceDate: DATE, stops, recording });
  await s.reload();
  return s;
}

/** From the depot around the loop and back, a position every 4 seconds. */
function drive(s: Scenario): Track {
  return new Track(s.shape, local('10:00'), { startXY: DEPOT, intervalS: 4 })
    .goTo(A, 30).dwell(60).goTo(B, 30).dwell(60).goTo(C, 30).dwell(60).goTo({ x: 0, y: 5000 }, 30).goTo(A, 30).dwell(60).goTo(DEPOT, 30);
}

const kept = (s: Scenario): number => s.store.recentPositions.filter((r) => r.tripInstanceId === 'L' && r.phase === 'on_trip').length;

describe('a drive that records a line', () => {
  it('is followed by its stops in order, the loop too, and ends after the last one', async () => {
    const s = await scenario(true);
    await s.feed(drive(s).fixes);
    assert.deepEqual(s.transitions('L'), ['1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived', '3:departed', '4:arrived', '4:departed']);
    assert.equal(s.store.instance('L').status, 'completed');
  });

  it('every position of the moving bus is kept, those of the standing one only once', async () => {
    const s = await scenario(true);
    const fixes = drive(s).fixes;
    await s.feed(fixes);
    const ended = s.store.instance('L').endedAt;
    assert.ok(ended);
    const during = fixes.filter((f) => f.t <= ended);
    const moving = during.filter((f) => f.speedKmh > 0).length;
    // At each of the four stops at most the arrival is kept on top.
    assert.ok(kept(s) >= moving && kept(s) <= moving + 4, `${kept(s)} kept, ${moving} moving, ${during.length} in all`);
  });

  it('another live trip keeps one every 10 seconds, as before', async () => {
    const s = await scenario(false);
    const fixes = drive(s).fixes;
    await s.feed(fixes);
    assert.ok(kept(s) < fixes.length / 2, `${kept(s)} of ${fixes.length}`);
  });

  it('waits for a timetabled trip of the bus that is due', async () => {
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: DATE, start: '07:30' }]));
    s.addLiveTrip({ id: 'L', serviceDate: DATE, stops, recording: true });
    await s.reload();
    await s.feed(exampleRun(s, 'T1').fixes);
    const [trip, recording] = [s.store.instance('T1'), s.store.instance('L')];
    assert.equal(trip.status, 'completed');
    assert.ok(trip.endedAt && recording.startedAt && recording.startedAt >= trip.endedAt);
  });

  it('positions sent hours later are kept in the same way', async () => {
    const s = await scenario(true);
    const PHONE = 'PHONE-TANAKA';
    s.store.rows.vehicles = s.store.rows.vehicles.map((v) => (v.id === VEHICLE ? { ...v, deviceId: null, signInRequired: true } : v));
    await s.restart();
    s.store.rows.shifts.push({ id: 'shift-1', operatorId: OPERATOR, vehicleId: VEHICLE, deviceId: PHONE, startedAt: local('09:00'), plannedEndAt: null, vehicleActive: true });
    await s.engine.reloadShifts();
    const phone = (fixes: readonly Fix[]): Fix[] => fixes.map((f) => ({ ...f, deviceId: PHONE }));
    const first = new Track(s.shape, local('10:00'), { startXY: DEPOT, intervalS: 4 }).goTo(A, 30).dwell(60).goTo({ x: 300, y: 4000 }, 30);
    await s.feed(phone(first.fixes));
    // No signal until the engine has closed the trip and the shift.
    for (let h = 11; h <= 40 && s.store.endedShifts.length === 0; h++) await s.tickAt(new Date(local('00:00').getTime() + h * 3_600_000));
    const end = s.store.endedShifts[0]?.at;
    assert.ok(end);
    const rest = new Track(s.shape, new Date(end.getTime() + 60_000), { startXY: { x: 300, y: 4000 }, intervalS: 4 }).goTo(B, 30).dwell(120).goTo(C, 30);
    await s.feed(phone(rest.fixes), { latencyS: 3600 });
    const moving = rest.fixes.filter((f) => f.speedKmh > 0).length;
    const late = s.store.latePositions.length;
    // The first ones do not show yet that the bus is still on its trip.
    assert.ok(late >= moving - 3 && late <= moving + 1, `${late} kept, ${moving} moving, ${rest.fixes.length} in all`);
  });
});

describe('keepForLine', () => {
  const t = defaultThresholds;
  const at = (speedKmh: number, accuracyM: number | null = 5) => ({ speedKmh, accuracyM });
  it('keeps the moving bus, the first position and what happens at a stop', () => {
    assert.equal(keepForLine(at(30), 3, false, t), true);
    assert.equal(keepForLine(at(0), null, false, t), true);
    assert.equal(keepForLine(at(0), 0, true, t), true);
    assert.equal(keepForLine(at(0), 25, false, t), true, 'crept forward, or a phone without speed');
  });
  it('leaves out GPS noise of a standing bus and inaccurate positions', () => {
    assert.equal(keepForLine(at(0), 12, false, t), false);
    assert.equal(keepForLine(at(30, 80), 200, true, t), false);
    assert.equal(keepForLine(at(30, null), 200, false, t), true, 'accuracy not known');
  });
});
