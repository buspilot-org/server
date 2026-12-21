/**
 * Replay through the OsmAnd endpoint (`POST /v1/positions`), as the Traccar
 * Client SDK sends: form fields, Unix seconds, knots, one position at a time,
 * oldest first, resent until it gets a 2xx (server#41).
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../../src/http/app.ts';
import { createLogger } from '../../src/log.ts';
import { Scenario, VEHICLE, type Fix } from './harness.ts';
import { FULL_RUN, germanSchool, normalRun } from './routes.ts';

const DATE = '2026-11-24';
/** The vehicle's fixed device (a dedicated phone), long enough for /v1/positions. */
const DEVICE = `bpv-${'0f'.repeat(16)}`;

/**
 * A scenario whose vehicle's fixed device is DEVICE. Every fix is kept in
 * recent_position unless `recentPositionIntervalS` says otherwise (server#246).
 */
async function scenario(recentPositionIntervalS = 0): Promise<Scenario> {
  const s = await Scenario.create(germanSchool([{ id: 'T1', serviceDate: DATE, start: '07:30' }]), { recentPositionIntervalS });
  const v = s.store.rows.vehicles.find((x) => x.id === VEHICLE);
  assert.ok(v);
  v.deviceId = DEVICE;
  await s.reload();
  return s;
}

type App = ReturnType<typeof createApp>;

function appFor(s: Scenario, logs: string[] = []): App {
  return createApp({
    engine: s.engine, log: createLogger('debug', (l) => logs.push(l)), nowMs: () => s.clock.now().getTime(),
  });
}

/** The SDK's request for one fix (HttpUploader.kt). */
function form(s: Scenario, f: Fix, deviceId = DEVICE): string {
  const ll = s.plane.toLonLat(f.xy);
  const p = new URLSearchParams();
  p.append('id', deviceId);
  p.append('lat', String(ll.lat));
  p.append('lon', String(ll.lon));
  p.append('timestamp', String(Math.floor(f.t.getTime() / 1000)));
  p.append('accuracy', '5.0');
  p.append('altitude', '12.0');
  p.append('speed', String(Math.round((f.speedKmh / 3.6) * 1.94384 * 100) / 100));
  if (f.course !== undefined && f.course !== null) p.append('bearing', String(f.course));
  p.append('batt', '80');
  p.append('charge', 'false');
  return p.toString();
}

/** Sends fixes one by one like the SDK's queue: the clock is set to each fix time plus `latencyS`. */
async function send(s: Scenario, app: App, fixes: readonly Fix[], opts: { latencyS?: number; deviceId?: string } = {}): Promise<number[]> {
  const statuses: number[] = [];
  for (const f of fixes) {
    s.clock.set(new Date(f.t.getTime() + (opts.latencyS ?? 1) * 1000));
    const r = await app.request('/v1/positions', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form(s, f, opts.deviceId),
    });
    statuses.push(r.status);
    await s.alerts.idle();
  }
  return statuses;
}

