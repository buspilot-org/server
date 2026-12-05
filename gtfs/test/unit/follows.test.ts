/**
 * Follows by ref at publish (server#174 step 3b, follows.ts): which follows
 * end or are narrowed when a stop, route or trip leaves a feed, with names
 * from the previous file and a stop nearby from the new one.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openFeed } from '../../src/feed.ts';
import type { RefFollow } from '../../src/follows.ts';
import { FeedView, followChanges, holdReason, metres } from '../../src/follows.ts';
import { buildModel } from '../../src/model.ts';
import { gtfsIdOf, refOf } from '../../src/refs.ts';
import { writeFeedFile } from '../../src/sqlite.ts';
import { minimalFeed } from '../zipbuilder.ts';

const KEY = '9000020281000-follows';
const dir = mkdtempSync(join(tmpdir(), 'follows-test-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });

const empty = () => ({ routes: new Map(), stops: new Map(), shapes: new Map(), calendars: new Map(), patterns: new Map(), trips: new Map() });

function view(name: string, files: Record<string, string>): FeedView {
  const path = join(dir, `${name}.sqlite`);
  writeFeedFile(path, {
    key: KEY, organizationId: 'org', feedId: 'follows', prefId: 28, versionId: name, fileUid: name, name: { ja: 'Test Bus' },
    timezone: 'Asia/Tokyo', operatorPgId: null,
  }, buildModel(openFeed(minimalFeed(files))), empty());
  return new FeedView(new DatabaseSync(path, { readOnly: true }), KEY);
}

// Before: S3 (served by R2's trip T2) about 140 m from S1; T1 serves S1 and S2.
const old = view('old', {
  'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\nS1,駅前,34.70000,135.20000\nS2,市役所,34.71000,135.21000\n'
    + 'S3,公園,34.70100,135.20100\nS4,港,34.80000,135.30000\n',
  'routes.txt': 'route_id,agency_id,route_long_name,route_type\nR1,A,循環線,3\nR2,A,公園線,3\n',
  'trips.txt': 'route_id,service_id,trip_id\nR1,平日,T1\nR2,平日,T2\nR1,平日,T3\n',
  'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
    + 'T1,08:00:00,08:00:00,S1,1\nT1,08:10:00,08:10:00,S2,2\n'
    + 'T2,09:00:00,09:00:00,S1,1\nT2,09:05:00,09:05:00,S3,2\n'
    + 'T3,10:00:00,10:00:00,S2,1\nT3,10:20:00,10:20:00,S4,2\n',
});
// After: S3, R2 and T2 left; T1 no longer stops at S2; S5 (about 70 m from S3) is served.
const now = view('now', {
  'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\nS1,駅前,34.70000,135.20000\nS2,市役所,34.71000,135.21000\n'
    + 'S4,港,34.80000,135.30000\nS5,公園北,34.70050,135.20050\n',
  'routes.txt': 'route_id,agency_id,route_long_name,route_type\nR1,A,循環線,3\n',
  'trips.txt': 'route_id,service_id,trip_id\nR1,平日,T1\nR1,平日,T3\n',
  'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
    + 'T1,08:00:00,08:00:00,S1,1\nT1,08:10:00,08:10:00,S4,2\n'
    + 'T3,10:00:00,10:00:00,S2,1\nT3,10:05:00,10:05:00,S5,2\nT3,10:20:00,10:20:00,S4,3\n',
});

const ref = (id: string) => refOf(KEY, id);
const follow = (id: string, scope: RefFollow['scope'], stop: string, more: Partial<RefFollow> = {}): RefFollow =>
  ({ id, scope, stopRef: ref(stop), tripRef: null, routeRefs: [], ...more });

describe('refs', () => {
  it('encode as Postgres does, and only the canonical form decodes', () => {
    assert.equal(refOf(KEY, 'a/b c'), `${KEY}:a%2Fb%20c`);
    assert.equal(refOf(KEY, "x!~*'()-_.y"), `${KEY}:x!~*'()-_.y`);
    assert.equal(gtfsIdOf(`${KEY}:a%2Fb%20c`, KEY), 'a/b c');
    assert.equal(gtfsIdOf(`${KEY}:a%2fb`, KEY), null, 'lower-case escapes are not canonical');
    assert.equal(gtfsIdOf(`${KEY}:a:b`, KEY), null);
    assert.equal(gtfsIdOf(`${KEY}:%E0%A4`, KEY), null, 'not UTF-8');
    assert.equal(gtfsIdOf('9000020281000-other:S1', KEY), null, 'another feed');
    assert.equal(gtfsIdOf(`${KEY}:`, KEY), null);
  });
});

describe('follows by ref at publish (server#174)', () => {
  it('ends, narrows or keeps each follow, and leaves joined routes that left', () => {
    const { changes, goneRouteRefs } = followChanges([
      follow('stop-kept', 'stop', 'S1'),
      follow('stop-gone', 'stop', 'S3'),
      follow('routes-narrowed', 'routes', 'S1', { routeRefs: [ref('R1'), ref('R2')] }),
      follow('routes-gone', 'routes', 'S1', { routeRefs: [ref('R2')] }),
      follow('trip-gone', 'trip', 'S1', { tripRef: ref('T2') }),
      follow('trip-skips', 'trip', 'S2', { tripRef: ref('T1') }),
      follow('trip-kept', 'trip', 'S2', { tripRef: ref('T3') }),
      follow('bogus', 'stop', 'S1', { stopRef: `${KEY}:S1:x` }),
    ], [ref('R1'), ref('R2')], now, old);

    assert.deepEqual(goneRouteRefs, [ref('R2')]);
    const by = new Map(changes.map((c) => [c.id, c]));
    assert.deepEqual([...by.keys()], ['stop-gone', 'routes-narrowed', 'routes-gone', 'trip-gone', 'trip-skips', 'bogus']);

    assert.deepEqual(by.get('stop-gone'), {
      id: 'stop-gone', reason: 'stop_removed', stop_name: { ja: '公園' }, route_names: {},
      nearby_stop_ref: ref('S5'), nearby_stop_name: { ja: '公園北' },
    }, 'a stop that left: its old name, and the closest served stop');
    assert.deepEqual(by.get('routes-narrowed'), {
      id: 'routes-narrowed', reason: 'route_removed', route_refs: [ref('R2')], stop_name: { ja: '駅前' },
      route_names: { [ref('R1')]: { ja: '循環線' }, [ref('R2')]: { ja: '公園線' } },
      nearby_stop_ref: ref('S5'), nearby_stop_name: { ja: '公園北' },
    }, 'a route that left: narrowed, with the names of all its routes');
    assert.deepEqual(by.get('routes-gone')?.route_refs, [ref('R2')]);
    assert.deepEqual(by.get('trip-gone'), {
      id: 'trip-gone', reason: 'trip_removed', stop_name: { ja: '駅前' }, trip_start_time: 9 * 3600, trip_stop_time: 9 * 3600,
    }, 'a trip that left: its times from the previous file');
    assert.deepEqual(by.get('trip-skips'), {
      id: 'trip-skips', reason: 'trip_skips_stop', stop_name: { ja: '市役所' }, trip_start_time: 8 * 3600, trip_stop_time: 8 * 3600 + 600,
      nearby_stop_ref: null, nearby_stop_name: null,
    }, 'a trip that no longer stops there: no served stop within 400 m');
    assert.equal(by.get('bogus')?.reason, 'stop_removed', 'a ref that is not canonical names no stop');
    assert.equal(by.get('bogus')?.stop_name, null);
  });

  it('works without the previous file (names from the new one, or none)', () => {
    const { changes } = followChanges([
      follow('stop-gone', 'stop', 'S3'),
      follow('routes-narrowed', 'routes', 'S1', { routeRefs: [ref('R1'), ref('R2')] }),
    ], [], now, null);
    assert.deepEqual(changes.map((c) => [c.id, c.stop_name, c.nearby_stop_ref]), [
      ['stop-gone', null, null],
      ['routes-narrowed', { ja: '駅前' }, ref('S5')],
    ]);
    assert.deepEqual(changes[1]?.route_names, { [ref('R1')]: { ja: '循環線' }, [ref('R2')]: null });
  });

  it('holds a feed where most followed stops left at once', () => {
    const many = ['S1', 'S3', 'S6', 'S7', 'S8'].map((s, i) => follow(`f${String(i)}`, 'stop', s));
    assert.deepEqual(holdReason(many, now), { followed: 5, left: 4 }, '4 of 5 followed stops are missing: held');
    assert.equal(holdReason(many.slice(0, 2), now), null, 'one stop that left is a timetable change');
    assert.equal(holdReason([...many.slice(0, 4), follow('f9', 'stop', 'S2'), follow('f10', 'stop', 'S4')], now), null,
      '3 of 6: half or less, not held');
  });

  it('measures distances in metres', () => {
    const d = metres(34.701, 135.201, 34.7005, 135.2005);
    assert.ok(d > 60 && d < 80, String(d));
  });
});
