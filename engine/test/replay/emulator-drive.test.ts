/**
 * server#57: on the demo route 朝便A, an emulator drive (GPS course about 0°
 * whatever the direction) held the progress from the first stop to just
 * before Motomachi, then confirmed the hold on the way back from Motomachi
 * (the sharp turn) and marked Motomachi `passed` while the bus was about to
 * stand there.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Scenario, Track, type Fix } from './harness.ts';
import { EMULATOR_DRIVE_57 } from './fixtures/emulator-drive-57.ts';
import { asabinA } from './routes.ts';

const DATE = '2026-11-30';
const ALL_SIX = [
  '1:arrived', '1:departed', '2:arrived', '2:departed', '3:arrived', '3:departed',
  '4:arrived', '4:departed', '5:arrived', '5:departed', '6:arrived', '6:departed',
];

const hms = (d: Date): string => d.toISOString().slice(11, 19);

function eventTimes(s: Scenario, tripId: string): string[] {
  return s.store.transitions.filter((x) => x.tripInstanceId === tripId).map((x) => `${x.sequence}:${x.state}@${hms(x.at)}`);
}

describe('replay: emulator drive of 朝便A (server#57)', () => {
  it('the recorded drive (a fix every 5 s): every stop arrived when the bus stood there and departed when it left, no hold', async () => {
    const def = asabinA([]);
    const s = await Scenario.create(def);
    s.clock.set(new Date(`${DATE}T01:27:00Z`));
    s.addLiveTrip({ id: 'L1', serviceDate: DATE, onPattern: true, createdAt: new Date(`${DATE}T01:27:00Z`) });
    await s.reload();

    // The stored drive starts once the trip ran; before that the emulator
    // stood at the first stop (positions outside a trip are not kept).
    const first = def.stops[0]?.at ?? { x: 0, y: 0 };
    const fixes: Fix[] = [];
    for (let i = 0; i < 12; i++) fixes.push({ t: new Date(Date.parse(`${DATE}T01:29:00Z`) + i * 5000), xy: first, speedKmh: 0, course: null });
    for (const [time, lon, lat, speedKmh, course] of EMULATOR_DRIVE_57) {
      fixes.push({ t: new Date(`${DATE}T${time}Z`), xy: s.plane.toXY({ lon, lat }), speedKmh, course });
    }

    let longestHoldS = 0;
    for (const f of fixes) {
      await s.feed([f]);
      const progress = s.engine.trips.get('L1')?.progress;
      if (progress?.status === 'active' && progress.progressAt !== null) {
        longestHoldS = Math.max(longestHoldS, (f.t.getTime() - progress.progressAt.getTime()) / 1000);
      }
    }

    assert.deepEqual(s.transitions('L1'), ALL_SIX);
    assert.deepEqual(eventTimes(s, 'L1'), [
      '1:arrived@01:29:00', '1:departed@01:30:01',
      '2:arrived@01:31:44', '2:departed@01:32:05',
      '3:arrived@01:33:23', '3:departed@01:33:43',
      '4:arrived@01:35:39', '4:departed@01:36:04',
      '5:arrived@01:38:25', '5:departed@01:38:45',
      '6:arrived@01:39:35', '6:departed@01:40:02',
    ]);
    assert.ok(longestHoldS <= 10, `progress held ${longestHoldS} s`);
    assert.equal(s.store.instance('L1').status, 'completed');
  });

  const runs = [[30, 2], [30, 1], [15, 2], [50, 1]] as const;
  for (const [speedKmh, intervalS] of runs) for (const course of ['real', 'always 0°'] as const) {
    it(`${speedKmh} km/h, a fix every ${intervalS} s, 20 s at each stop, GPS course ${course}: arrived and departed at every stop`, async () => {
      const def = asabinA([{ id: 'T1', serviceDate: DATE, start: '07:30' }]);
      const s = await Scenario.create(def);
      const dist = def.stops.map((x) => x.distM ?? 0);
      const t = new Track(s.shape, new Date(s.tripStart('T1').getTime() - 60_000), { intervalS });
      t.dwell(80);
      for (const i of [1, 2, 3, 4, 5]) t.drive(dist[i] ?? 0, speedKmh).dwell(20);
      t.goTo({ x: (def.shape[5]?.x ?? 0) - 300, y: def.shape[5]?.y ?? 0 }, 20);
      const fixes = course === 'real' ? t.fixes : t.fixes.map((f) => ({ ...f, course: f.speedKmh > 0 ? 0 : null }));

      let longestHoldS = 0;
      for (const f of fixes) {
        await s.feed([f]);
        const progress = s.engine.trips.get('T1')?.progress;
        if (progress?.status === 'active' && progress.progressAt !== null) {
          longestHoldS = Math.max(longestHoldS, (f.t.getTime() - progress.progressAt.getTime()) / 1000);
        }
      }
      assert.deepEqual(s.transitions('T1'), ALL_SIX);
      assert.ok(longestHoldS <= 6, `progress held ${longestHoldS} s`);
      // Each stop arrived at the first fix standing there.
      const standing = fixes.filter((f, i) => f.speedKmh === 0 && (fixes[i - 1]?.speedKmh ?? 0) > 0).map((f) => hms(f.t));
      const arrivals = eventTimes(s, 'T1').filter((x) => x.includes(':arrived@') && !x.startsWith('1:')).map((x) => x.split('@')[1]);
      assert.deepEqual(arrivals, standing.slice(0, 5));
    });
  }
});
