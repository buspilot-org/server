/**
 * The live API's lookups of imported operators' stops, patterns and trips
 * in the timetable file (server#173): the directory and the access rules
 * answer from the file for imported operators, and never for an operator
 * claimed since the file was built.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { Directory } from '../../src/live/directory.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { ImportedLookup } from '../../src/timetables/directory.ts';
import { writeTimetableFile } from '../timetable-file.ts';

const NOW = new Date('2027-01-05T01:00:00Z');
const OP = 'op-imp';
const root = mkdtempSync(join(tmpdir(), 'live-imported-'));
const path = join(root, 'feed.sqlite');
writeTimetableFile(path, {
  key: '9000020282031-t', operatorId: OP,
  stops: [
    { gtfsId: 'S1', pgId: 'stop-1', slug: 'ekimae', name: { ja: '駅前' }, lat: 34.7, lon: 135.2 },
    { gtfsId: 'S2', pgId: 'stop-2', slug: 'byoin', name: { ja: '病院前' }, lat: 34.71, lon: 135.21 },
  ],
  route: { gtfsId: 'R1', pgId: 'route-1', name: { ja: '本線' }, shortName: '1' },
  calendar: { gtfsId: 'wd', pgId: 'cal-1', weekdays: 31, startDate: '2027-01-01', endDate: '2027-12-31' },
  pattern: { key: 'p', pgId: 'pattern-1', stops: [{ seq: 1, stop: 'S1', arrival: 0, departure: 0 }, { seq: 2, stop: 'S2', arrival: 600, departure: 600 }] },
  trips: [{ gtfsId: 'T1', pgId: 'trip-1', startTime: 28_800 }],
});
const db = new DatabaseSync(path, { readOnly: true });
after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
const lookup = new ImportedLookup(() => db);

function snapshot(imported: boolean, visibility: 'public' | 'invited_eta' = 'public'): LiveSnapshot {
  return {
    loadedAt: NOW,
    operators: [{
      id: OP, slug: 'imp', name: { ja: 'バス' }, timezone: 'Asia/Tokyo', defaultVisibility: visibility,
      feedKey: '9000020282031-t', ...(imported ? { imported: true as const } : {}),
    }],
    routes: [{ id: 'route-1', operatorId: OP, slug: 'honsen', name: { ja: '本線' }, shortName: '1', color: null, textColor: null, visibility: null, active: true }],
    stops: [], patterns: [], patternStops: [], trips: [], instances: [],
    staffRoles: [], driverVehicles: [], memberships: [], audienceRoutes: [], tripAudiences: [], subscriptions: [], followedStops: [],
    routeSlugHistory: [],
    stopSlugHistory: [{ operatorId: OP, slug: 'old-byoin', stopId: 'stop-2' }],
    operatorSlugHistory: [], printSheets: [],
    publicCodes: [{ code: 'K7Q2', kind: 'stop', operatorId: OP, targetId: 'stop-2', revoked: false }],
  };
}

describe('imported operators in the live directory (server#173)', () => {
  it('finds stops, trips and patterns in the file, with Postgres ids', () => {
    const dir = new Directory(snapshot(true), lookup);
    assert.deepEqual(dir.stop('stop-2'), {
      id: 'stop-2', operatorId: OP, slug: 'byoin', name: { ja: '病院前' }, lon: 135.21, lat: 34.71, ref: '9000020282031-t:S2',
    });
    assert.deepEqual(dir.trip('trip-1'), { id: 'trip-1', patternId: 'pattern-1', startTimeS: 28_800, headsign: null, vehicleId: null });
    assert.equal(dir.routeOfPattern('pattern-1'), 'route-1');
    assert.equal(dir.stop('stop-unknown'), undefined);
  });

  it('resolves public links and short codes, also an earlier stop slug', () => {
    const dir = new Directory(snapshot(true), lookup);
    assert.equal(dir.stopBySlug('imp', 'byoin')?.row.id, 'stop-2');
    assert.equal(dir.stopBySlug('imp', 'byoin')?.moved, false);
    const old = dir.stopBySlug('imp', 'old-byoin');
    assert.equal(old?.row.id, 'stop-2');
    assert.equal(old.moved, true);
    assert.equal(dir.byCode('stop', 'K7Q2')?.slug, 'byoin');
    assert.equal(dir.stopBySlug('imp', 'nowhere'), undefined);
  });

  it('access: a stop is as visible as the routes serving it', () => {
    assert.equal(new Directory(snapshot(true), lookup).access.stopAccess(null, 'stop-1', NOW), 2);
    assert.equal(new Directory(snapshot(true, 'invited_eta'), lookup).access.stopAccess(null, 'stop-1', NOW), 0);
    assert.equal(new Directory(snapshot(true), lookup).access.patternAccess(null, 'pattern-1'), 2);
  });

  it('an operator claimed since the file was built: nothing from the file', () => {
    const dir = new Directory(snapshot(false), lookup);
    assert.equal(dir.stop('stop-2'), undefined);
    assert.equal(dir.trip('trip-1'), undefined);
    assert.equal(dir.stopBySlug('imp', 'byoin'), undefined);
    assert.equal(dir.routeOfPattern('pattern-1'), undefined);
    assert.equal(dir.access.stopAccess(null, 'stop-1', NOW), 0);
  });

  it('without a file: nothing, and no error', () => {
    const dir = new Directory(snapshot(true), new ImportedLookup(() => null));
    assert.equal(dir.stop('stop-2'), undefined);
    assert.equal(dir.access.stopAccess(null, 'stop-1', NOW), 0);
  });
});