describe('replay through the OsmAnd endpoint', () => {
  it('a full trip: same stop events as direct engine feeding, kept positions only on and after the trip', async () => {
    const s = await scenario();
    const logs: string[] = [];
    const app = appFor(s, logs);
    const track = normalRun(s, 'T1');
    const statuses = await send(s, app, track.fixes);
    assert.ok(statuses.every((x) => x === 200));
    assert.deepEqual(s.transitions('T1'), FULL_RUN);
    const trip = s.store.instance('T1');
    assert.equal(trip.status, 'completed');
    assert.equal(s.engine.metrics.positionsProcessed, track.fixes.length);

    // recent_position: every fix from the trip start on (on the trip, then
    // after it), none from the depot before departure.
    const rows = s.store.recentPositions;
    assert.ok(trip.startedAt && trip.endedAt);
    const startedAt = trip.startedAt;
    const expected = track.fixes.filter((f) => f.t >= startedAt);
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => r.fixTime >= startedAt && r.vehicleId === VEHICLE && r.tripInstanceId === 'T1'));
    assert.ok(rows.length >= expected.length - 2, 'every fix after the start is kept');
    const times = rows.map((r) => r.fixTime.getTime());
    assert.deepEqual(times, [...times].sort((a, b) => a - b), 'in fix order');
    assert.ok(rows.some((r) => r.phase === 'on_trip') && rows.some((r) => r.phase === 'after_trip'));
    assert.ok(rows.some((r) => r.fixTime.getTime() === trip.endedAt?.getTime()), 'the completing fix is kept (before the trip row: the archive reads it)');
    assert.equal(rows[0]?.shiftId, null, 'a vehicle\'s fixed device: no shift');

    // Logs: IDs and states, never coordinates.
    const ll = s.plane.toLonLat(track.fixes[40]?.xy ?? { x: 0, y: 0 });
    const all = logs.join('\n');
    assert.ok(!all.includes(String(ll.lat).slice(0, 7)) && !all.includes(String(ll.lon).slice(0, 7)));
  });

  it('with the default interval, a fix at most every 10 s is kept, and every stop and the end (server#246)', async () => {
    const s = await scenario(10);
    const app = appFor(s);
    const track = normalRun(s, 'T1');
    await send(s, app, track.fixes);
    assert.deepEqual(s.transitions('T1'), FULL_RUN);
    const trip = s.store.instance('T1');
    assert.equal(trip.status, 'completed');
    assert.ok(trip.startedAt && trip.endedAt);
    const startedAt = trip.startedAt;
    const rows = s.store.recentPositions;
    const all = track.fixes.filter((f) => f.t >= startedAt).length;
    assert.ok(rows.length > 0 && rows.length < all * 0.75, `fewer rows: ${rows.length} of ${all}`);
    const times = rows.map((r) => r.fixTime.getTime());
    for (let i = 1; i < times.length; i++) {
      const gap = ((times[i] ?? 0) - (times[i - 1] ?? 0)) / 1000;
      assert.ok(gap >= 0, 'in fix order');
      assert.ok(gap <= 15, `no long gap: ${gap} s`);
    }
    assert.ok(rows.some((r) => r.fixTime.getTime() === trip.endedAt?.getTime()), 'the completing fix is kept');
    assert.ok(rows.some((r) => r.fixTime.getTime() === startedAt.getTime()), 'the starting fix is kept');
  });

  it('positions buffered offline arrive late, in order, and are all processed and kept', async () => {
    const s = await scenario();
    const app = appFor(s);
    const fixes = normalRun(s, 'T1').fixes;
    // Mid-trip (the run starts 12 minutes early at the depot).
    const cut = fixes.findIndex((f) => f.t.getTime() >= s.tripStart('T1').getTime() + 4 * 60_000);
    assert.ok(cut > 0);
    await send(s, app, fixes.slice(0, cut));
    const keptBefore = s.store.recentPositions.length;
    // Offline for the rest of the trip: the queue is sent 15 minutes later.
    const last = fixes.at(-1);
    assert.ok(last);
    const lateS = (last.t.getTime() - (fixes[cut]?.t.getTime() ?? 0)) / 1000 + 15 * 60;
    const statuses = await send(s, app, fixes.slice(cut), { latencyS: lateS });
    assert.ok(statuses.every((x) => x === 200));
    assert.equal(s.engine.metrics.positionsDuplicate, 0);
    assert.deepEqual(s.transitions('T1'), FULL_RUN);
    assert.equal(s.store.recentPositions.length, keptBefore + (fixes.length - cut));
  });

  it('a resent position (lost answer) is processed once, also after an engine restart', async () => {
    const s = await scenario();
    let app = appFor(s);
    const fixes = normalRun(s, 'T1').fixes;
    // Mid-trip (the run starts 12 minutes early at the depot).
    const cut = fixes.findIndex((f) => f.t.getTime() >= s.tripStart('T1').getTime() + 4 * 60_000);
    assert.ok(cut > 0);
    await send(s, app, fixes.slice(0, cut));
    const kept = s.store.recentPositions.length;
    // The SDK resends the last position after a lost answer.
    await send(s, app, fixes.slice(cut - 1, cut));
    assert.equal(s.engine.metrics.positionsDuplicate, 1);
    assert.equal(s.store.recentPositions.length, kept);

    // Engine restart: vehicle_state is written at most every 30 s, so the
    // newest fixes are known only from recent_position. The phone resends
    // its last three positions: duplicates, nothing written twice.
    await s.restart();
    app = appFor(s);
    const tr = s.engine.trips.get('T1');
    assert.equal(tr?.progress.lastFixAt?.getTime(), fixes[cut - 1]?.t.getTime(), 'last fix from recent_position');
    assert.ok(tr?.progress.lastFixXY, 'and where it was');
    const writesBefore = s.store.persistCalls;
    await send(s, app, fixes.slice(cut - 3, cut));
    assert.equal(s.engine.metrics.positionsDuplicate, 3);
    assert.equal(s.store.persistCalls, writesBefore);
    await send(s, app, fixes.slice(cut));
    assert.deepEqual(s.transitions('T1'), FULL_RUN);
    assert.equal(s.store.instance('T1').status, 'completed');
  });

  it('a shift phone: kept positions carry the shift; positions from before the shift started are dropped', async () => {
    const s = await scenario();
    const phone = `bpv-${'a1'.repeat(16)}`;
    const shiftStart = new Date(s.tripStart('T1').getTime() - 5 * 60_000);
    s.store.rows.shifts.push({ id: 'shift-1', operatorId: 'op-1', vehicleId: VEHICLE, deviceId: phone, startedAt: shiftStart, plannedEndAt: null, vehicleActive: true });
    await s.reload();
    const app = appFor(s);
    const fixes = normalRun(s, 'T1').fixes;
    await send(s, app, fixes, { deviceId: phone });
    assert.equal(s.engine.metrics.positionsOutsideShift, fixes.filter((f) => f.t < shiftStart).length);
    assert.deepEqual(s.transitions('T1'), FULL_RUN);
    const rows = s.store.recentPositions;
    assert.ok(rows.length > 0);
    assert.ok(rows.every((r) => r.shiftId === 'shift-1' && r.deviceId === phone));
  });

  it('the window closes while the phone is offline: the late queue is kept after the trip (the track is rebuilt from it)', async () => {
    const s = await scenario();
    const app = appFor(s);
    const fixes = normalRun(s, 'T1').fixes;
    const cut = fixes.findIndex((f) => f.t.getTime() >= s.tripStart('T1').getTime() + 4 * 60_000);
    await send(s, app, fixes.slice(0, cut));
    // Offline; the trip window closes (scheduled end + 30 min) and the tick completes the trip.
    await s.tickAt(new Date(s.tripStart('T1').getTime() + 60 * 60_000));
    const trip = s.store.instance('T1');
    assert.equal(trip.status, 'completed');
    const endedAt = trip.endedAt;
    assert.ok(endedAt);
    const kept = s.store.recentPositions.length;
    // The queue arrives later, in order: fixes from during the trip.
    s.clock.set(new Date(endedAt.getTime() + 5 * 60_000));
    const statuses = await send(s, app, fixes.slice(cut), { latencyS: (endedAt.getTime() - (fixes[cut]?.t.getTime() ?? 0)) / 1000 + 300 });
    assert.ok(statuses.every((x) => x === 200));
    const late = s.store.recentPositions.slice(kept);
    assert.equal(late.length, fixes.length - cut, 'every late fix is kept');
    assert.ok(late.every((r) => r.phase === 'after_trip' && r.tripInstanceId === 'T1' && r.fixTime < endedAt), 'inside the trip\'s time, linked to it');
  });
});
