import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createApp } from '../../src/http/app.ts';
import { silentLogger } from '../../src/log.ts';
import { Scenario } from '../replay/harness.ts';

describe('HTTP API', () => {
  async function setup(): Promise<ReturnType<typeof createApp>> {
    const s = await Scenario.create({
      shape: [{ x: 0, y: 0 }, { x: 1000, y: 0 }],
      stops: [
        { sequence: 1, at: { x: 0, y: 0 }, arrivalOffsetS: 0, departureOffsetS: 0 },
        { sequence: 2, at: { x: 1000, y: 0 }, arrivalOffsetS: 300, departureOffsetS: 300 },
      ],
      trips: [{ id: 'T1', serviceDate: '2026-11-24', start: '07:30' }],
    });
    s.clock.set(new Date('2026-11-23T22:21:00Z'));
    return createApp({ engine: s.engine, log: silentLogger });
  }

  it('healthz', async () => {
    const app = await setup();
    const r = await app.request('/healthz');
    assert.equal(r.status, 200);
    const body = await r.json() as { status: string };
    assert.equal(body.status, 'ok');
  });

  it('404 elsewhere', async () => {
    const app = await setup();
    assert.equal((await app.request('/nothing')).status, 404);
  });
});
