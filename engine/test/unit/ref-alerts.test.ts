/**
 * Timetable alerts of follows by ref (server#174 step 3c): a feed without
 * rows is read from the timetable file by ref, with its stop and route
 * names, and a follow by ref gets its passes like a follow by row.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { duePasses, indexTimetable, stillDue } from '../../src/alerts/timetable.ts';
import { timetablesForStops } from '../../src/timetables/alerts.ts';
import { subscription } from '../replay/harness.ts';
import type { FeedSpec } from '../timetable-file.ts';
import { writeTimetableFile } from '../timetable-file.ts';

const KEY = '9000020282031-byref';
const ref = (id: string): string => `${KEY}:${encodeURIComponent(id)}`;
const dir = mkdtempSync(join(tmpdir(), 'ref-alerts-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });

const spec = (withoutRows: boolean): FeedSpec => ({
  key: KEY, operatorId: 'op-1', withoutRows,
  stops: [
    { gtfsId: 'S1', pgId: 'stop-1', name: { ja: '駅前' }, lat: 34.7, lon: 135.2 },
    { gtfsId: 'S 2', pgId: 'stop-2', name: { ja: '病院前', en: 'Hospital' }, lat: 34.7, lon: 135.21 },
  ],
  route: { gtfsId: 'R/1', pgId: 'route-1', name: { ja: '本線' }, shortName: '1' },
  calendar: { gtfsId: 'wd', pgId: 'cal-1', weekdays: 31, startDate: '2027-01-01', endDate: '2027-12-31' },
  pattern: { key: 'p', pgId: 'pattern-1', stops: [{ seq: 1, stop: 'S1', arrival: 0, departure: 0 }, { seq: 2, stop: 'S 2', arrival: 600, departure: 600 }] },
  trips: [{ gtfsId: 'T1', pgId: 'trip-1', startTime: 9 * 3600 }],
});

function open(name: string, withoutRows: boolean): DatabaseSync {
  const path = join(dir, `${name}.sqlite`);
  writeTimetableFile(path, spec(withoutRows));
  return new DatabaseSync(path, { readOnly: true });
}

describe('timetable alerts by ref (server#174)', () => {
  const db = open('without-rows', true);
  after(() => { db.close(); });

  it('reads a feed without rows by ref, with the names of its followed stops and routes', () => {
    const t = timetablesForStops(db, [ref('S 2')]).get('op-1');
    assert.ok(t);
    assert.deepEqual(t.patterns, [{ id: `${KEY}#pattern:p`, routeId: ref('R/1'), routeRef: ref('R/1') }]);
    assert.deepEqual(t.trips, [{ id: ref('T1'), patternId: `${KEY}#pattern:p`, startTimeS: 32_400, calendarId: `${KEY}#calendar:wd`, ref: ref('T1') }]);
    assert.deepEqual(t.patternStops.map((s) => s.stopId), [undefined, ref('S 2')], 'stop ids of the followed stops only (server#211)');
    assert.deepEqual([...(t.stopNames ?? [])], [[ref('S 2'), { ja: '病院前', en: 'Hospital' }]], 'names of the followed stops only');
    assert.deepEqual(t.routes, [{ id: ref('R/1'), name: { ja: '本線' }, shortName: '1' }]);
  });

  it('finds no stop by a ref that is not canonical, of another feed, or by a Postgres id', () => {
    assert.equal(timetablesForStops(db, [`${KEY}:S 2`, '9000020282031-other:S1', 'stop-2']).size, 0);
  });

  it('keeps a feed with rows keyed by Postgres id, not by ref', () => {
    const rows = open('with-rows', false);
    try {
      const t = timetablesForStops(rows, ['stop-2', ref('S1')]).get('op-1');
      assert.ok(t);
      assert.deepEqual(t.trips.map((x) => x.id), ['trip-1']);
      assert.equal(t.stopNames, undefined);
      assert.equal(timetablesForStops(rows, [ref('S1')]).size, 0, 'a ref names no stop of a feed with rows');
    } finally {
      rows.close();
    }
  });

  it('skips a pattern without a row in a feed with rows, instead of reading the feed by ref', () => {
    open('pattern-without-row', false).close();
    const path = join(dir, 'pattern-without-row.sqlite');
    const w = new DatabaseSync(path);
    w.exec('update pattern set pg_id = null');
    w.close();
    const rows = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(timetablesForStops(rows, ['stop-2']).size, 0, 'no pattern with a row: nothing to alert');
      assert.equal(timetablesForStops(rows, [ref('S 2')]).size, 0, 'the feed has rows: its stops are not found by ref');
    } finally {
      rows.close();
    }
  });

  it('gives a follow by ref its passes: every route for scope stop, the chosen ones for routes', () => {
    const t = timetablesForStops(db, [ref('S 2')]).get('op-1');
    assert.ok(t);
    const idx = indexTimetable(t);
    const now = new Date('2027-01-04T00:06:00Z'); // Monday 09:06 JST; T1 is at S 2 at 09:10.
    const stopFollow = subscription('r', 2, { operatorId: 'op-1', stopId: ref('S 2'), routeIds: new Set(), byRef: true, allRoutes: true, timezone: 'Asia/Tokyo' });
    const [pass] = duePasses(stopFollow, idx, now, new Set());
    assert.ok(pass);
    assert.deepEqual([pass.tripId, pass.tripRef, pass.routeId, pass.serviceDate, pass.sequence, pass.at.toISOString()],
      [ref('T1'), ref('T1'), ref('R/1'), '2027-01-04', 2, '2027-01-04T00:10:00.000Z']);
    assert.ok(stillDue(pass, stopFollow, idx, now));
    assert.equal(idx.stopNames.get(ref('S 2'))?.ja, '病院前');
    assert.equal(idx.routes.get(ref('R/1'))?.shortName, '1');

    const chosen = { ...stopFollow, scope: 'routes' as const, allRoutes: false, routeIds: new Set([ref('R/1')]) };
    assert.equal(duePasses(chosen, idx, now, new Set()).length, 1);
    assert.equal(duePasses({ ...chosen, routeIds: new Set([ref('R9')]) }, idx, now, new Set()).length, 0, 'another route');
    const trip = { ...stopFollow, scope: 'trip' as const, tripId: ref('T1') };
    assert.equal(duePasses(trip, idx, now, new Set()).length, 1);
    assert.equal(duePasses({ ...trip, tripId: ref('T2') }, idx, now, new Set()).length, 0, 'another trip');

    // "1 stop before" still has the times of the stop before, which has no stop id (server#211).
    const [early] = duePasses({ ...stopFollow, trigger: 'stops', triggerValue: 1 }, idx, now, new Set());
    assert.equal(early?.triggerAt.toISOString(), new Date(Date.UTC(2027, 0, 4, 0, 0) + (t.patternStops[0]?.departureOffsetS ?? NaN) * 1000).toISOString());
  });
});
