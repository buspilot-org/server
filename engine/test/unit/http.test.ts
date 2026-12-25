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

  it('healthz: routing is off, or on with its counters; a dead one does not make the engine unhealthy (server#124)', async () => {
    assert.equal(((await (await (await setup()).request('/healthz')).json()) as { routing: unknown }).routing, null);
    const s = await Scenario.create({ shape: [{ x: 0, y: 0 }, { x: 1000, y: 0 }], stops: [], trips: [] });
    const routing = { answering: false, routes: 3, noRoute: 1, failures: 3, notAsked: 7, usedRoad: 20, usedStraightLine: 9 };
    const r = await createApp({ engine: s.engine, log: silentLogger, routing: () => routing }).request('/healthz');
    const body = await r.json() as { status: string; routing: unknown };
    assert.deepEqual([r.status, body.status, body.routing], [200, 'ok', routing]);
  });

  it('healthz shows the process: start, how the last one ended and memory state, no figures (server#342)', async () => {
    const s = await Scenario.create({
      shape: [{ x: 0, y: 0 }, { x: 1000, y: 0 }],
      stops: [{ sequence: 1, at: { x: 0, y: 0 }, arrivalOffsetS: 0, departureOffsetS: 0 }, { sequence: 2, at: { x: 1000, y: 0 }, arrivalOffsetS: 300, departureOffsetS: 300 }],
      trips: [{ id: 'T1', serviceDate: '2026-11-24', start: '07:30' }],
    });
    let memory: 'ok' | 'high' = 'ok';
    const app = createApp({ engine: s.engine, log: silentLogger, process: { startedAt: '2026-12-22T01:00:00.000Z', revision: 'c'.repeat(40), lastExit: 'clean', uncleanEnds: 2, memory: () => memory } });
    const proc = async (): Promise<unknown> => ((await (await app.request('/healthz')).json()) as { process: unknown }).process;
    assert.deepEqual(await proc(), { startedAt: '2026-12-22T01:00:00.000Z', revision: 'c'.repeat(40), lastExit: 'clean', uncleanEnds: 2, memory: 'ok' });
    memory = 'high';
    assert.deepEqual(await proc(), { startedAt: '2026-12-22T01:00:00.000Z', revision: 'c'.repeat(40), lastExit: 'clean', uncleanEnds: 2, memory: 'high' });
    assert.equal((await (await app.request('/healthz')).json() as { status: string }).status, 'ok');
  });

  it('healthz says when alerts are a dry run (server#15)', async () => {
    const s = await Scenario.create({
      shape: [{ x: 0, y: 0 }, { x: 1000, y: 0 }],
      stops: [{ sequence: 1, at: { x: 0, y: 0 }, arrivalOffsetS: 0, departureOffsetS: 0 }, { sequence: 2, at: { x: 1000, y: 0 }, arrivalOffsetS: 300, departureOffsetS: 300 }],
      trips: [{ id: 'T1', serviceDate: '2026-11-24', start: '07:30' }],
    }, {}, { dryRun: true });
    const alerts = (dryRun: boolean | undefined) => async () => {
      const app = createApp({ engine: s.engine, log: silentLogger, alertMetrics: () => s.alerts.metrics, ...(dryRun === undefined ? {} : { alertsDryRun: dryRun }) });
      return ((await (await app.request('/healthz')).json()) as { alerts: Record<string, unknown> }).alerts;
    };
    assert.equal((await alerts(true)())['mode'], 'dry_run');
    assert.equal((await alerts(true)())['dryRun'], 0);
    assert.equal((await alerts(undefined)())['mode'], 'push');
  });

  it('404 elsewhere', async () => {
    const app = await setup();
    assert.equal((await app.request('/nothing')).status, 404);
  });
});
