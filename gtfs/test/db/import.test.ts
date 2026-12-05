/**
 * Importing a feed into the schedule tables, against a local database:
 * first import, a refresh that keeps follows, the brake, a next timetable
 * switched on its date, a feed that disappears.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import { applyModel } from '../../src/apply.ts';
import { openFeed } from '../../src/feed.ts';
import { PgImporter } from '../../src/importer.ts';
import { buildModel } from '../../src/model.ts';
import { silentLogger } from '../../src/log.ts';
import { FsStorage, sha256Hex } from '../../src/storage.ts';
import { buildZip } from '../zipbuilder.ts';

const databaseUrl = process.env.DATABASE_URL;
const LOOP_KEY = '9000020282031-test-import-loop';

interface FeedSpec {
  stops: string[];
  /** trip id → [start time "HH:MM", stop ids] */
  trips: Record<string, [string, string[]]>;
  stopNames?: Record<string, string>;
  startsOn?: string;
  /** agency_id (default A, which gives no feed key). */
  agencyId?: string;
}

/** A feed with one route, stops on a line, trips every weekday. */
function feed(spec: FeedSpec): Buffer {
  const stops = spec.stops.map((id, i) => `${id},${spec.stopNames?.[id] ?? `停留所${id}`},34.${String(70000 + i * 100)},135.${String(20000 + i * 100)}`);
  const st: string[] = [];
  for (const [trip, [start, ids]] of Object.entries(spec.trips)) {
    const [h, m] = start.split(':').map(Number);
    ids.forEach((s, i) => {
      const t = (h ?? 0) * 60 + (m ?? 0) + i * 3;
      const hhmm = `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}:00`;
      st.push(`${trip},${hhmm},${hhmm},${s},${String(i + 1)}`);
    });
  }
  const starts = spec.startsOn ?? '20261201';
  const agency = spec.agencyId ?? 'A';
  const files: Record<string, string> = {
    'agency.txt': `agency_id,agency_name,agency_url,agency_timezone\n${agency},テスト町,https://example.org,Asia/Tokyo\n`,
    'stops.txt': `stop_id,stop_name,stop_lat,stop_lon\n${stops.join('\n')}\n`,
    'routes.txt': `route_id,agency_id,route_long_name,route_type,route_color,route_text_color\nR1,${agency},循環線,3,1B6EC2,FFFFFF\n`,
    'trips.txt': `route_id,service_id,trip_id\n${Object.keys(spec.trips).map((t) => `R1,平日,${t}`).join('\n')}\n`,
    'stop_times.txt': `trip_id,arrival_time,departure_time,stop_id,stop_sequence\n${st.join('\n')}\n`,
    'calendar.txt': `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n平日,1,1,1,1,1,0,0,${starts},20270331\n`,
    'calendar_dates.txt': 'service_id,date,exception_type\n平日,20261229,2\n平日,20261230,2\n平日,20261231,2\n',
    'feed_info.txt': `feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_version\nテスト町,https://example.org,ja,${starts},20270331,v\n`,
  };
  return buildZip(Object.entries(files).map(([name, data]) => ({ name, data })));
}

const twelve = ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11', 'S12'];
const trips = (n: number, stops = twelve): Record<string, [string, string[]]> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`T${String(i + 1)}`, [`${String(7 + i).padStart(2, '0')}:00`, stops]]));

