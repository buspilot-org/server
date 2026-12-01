/**
 * A pattern's stops edited in Office (server#75, server#76): the database
 * rebuilds the stop events of trips that have not started
 * (20261212100000_save_pattern_stops.sql) and the engine reloads its cache.
 * Follows are on stops, so an alert comes once, at the followed stop, under
 * the stop's new number; a running trip keeps its stops and alerts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Scenario, subscription, type Fix } from './harness.ts';
import { exampleRoute, exampleRun } from './routes.ts';

const DATE = '2026-11-24';
const T1 = [{ id: 'T1', serviceDate: DATE, start: '07:30' }];

function at(fixes: readonly Fix[], t: Date): number {
  const i = fixes.findIndex((f) => f.t >= t);
  return i < 0 ? fixes.length : i;
}

describe('pattern edits (server#76)', () => {
  it('a planned trip after a stop was removed and the rest renumbered: one alert, at the followed stop, under its new number', async () => {
    const s = await Scenario.create(exampleRoute(T1), {}, { subscriptions: [subscription('A', 5)] });
    // Office removes stop 3; stops 4, 5, 6 become 3, 4, 5. The database
    // rebuilds the planned trip's stop events from the new list.
    const rows = s.store.rows;
    rows.patternStops = rows.patternStops
      .filter((p) => p.sequence !== 3)
      .map((p) => (p.sequence > 3 ? { ...p, sequence: p.sequence - 1 } : p));
    const inst = s.store.instance('T1');
    inst.stopEvents = rows.patternStops.map((p) => ({ sequence: p.sequence, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: null }));
    await s.reload();

    await s.feed(exampleRun(s, 'T1').fixes);
    assert.deepEqual(s.sender.kinds(), ['approaching@4']);
    assert.equal(s.sender.sent[0]?.payload.data.stop_id, 'stop-5');
    assert.deepEqual(s.store.deliveries.map((d) => `${d.subscriptionId}:${d.stopSequence}:${d.kind}`), ['A:4:approaching']);
    assert.equal(s.state('T1', 5), 'departed', 'the last stop, now number 5');
  });

  it('a running trip whose times change: reloaded mid-run, no alert is repeated or missed', async () => {
    const s = await Scenario.create(exampleRoute(T1), {}, { subscriptions: [subscription('A', 3), subscription('B', 5)] });
    const fixes = exampleRun(s, 'T1').fixes;
    const half = at(fixes, new Date(s.tripStart('T1').getTime() + 4 * 60_000));
    await s.feed(fixes.slice(0, half));
    assert.deepEqual(s.sender.kinds(), ['approaching@3']);
    // Office changes the times (allowed while the trip runs); stops and
    // numbers stay. The engine reloads its cache.
    s.store.rows.patternStops = s.store.rows.patternStops.map((p) => (p.sequence >= 4
      ? { ...p, arrivalOffsetS: p.arrivalOffsetS + 120, departureOffsetS: p.departureOffsetS + 120 } : p));
    await s.reload();
    await s.feed(fixes.slice(half));
    assert.deepEqual(s.sender.kinds(), ['approaching@3', 'approaching@5']);
    assert.equal(s.state('T1', 6), 'departed');
  });
});
