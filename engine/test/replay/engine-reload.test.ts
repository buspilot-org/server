/** The engine's reload from the database, asked for during another. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Scenario } from './harness.ts';
import { germanSchool } from './routes.ts';
import { atEveryStep } from './steps.ts';

describe('a reload of the engine that is asked for during another', () => {
  it('is never lost, at whatever moment it comes, and is told to the change log once it is over', async () => {
    const s = await Scenario.create(germanSchool([{ id: 'T1', serviceDate: '2026-11-27', start: '07:30' }]));
    const told: string[] = [];
    s.engine.reloadHooks = { started: () => { told.push('started'); }, finished: (ok) => { told.push(ok ? 'finished' : 'failed'); } };
    await atEveryStep({
      start: () => s.engine.reload(),
      ask: async (steps) => {
        const vehicleId = `veh-${String(steps)}`;
        s.store.instance('T1').vehicleId = vehicleId;
        await s.engine.reload();
        assert.equal(s.engine.instanceRow('T1')?.vehicleId, vehicleId, `after ${String(steps)} steps`);
        assert.equal(told.at(-1), 'finished');
      },
    });
    told.forEach((t, i) => { assert.equal(t, i % 2 === 0 ? 'started' : 'finished', 'one at a time'); });
  });
});