describe('import into the schedule tables (database)', { skip: databaseUrl ? false : 'DATABASE_URL not set' }, () => {
  let sql: postgres.Sql;
  let dir = '';
  let storage: FsStorage;
  let importer: PgImporter;
  let sourceId = '';
  let n = 0;
  const device = 'f9600000-0000-4000-8000-00000000000a';

  /** Records a file as received (as the daily check would) and returns its uid. */
  async function receive(zip: Buffer, rid: 'current' | 'next', startsOn: string): Promise<string> {
    n++;
    const uid = `uid-${String(n)}`;
    const key = `gtfs-data.jp/test-import/loop/${uid}.zip`;
    const sha = sha256Hex(zip);
    await storage.put(key, zip, sha);
    await sql`
      insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, size_bytes, sha256, starts_on, fetched_at)
      values (${sourceId}, ${uid}, ${rid}, 'received', ${key}, ${zip.length}, ${sha}, ${startsOn}, now() + ${`${String(n)} seconds`}::interval)`;
    return uid;
  }
  const status = async (uid: string, source = sourceId) => (await sql<{ status: string }[]>`select status from public.gtfs_source_version where file_uid = ${uid} and source_id = ${source}`)[0]?.status;
  const operatorId = async () => (await sql<{ operator_id: string | null }[]>`select operator_id from public.gtfs_source where id = ${sourceId}`)[0]?.operator_id ?? null;

  before(async () => {
    sql = postgres(databaseUrl ?? '', { max: 2, onnotice: () => undefined });
    await cleanup();
    dir = await mkdtemp(join(tmpdir(), 'gtfs-import-'));
    storage = new FsStorage(dir);
    // The test feed's agency id gives no feed key: sources.json would map it (server#171).
    importer = new PgImporter(sql, storage, silentLogger, (o, f) => (o === 'test-import' && f === 'loop' ? LOOP_KEY : undefined));
    const [src] = await sql<{ id: string }[]>`
      insert into public.gtfs_source (organization_id, feed_id, pref_id, feed_name) values ('test-import', 'loop', 28, '循環バス') returning id`;
    sourceId = src?.id ?? '';
    await sql`insert into auth.users (id, is_anonymous) values (${device}, true)`;
    await sql`insert into public.device (id) values (${device})`;
  });

  async function cleanup(): Promise<void> {
    const ops = await sql<{ operator_id: string }[]>`select operator_id from public.gtfs_source where organization_id in ('test-import', 'test-import-b') and operator_id is not null`;
    await sql`delete from public.gtfs_source where organization_id in ('test-import', 'test-import-b')`;
    for (const o of ops) await sql`delete from public.operator where id = ${o.operator_id}`;
    // Deleting an operator keeps its slug reserved for good: free the test's slug again, or a second run gets a salted one.
    await sql`delete from public.operator_slug_history where slug like 'gtfs-test-import-%'`;
    await sql`delete from auth.users where id = ${device}`;
  }

  after(async () => {
    await cleanup();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  });

  it('imports a feed into a new read-only public operator', async () => {
    const uid = await receive(feed({ stops: twelve, trips: trips(12) }), 'current', '2026-12-01');
    await importer.settle(sourceId, null, { now: new Date('2026-12-02T00:00:00Z') });
    assert.equal(await status(uid), 'active');
    const op = await operatorId();
    assert.ok(op);
    const [o] = await sql<{ source: string; default_visibility: string; name: unknown; slug: string }[]>`
      select source, default_visibility, name, slug from public.operator where id = ${op}`;
    assert.deepEqual({ ...o }, { source: 'import', default_visibility: 'public', name: { ja: 'テスト町' }, slug: 'gtfs-test-import-loop' });
    const [k] = await sql<{ feed_key: string | null }[]>`select feed_key from public.gtfs_source where id = ${sourceId}`;
    assert.equal(k?.feed_key, LOOP_KEY, 'the feed key from sources.json, pinned on the first import (server#171)');
    const [c] = await sql<{ stops: number; trips: number; patterns: number; ps: number; ex: number; route_type: number; color: string; skip: boolean }[]>`
      select (select count(*)::int from public.stop where operator_id = ${op}) as stops,
             (select count(*)::int from public.trip where operator_id = ${op}) as trips,
             (select count(*)::int from public.trip_pattern where operator_id = ${op}) as patterns,
             (select count(*)::int from public.pattern_stop where operator_id = ${op}) as ps,
             (select count(*)::int from public.calendar_exception where operator_id = ${op}) as ex,
             (select route_type from public.route where operator_id = ${op}) as route_type,
             (select color from public.route where operator_id = ${op}) as color,
             (select skip_national_holidays from public.service_calendar where operator_id = ${op}) as skip`;
    assert.deepEqual({ ...c }, { stops: 12, trips: 12, patterns: 1, ps: 12, ex: 1, route_type: 3, color: '1B6EC2', skip: false });
    const [{ runs } = { runs: null }] = await sql<{ runs: boolean }[]>`
      select private.calendar_runs_on(c.id, c.weekdays, c.start_date, c.end_date, c.skip_national_holidays, '2026-12-30') as runs
        from public.service_calendar c where c.operator_id = ${op}`;
    assert.equal(runs, false, 'the removed dates are one range and apply');
    const [code] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.public_code pc join public.route r on r.id = pc.route_id where r.operator_id = ${op} and pc.revoked_at is null`;
    assert.equal(code?.n, 1, 'a public route gets its short code');
  });

  it('nobody can be staff of an imported operator', async () => {
    const op = await operatorId();
    await sql`insert into auth.users (id) values ('f9600000-0000-4000-8000-00000000000b')`;
    try {
      await assert.rejects(sql`insert into public.staff_role (operator_id, user_id, role) values (${op}, 'f9600000-0000-4000-8000-00000000000b', 'owner')`, /no staff/);
    } finally {
      await sql`delete from auth.users where id = 'f9600000-0000-4000-8000-00000000000b'`;
    }
  });

  it('a refresh keeps stops, routes and follows; a removed trip ends its follow with a notice', async () => {
    const op = await operatorId();
    assert.ok(op);
    const [s1] = await sql<{ id: string }[]>`select id from public.stop where operator_id = ${op} and gtfs_id = 'S1'`;
    const [t12] = await sql<{ id: string }[]>`select id from public.trip where operator_id = ${op} and gtfs_id = 'T12'`;
    const [route] = await sql<{ id: string }[]>`select id from public.route where operator_id = ${op}`;
    assert.ok(s1 && t12 && route);
    await sql`insert into public.subscription (operator_id, device_id, scope, stop_id) values (${op}, ${device}, 'stop', ${s1.id})`;
    await sql`insert into public.subscription (operator_id, device_id, scope, stop_id, trip_id) values (${op}, ${device}, 'trip', ${s1.id}, ${t12.id})`;

    // Today: T3 is running, T1 is planned (inserted here: after server#93 the
    // scheduler makes no planned instances for imported operators).
    const today = sql`(now() at time zone 'Asia/Tokyo')::date`;
    await sql`delete from public.trip_instance where operator_id = ${op}`;
    const [running] = await sql<{ id: string; pattern_id: string }[]>`
      insert into public.trip_instance (operator_id, service_date, kind, trip_id, status, started_at)
      select ${op}, ${today}, 'scheduled', t.id, 'active', now() from public.trip t where t.operator_id = ${op} and t.gtfs_id = 'T3'
      returning id, pattern_id`;
    await sql`
      insert into public.trip_instance (operator_id, service_date, kind, trip_id)
      select ${op}, ${today}, 'scheduled', t.id from public.trip t where t.operator_id = ${op} and t.gtfs_id = 'T1'`;
    assert.ok(running);

    // New timetable: S12 no longer served (every trip gets a new pattern),
    // T12 gone, T1 earlier, S2 renamed.
    const eleven = twelve.slice(0, 11);
    const next = trips(11, eleven);
    next.T1 = ['06:30', eleven];
    const uid = await receive(feed({ stops: eleven, trips: next, stopNames: { S2: '新しい名前' } }), 'current', '2026-12-01');
    await importer.settle(sourceId, null, { now: new Date('2026-12-03T00:00:00Z') });
    assert.equal(await status(uid), 'active');
    assert.equal(await status('uid-1'), 'superseded');

    const [s1after] = await sql<{ id: string }[]>`select id from public.stop where operator_id = ${op} and gtfs_id = 'S1'`;
    assert.equal(s1after?.id, s1.id, 'same stop row');
    const [routeAfter] = await sql<{ id: string }[]>`select id from public.route where operator_id = ${op}`;
    assert.equal(routeAfter?.id, route.id, 'same route row');
    const follows = await sql<{ scope: string }[]>`select scope from public.subscription where device_id = ${device}`;
    assert.deepEqual(follows.map((f) => f.scope), ['stop'], 'the stop follow stays');
    const notices = await sql<{ reason: string; kind: string }[]>`select reason, kind from public.follow_notice where device_id = ${device}`;
    assert.deepEqual(notices.map((x) => ({ ...x })), [{ reason: 'trip_removed', kind: 'ended' }]);

    // The running trip is not cut: its instance, old pattern and stop S12 stay until the next run.
    const [still] = await sql<{ status: string; pattern_id: string }[]>`select status, pattern_id from public.trip_instance where id = ${running.id}`;
    assert.deepEqual({ ...still }, { status: 'active', pattern_id: running.pattern_id });
    const [s12] = await sql<{ n: number }[]>`select count(*)::int as n from public.stop where operator_id = ${op} and gtfs_id = 'S12'`;
    assert.equal(s12?.n, 1);
    // A planned instance of a moved trip never keeps the old pattern (it is
    // created again from the new one where the scheduler makes instances).
    const [t1] = await sql<{ stale: number }[]>`
      select count(*)::int as stale from public.trip_instance ti join public.trip t on t.id = ti.trip_id
       where t.operator_id = ${op} and t.gtfs_id = 'T1' and ti.pattern_id is distinct from t.pattern_id`;
    assert.equal(t1?.stale, 0);
    const [c] = await sql<{ trips: number; patterns: number; name: unknown }[]>`
      select (select count(*)::int from public.trip where operator_id = ${op}) as trips,
             (select count(*)::int from public.trip_pattern where operator_id = ${op}) as patterns,
             (select name from public.stop where operator_id = ${op} and gtfs_id = 'S2') as name`;
    assert.deepEqual({ ...c }, { trips: 11, patterns: 2, name: { ja: '新しい名前' } }, 'the old pattern stays while T3 runs');
    await sql`update public.trip_instance set status = 'completed', ended_at = now() where id = ${running.id}`;
  });

  it('holds a file that would delete most stops, and applies it only when forced', async () => {
    const uid = await receive(feed({ stops: ['S1', 'S2', 'S3'], trips: trips(11, ['S1', 'S2', 'S3']) }), 'current', '2026-12-01');
    await importer.settle(sourceId, null, { now: new Date('2026-12-04T00:00:00Z') });
    assert.equal(await status(uid), 'received');
    const [src] = await sql<{ status: string; last_error: string }[]>`select status, last_error from public.gtfs_source where id = ${sourceId}`;
    assert.ok(src);
    assert.equal(src.status, 'held');
    assert.match(src.last_error, /would delete 9 of 12 stops/);
    const op = await operatorId();
    const [before] = await sql<{ n: number }[]>`select count(*)::int as n from public.stop where operator_id = ${op}`;
    assert.equal(before?.n, 12, 'nothing changed');
    await importer.settle(sourceId, null, { now: new Date('2026-12-04T00:00:00Z'), force: true });
    assert.equal(await status(uid), 'active');
    const [afterForce] = await sql<{ n: number }[]>`select count(*)::int as n from public.stop where operator_id = ${op}`;
    assert.equal(afterForce?.n, 3);
  });

  it('stages a next timetable and switches to it on its start date', async () => {
    const op = await operatorId();
    const uid = await receive(feed({ stops: ['S1', 'S2', 'S3', 'S4'], trips: trips(11, ['S1', 'S2', 'S3', 'S4']), startsOn: '20261210' }), 'next', '2026-12-10');
    await importer.settle(sourceId, new Set(['uid-3', uid]), { now: new Date('2026-12-05T00:00:00Z') });
    assert.equal(await status(uid), 'staged');
    const [a] = await sql<{ n: number }[]>`select count(*)::int as n from public.stop where operator_id = ${op}`;
    assert.equal(a?.n, 3, 'the current timetable stays until the start date');
    // 2026-12-10 04:00 JST
    await importer.settle(sourceId, new Set(['uid-3', uid]), { now: new Date('2026-12-09T19:00:00Z') });
    assert.equal(await status(uid), 'active');
    const [b] = await sql<{ n: number }[]>`select count(*)::int as n from public.stop where operator_id = ${op}`;
    assert.equal(b?.n, 4);
  });

  it('writes the rows and marks the version active in one transaction (server#104)', async () => {
    const op = await operatorId();
    const [src] = await sql<{ organization_id: string; feed_id: string }[]>`select organization_id, feed_id from public.gtfs_source where id = ${sourceId}`;
    assert.ok(src);
    const model = buildModel(openFeed(feed({ stops: ['S1', 'S2', 'S3', 'S4', 'S5'], trips: trips(11, ['S1', 'S2', 'S3', 'S4', 'S5']) })));
    const info = { sourceId, organizationId: src.organization_id, feedId: src.feed_id, feedName: null, operatorId: op };
    // The engine loads an imported operator again only when its active
    // version changes: if marking the version fails, no rows may change.
    await assert.rejects(applyModel(sql, info, model, { onApplied: () => Promise.reject(new Error('lost the connection')) }), /lost the connection/);
    const [a] = await sql<{ n: number }[]>`select count(*)::int as n from public.stop where operator_id = ${op}`;
    assert.equal(a?.n, 4, 'nothing written');
    let seen = -1;
    await assert.rejects(applyModel(sql, info, model, {
      onApplied: async (tx) => {
        seen = (await tx<{ n: number }[]>`select count(*)::int as n from public.stop where operator_id = ${op}`)[0]?.n ?? -1;
        throw new Error('rolled back on purpose');
      },
    }), /on purpose/);
    assert.equal(seen, 5, 'runs after the rows are written, in the same transaction');
  });

  it('rejects a file that the policy blocks, and keeps the last good one', async () => {
    const zip = buildZip([{ name: 'stops.txt', data: 'stop_id,stop_name,stop_lat,stop_lon\nS1,a,34.7,135.2\n' }]);
    const uid = await receive(zip, 'current', '2026-12-11');
    await importer.settle(sourceId, null, { now: new Date('2026-12-11T00:00:00Z') });
    assert.equal(await status(uid), 'rejected');
    const op = await operatorId();
    const [b] = await sql<{ n: number }[]>`select count(*)::int as n from public.stop where operator_id = ${op}`;
    assert.equal(b?.n, 4);
  });

  it('hides the routes of a feed that is gone, and shows them when it is back', async () => {
    const op = await operatorId();
    await sql`update public.gtfs_source set status = 'gone' where id = ${sourceId}`;
    await importer.deactivate(sourceId);
    const [r1] = await sql<{ active: boolean }[]>`select active from public.route where operator_id = ${op}`;
    assert.equal(r1?.active, false);
    await sql`update public.gtfs_source set status = 'ok' where id = ${sourceId}`;
    await importer.settle(sourceId, null, { now: new Date('2026-12-11T00:00:00Z') });
    const [r2] = await sql<{ active: boolean }[]>`select active from public.route where operator_id = ${op}`;
    assert.equal(r2?.active, true);
  });
  describe('feed keys (server#171)', () => {
    /** Stores a file of a feed as received (as the daily check would). */
    async function addFile(id: string, organizationId: string, feedId: string, uid: string, agencyId: string, tripCount = 3): Promise<Buffer> {
      const zip = feed({ stops: twelve, trips: trips(tripCount), agencyId });
      const key = `gtfs-data.jp/${organizationId}/${feedId}/${uid}.zip`;
      const sha = sha256Hex(zip);
      await storage.put(key, zip, sha);
      await sql`
        insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, size_bytes, sha256, starts_on, fetched_at)
        values (${id}, ${uid}, 'current', 'received', ${key}, ${zip.length}, ${sha}, '2026-12-01', now() + ${`${String(++n)} seconds`}::interval)`;
      return zip;
    }
    const newSource = async (feedId: string, organizationId = 'test-import'): Promise<string> => (await sql<{ id: string }[]>`
      insert into public.gtfs_source (organization_id, feed_id, pref_id) values (${organizationId}, ${feedId}, 28) returning id`)[0]?.id ?? '';
    const day = { now: new Date('2026-12-02T00:00:00Z') };

    /** A second feed of the test organisation with one file, settled once. */
    async function another(feedId: string, agencyId: string, organizationId = 'test-import'): Promise<{ id: string; uid: string }> {
      const id = await newSource(feedId, organizationId);
      const uid = `${feedId}-1`;
      await addFile(id, organizationId, feedId, uid, agencyId);
      await importer.settle(id, null, day);
      return { id, uid };
    }

    /** A feed imported before feed keys: its operator and active version, no key. */
    async function legacy(feedId: string, agencyId: string): Promise<string> {
      const id = await newSource(feedId);
      const zip = await addFile(id, 'test-import', feedId, `${feedId}-1`, agencyId);
      await applyModel(sql, { sourceId: id, organizationId: 'test-import', feedId, feedName: null, operatorId: null }, buildModel(openFeed(zip)), {
        onApplied: async (tx) => {
          await tx`update public.gtfs_source_version set status = 'active', applied_at = now() where source_id = ${id}`;
          await tx`update public.gtfs_source set status = 'ok' where id = ${id}`;
        },
      });
      return id;
    }
    const importNote = async (id: string): Promise<unknown> => (await sql<{ v: unknown }[]>`
      select validation -> 'import' -> 'feedKey' as v from public.gtfs_source_version where source_id = ${id} and status = 'active'`)[0]?.v;

    async function sourceRow(id: string): Promise<{ feed_key: string | null; status: string; last_error: string | null; operator_id: string | null }> {
      const [row] = await sql<{ feed_key: string | null; status: string; last_error: string | null; operator_id: string | null }[]>`
        select feed_key, status, last_error, operator_id from public.gtfs_source where id = ${id}`;
      assert.ok(row);
      return row;
    }

    it('takes the key from the corporate number in agency_id', async () => {
      const { id } = await another('numbered', '8000020282049_9');
      const row = await sourceRow(id);
      assert.equal(row.feed_key, '8000020282049-numbered');
      assert.equal(row.status, 'ok');
      assert.ok(row.operator_id);
    });

    it('holds a new feed without a key until sources.json maps it', async () => {
      const { id, uid } = await another('nokey', 'A');
      const row = await sourceRow(id);
      assert.equal(row.feed_key, null);
      assert.equal(row.status, 'held');
      assert.match(row.last_error ?? '', /^feed-key-missing: agency_id "A" is not a corporate number/);
      assert.equal(row.operator_id, null, 'not imported');
      assert.equal(await status(uid, id), 'received');
    });

    it('holds a feed whose key is another feed\'s', async () => {
      // Same corporate number and feed id under another organisation: the same key.
      const { id, uid } = await another('numbered', '8000020282049', 'test-import-b');
      const row = await sourceRow(id);
      assert.equal(row.status, 'held');
      assert.match(row.last_error ?? '', /feed key 8000020282049-numbered is already another feed's/);
      assert.equal(await status(uid, id), 'received');
    });

    it('imports a held feed once sources.json maps it', async () => {
      const [src] = await sql<{ id: string }[]>`select id from public.gtfs_source where organization_id = 'test-import' and feed_id = 'nokey'`;
      const id = src?.id ?? '';
      const mapped = new PgImporter(sql, storage, silentLogger, (o, f) => (f === 'nokey' ? '9000020282031-nokey' : undefined));
      await mapped.settle(id, null, day);
      const row = await sourceRow(id);
      assert.equal(row.feed_key, '9000020282031-nokey');
      assert.equal(row.status, 'ok');
      assert.ok(row.operator_id);
      assert.deepEqual(await importNote(id), { key: '9000020282031-nokey' });
    });

    it('sets the key of a feed imported before keys from the file in use', async () => {
      const id = await legacy('legacy', '9000020282031_5');
      assert.equal((await sourceRow(id)).feed_key, null);
      await importer.settle(id, null, day);
      const row = await sourceRow(id);
      assert.equal(row.feed_key, '9000020282031-legacy', 'from agency.txt of the active copy, no new file needed');
      assert.equal(row.status, 'ok');
    });

    it('keeps importing a feed in use that has no key, noting why', async () => {
      const id = await legacy('legacy-nokey', 'A');
      await importer.settle(id, null, day);
      assert.equal((await sourceRow(id)).feed_key, null, 'nothing to take a key from');
      await addFile(id, 'test-import', 'legacy-nokey', 'legacy-nokey-2', 'A', 4);
      await importer.settle(id, null, day);
      const row = await sourceRow(id);
      assert.equal(row.status, 'ok', 'not held: riders use it already');
      assert.equal(await status('legacy-nokey-2', id), 'active');
      assert.deepEqual(await importNote(id), { missing: 'agency_id "A" is not a corporate number' });
    });

    it('keeps the pinned key when a later file would give another, and notes it', async () => {
      const [src] = await sql<{ id: string }[]>`select id from public.gtfs_source where organization_id = 'test-import' and feed_id = 'numbered'`;
      const id = src?.id ?? '';
      await addFile(id, 'test-import', 'numbered', 'numbered-2', '9000020282031', 4);
      await importer.settle(id, null, day);
      assert.equal((await sourceRow(id)).feed_key, '8000020282049-numbered');
      assert.equal(await status('numbered-2', id), 'active');
      assert.deepEqual(await importNote(id), { key: '8000020282049-numbered', changed: '9000020282031-numbered' });
    });

    it('keeps a pinned key: the database refuses to change it', async () => {
      await assert.rejects(sql`update public.gtfs_source set feed_key = '8000020282049-other' where id = ${sourceId}`, /is pinned/);
      await assert.rejects(sql`update public.gtfs_source set feed_key = null where id = ${sourceId}`, /is pinned/);
    });
  });
});
