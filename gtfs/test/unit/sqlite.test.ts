import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openFeed } from '../../src/feed.ts';
import { silentLogger } from '../../src/log.ts';
import { mergeFeedFiles } from '../../src/merge.ts';
import { dropStaleWork } from '../../src/timetables.ts';
import { buildModel } from '../../src/model.ts';
import type { ImportModel } from '../../src/model.ts';
import type { FeedMeta, PgIds } from '../../src/sqlite.ts';
import { SCHEMA_VERSION, countRows, packPoints, unpackPoints, writeFeedFile } from '../../src/sqlite.ts';
import type { Manifest } from '../../src/timetables.ts';
import { replacedBuilds } from '../../src/timetables.ts';
import { minimalFeed } from '../zipbuilder.ts';

const dir = mkdtempSync(join(tmpdir(), 'sqlite-test-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });

const twoTrips = {
  'shapes.txt': 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\nSH1,34.70,135.00,1\nSH1,34.71,135.01,2\n',
  'trips.txt': 'route_id,service_id,trip_id,shape_id\nR1,平日,T1,SH1\nR1,平日,T2,\n',
  'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
    + 'T1,08:00:00,08:00:00,S1,1\nT1,08:10:00,08:10:00,S2,2\n'
    + 'T2,09:00:00,09:00:00,S2,1\nT2,09:12:00,09:12:00,S1,2\n',
  'calendar_dates.txt': 'service_id,date,exception_type\n平日,20261223,2\n',
};

const model = (): ImportModel => buildModel(openFeed(minimalFeed(twoTrips)));

function pgIdsOf(m: ImportModel, prefix: string): PgIds {
  return {
    routes: new Map(m.routes.map((r) => [r.gtfsId, `${prefix}-r-${r.gtfsId}`])),
    stops: new Map(m.stops.map((s) => [s.gtfsId, `${prefix}-s-${s.gtfsId}`])),
    shapes: new Map(m.shapes.map((s) => [s.gtfsId, `${prefix}-sh`])),
    calendars: new Map(m.calendars.map((c) => [c.gtfsId, `${prefix}-c`])),
    patterns: new Map(m.patterns.map((p) => [p.key, `${prefix}-p-${p.key}`])),
    trips: new Map(m.trips.map((t) => [t.gtfsId, `${prefix}-t-${t.gtfsId}`])),
  };
}

const meta = (key: string): FeedMeta => ({
  key, organizationId: 'org', feedId: key.split('-')[1] ?? 'f', prefId: 28, versionId: `v-${key}`, fileUid: 'uid', name: { ja: 'Test Bus' }, timezone: 'Asia/Tokyo', operatorPgId: `op-${key}`,
});

function write(key: string): string {
  const path = join(dir, `${key}.sqlite`);
  writeFeedFile(path, meta(key), model(), pgIdsOf(model(), key));
  return path;
}

describe('timetable files (server#172)', () => {
  it('packs shape points losslessly', () => {
    const pts: [number, number][] = [[135.123456789, 34.987654321], [135.2, 34.1]];
    assert.deepEqual(unpackPoints(packPoints(pts)), pts);
  });

  it('writes one feed with every row, its schema version and Postgres ids', () => {
    const db = new DatabaseSync(write('9000020281000-a'), { readOnly: true });
    try {
      assert.equal((db.prepare('pragma user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
      assert.deepEqual(countRows(db), {
        feed: 1, route: 1, stop: 2, shape: 1, calendar: 1, calendar_exception: 1, pattern: 2, pattern_stop: 4, trip: 2, slug_history: 0, public_code: 0,
      });
      const trips = db.prepare(`
        select f.key || ':' || t.gtfs_id as ref, t.pg_id, t.start_time, r.gtfs_id as route, sh.gtfs_id as shape
          from trip t join feed f on f.id = t.feed join pattern p on p.id = t.pattern
          join route r on r.id = p.route left join shape sh on sh.id = p.shape order by t.gtfs_id`).all();
      assert.deepEqual(trips.map((t) => ({ ...t })), [
        { ref: '9000020281000-a:T1', pg_id: '9000020281000-a-t-T1', start_time: 28_800, route: 'R1', shape: 'SH1' },
        { ref: '9000020281000-a:T2', pg_id: '9000020281000-a-t-T2', start_time: 32_400, route: 'R1', shape: null },
      ]);
      const route = db.prepare('select code, name from route').get() as { code: string | null; name: string };
      assert.equal(route.code, null, 'codes are filled in when files are merged');
      assert.deepEqual(JSON.parse(route.name), { ja: '循環線' });
    } finally {
      db.close();
    }
  });

  it('merges feeds with every reference inside its own feed', () => {
    const merged = join(dir, 'merged.sqlite');
    mergeFeedFiles(merged, [
      { path: write('9000020281000-a'), attribution: { licence_id: 'CC BY 4.0' }, access: 'open', realtime: { trip_update_url: 'https://rt.example/tu.pb' }, prefId: 28 },
      { path: write('9000020162043-b'), attribution: null, access: 'open', realtime: {}, prefId: 16 },
    ], { build: 'b1' }, {
      operators: new Map([['op-9000020281000-a', { slug: 'gtfs-a', name: { ja: 'A バス' }, defaultVisibility: 'public' }]]),
      routes: new Map([['9000020281000-a-r-R1', { slug: 'loop', visibility: null, active: true, sortOrder: 3 }]]),
      slugHistory: [
        { kind: 'route', slug: 'old-loop', targetId: '9000020281000-a-r-R1' },
        { kind: 'stop', slug: 'gone', targetId: 'no-such-stop' },
      ],
      codes: [
        { code: 'abcdefg', kind: 'route', operatorId: 'op-9000020281000-a', targetId: '9000020281000-a-r-R1', revoked: false },
        { code: 'abcdefh', kind: 'route', operatorId: 'op-9000020281000-a', targetId: null, revoked: false },
        { code: 'hjkmnpq', kind: 'stop', operatorId: 'op-9000020162043-b', targetId: '9000020162043-b-s-S2', revoked: false },
        { code: 'hjkmnpr', kind: 'stop', operatorId: 'op-9000020162043-b', targetId: '9000020162043-b-s-S1', revoked: true },
        { code: 'zzzzzzz', kind: 'stop', operatorId: 'op-unknown', targetId: null, revoked: false },
      ],
    });
    const db = new DatabaseSync(merged, { readOnly: true });
    try {
      assert.deepEqual(countRows(db), {
        feed: 2, route: 2, stop: 4, shape: 2, calendar: 2, calendar_exception: 2, pattern: 4, pattern_stop: 8, trip: 4,
        slug_history: 1, public_code: 4,
      });
      // Postgres values: the operator's and route's, slug history of rows in the file, codes of known operators.
      assert.deepEqual({ ...db.prepare(`select operator_slug, operator_name, default_visibility from feed where operator_pg_id = 'op-9000020281000-a'`).get() },
        { operator_slug: 'gtfs-a', operator_name: '{"ja":"A バス"}', default_visibility: 'public' });
      assert.deepEqual({ ...db.prepare(`select slug, visibility, active, sort_order from route where pg_id = '9000020281000-a-r-R1'`).get() },
        { slug: 'loop', visibility: null, active: 1, sort_order: 3 });
      assert.deepEqual(db.prepare(`select h.kind, h.slug, r.gtfs_id from slug_history h join route r on r.id = h.target`).all().map((r) => ({ ...r })),
        [{ kind: 'route', slug: 'old-loop', gtfs_id: 'R1' }]);
      assert.deepEqual(db.prepare(`select c.code, c.kind, f.key, coalesce(r.gtfs_id, s.gtfs_id) as target, c.revoked from public_code c join feed f on f.id = c.feed
          left join route r on c.kind = 'route' and r.id = c.target left join stop s on c.kind = 'stop' and s.id = c.target order by c.code`).all().map((r) => ({ ...r })), [
        { code: 'abcdefg', kind: 'route', key: '9000020281000-a', target: 'R1', revoked: 0 },
        { code: 'abcdefh', kind: 'route', key: '9000020281000-a', target: null, revoked: 0 },
        { code: 'hjkmnpq', kind: 'stop', key: '9000020162043-b', target: 'S2', revoked: 0 },
        { code: 'hjkmnpr', kind: 'stop', key: '9000020162043-b', target: 'S1', revoked: 1 },
      ]);
      // Every pattern stop, trip and exception points at rows of its own feed.
      const crossed = db.prepare(`
        select (select count(*) from pattern p join route r on r.id = p.route where r.feed <> p.feed)
             + (select count(*) from pattern p join shape s on s.id = p.shape where s.feed <> p.feed)
             + (select count(*) from pattern_stop ps join pattern p on p.id = ps.pattern join stop s on s.id = ps.stop where s.feed <> p.feed)
             + (select count(*) from trip t join pattern p on p.id = t.pattern join calendar c on c.id = t.calendar where p.feed <> t.feed or c.feed <> t.feed)
             + (select count(*) from calendar_exception e left join calendar c on c.id = e.calendar where c.id is null) as n`).get() as { n: number };
      assert.equal(crossed.n, 0);
      const feeds = db.prepare('select key, pref_id, attribution, realtime from feed order by key').all();
      assert.deepEqual(feeds.map((f) => ({ ...f })), [
        { key: '9000020162043-b', pref_id: 16, attribution: null, realtime: null },
        { key: '9000020281000-a', pref_id: 28, attribution: '{"licence_id":"CC BY 4.0"}', realtime: '{"trip_update_url":"https://rt.example/tu.pb"}' },
      ]);
      assert.equal((db.prepare('select value from build where key = ?').get('build') as { value: string }).value, 'b1');
      const codes = db.prepare(`select f.key || ':' || x.gtfs_id as ref, x.code from (select feed, gtfs_id, code from route union all select feed, gtfs_id, code from stop) x
        join feed f on f.id = x.feed where x.code is not null order by ref`).all();
      assert.deepEqual(codes.map((c) => ({ ...c })), [{ ref: '9000020162043-b:S2', code: 'hjkmnpq' }, { ref: '9000020281000-a:R1', code: 'abcdefg' }]);
      // Stops near a point, through the R-tree, with the stop's own feed.
      const near = db.prepare(`
        select f.key || ':' || s.gtfs_id as ref from stop_rtree t join stop s on s.id = t.id join feed f on f.id = s.feed
         where t.min_lon <= 136 and t.max_lon >= 134 and t.min_lat <= 35 and t.max_lat >= 34 order by ref`).all();
      assert.equal(near.length, 4);
    } finally {
      db.close();
    }
  });

  it('merges a feed file from before feed.realtime (server#47)', () => {
    const path = write('9000020281000-before');
    const old = new DatabaseSync(path);
    old.exec('alter table feed drop column realtime');
    old.close();
    const merged = join(dir, 'merged-before.sqlite');
    mergeFeedFiles(merged, [{ path, attribution: null, access: 'open', realtime: { alert_url: 'https://rt.example/a.pb' }, prefId: 28 }], {});
    const db = new DatabaseSync(merged, { readOnly: true });
    try {
      assert.deepEqual({ ...db.prepare('select realtime from feed').get() }, { realtime: '{"alert_url":"https://rt.example/a.pb"}' });
    } finally {
      db.close();
    }
  });

  it('refuses to merge a file of another schema version', () => {
    const path = write('9000020281000-old');
    const db = new DatabaseSync(path);
    db.exec('pragma user_version = 99');
    db.close();
    assert.throws(() => { mergeFeedFiles(join(dir, 'bad.sqlite'), [{ path, attribution: null, access: 'open', prefId: null }], {}); }, /schema 99/);
  });

  it('lists each replaced build once and never the new one (a build id that comes back)', () => {
    const m = (build: string, previous: Manifest['previous']): Manifest => ({
      v: 1, schema: SCHEMA_VERSION, build, file: `timetables/builds/${build}.sqlite`, bytes: 1, sha256: '', builtAt: '', feeds: [], previous,
    });
    const f = (b: string) => `timetables/builds/${b}.sqlite`;
    // A, then B, then A again: B is replaced, the old entry of A goes.
    const afterB = replacedBuilds(m('A', []), f('B'), 't1');
    assert.deepEqual(afterB, [{ build: 'A', file: f('A'), replacedAt: 't1' }]);
    const backToA = replacedBuilds(m('B', afterB), f('A'), 't2');
    assert.deepEqual(backToA, [{ build: 'B', file: f('B'), replacedAt: 't2' }]);
    // Then C: A is listed once, with its latest replacement.
    assert.deepEqual(replacedBuilds(m('A', backToA), f('C'), 't3'), [
      { build: 'A', file: f('A'), replacedAt: 't3' }, { build: 'B', file: f('B'), replacedAt: 't2' },
    ]);
    assert.deepEqual(replacedBuilds(null, f('A'), 't0'), []);
  });
});

describe('timetable work folder (server#160)', () => {
  it('removes work folders of earlier runs older than a day, and nothing else', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gtfs-work-'));
    try {
      const old = join(root, 'timetables-old');
      const fresh = join(root, 'timetables-fresh');
      const other = join(root, 'keep-me');
      for (const d of [old, fresh, other]) mkdirSync(d);
      const now = new Date();
      const twoDaysAgo = new Date(now.getTime() - 2 * 24 * 3600_000);
      utimesSync(old, twoDaysAgo, twoDaysAgo);
      utimesSync(other, twoDaysAgo, twoDaysAgo);
      await dropStaleWork(root, now, silentLogger);
      assert.deepEqual([existsSync(old), existsSync(fresh), existsSync(other)], [false, true, true]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
