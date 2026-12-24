/**
 * Importing a feed against a local database (server#175: the timetable
 * goes into the timetable file, not the schedule tables): first import, a
 * new file, a next timetable switched on its date, feed keys.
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
  /** route_id of the one route (default R1). */
  routeId?: string;
  /** More routes of the agency, without trips. */
  moreRoutes?: string[];
  /** A second agency. */
  otherAgency?: string;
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
  const route = spec.routeId ?? 'R1';
  const files: Record<string, string> = {
    'agency.txt': `agency_id,agency_name,agency_url,agency_timezone\n${agency},テスト町,https://example.org,Asia/Tokyo\n${spec.otherAgency ? `${spec.otherAgency},となり町,https://example.org,Asia/Tokyo\n` : ''}`,
    'stops.txt': `stop_id,stop_name,stop_lat,stop_lon\n${stops.join('\n')}\n`,
    'routes.txt': `route_id,agency_id,route_long_name,route_type,route_color,route_text_color\n${route},${agency},循環線,3,1B6EC2,FFFFFF\n${(spec.moreRoutes ?? []).map((r) => `${r},${agency},別の線,3,1B6EC2,FFFFFF\n`).join('')}`,
    'trips.txt': `route_id,service_id,trip_id\n${Object.keys(spec.trips).map((t) => `${route},平日,${t}`).join('\n')}\n`,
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

describe('import of a feed (database)', { skip: databaseUrl ? false : 'DATABASE_URL not set' }, () => {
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

  /** Rows of the operator in the schedule tables: none since server#175. */
  const scheduleRows = async (op: string | null): Promise<number> => (await sql<{ n: number }[]>`
    select ((select count(*) from public.route where operator_id = ${op})
          + (select count(*) from public.stop where operator_id = ${op})
          + (select count(*) from public.shape where operator_id = ${op})
          + (select count(*) from public.trip_pattern where operator_id = ${op})
          + (select count(*) from public.trip where operator_id = ${op})
          + (select count(*) from public.service_calendar where operator_id = ${op}))::int as n`)[0]?.n ?? -1;

  it('imports a feed: a new read-only public operator, its key, and no schedule rows (server#175)', async () => {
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
    assert.equal(await scheduleRows(op), 0, 'the timetable goes into the timetable file only');
    const [v] = await sql<{ counts: number[] }[]>`
      select array[(c ->> 'stops')::int, (c ->> 'trips')::int, (c ->> 'routes')::int, (c ->> 'patterns')::int] as counts
        from (select validation -> 'import' -> 'counts' as c from public.gtfs_source_version where file_uid = ${uid} and source_id = ${sourceId}) x`;
    assert.deepEqual(v?.counts, [12, 12, 1, 1], 'the counts in the version\'s validation');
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

  it('a new file supersedes the active one, whatever it removes (no brake: nothing in Postgres to lose)', async () => {
    const op = await operatorId();
    const uid = await receive(feed({ stops: ['S1', 'S2', 'S3'], trips: trips(11, ['S1', 'S2', 'S3']) }), 'current', '2026-12-01');
    await importer.settle(sourceId, null, { now: new Date('2026-12-03T00:00:00Z') });
    assert.equal(await status(uid), 'active');
    assert.equal(await status('uid-1'), 'superseded');
    assert.equal(await operatorId(), op, 'the same operator');
    assert.equal(await scheduleRows(op), 0);
  });

  it('stages a next timetable and switches to it on its start date', async () => {
    const uid = await receive(feed({ stops: ['S1', 'S2', 'S3', 'S4'], trips: trips(11, ['S1', 'S2', 'S3', 'S4']), startsOn: '20261210' }), 'next', '2026-12-10');
    await importer.settle(sourceId, new Set(['uid-2', uid]), { now: new Date('2026-12-05T00:00:00Z') });
    assert.equal(await status(uid), 'staged');
    assert.equal(await status('uid-2'), 'active', 'the current timetable stays until the start date');
    // 2026-12-10 04:00 JST
    await importer.settle(sourceId, new Set(['uid-2', uid]), { now: new Date('2026-12-09T19:00:00Z') });
    assert.equal(await status(uid), 'active');
    assert.equal(await status('uid-2'), 'superseded');
  });

  it('creates the operator and marks the version active in one transaction (server#104)', async () => {
    const id = (await sql<{ id: string }[]>`
      insert into public.gtfs_source (organization_id, feed_id, pref_id) values ('test-import', 'tx', 28) returning id`)[0]?.id ?? '';
    const model = buildModel(openFeed(feed({ stops: ['S1', 'S2'], trips: trips(2, ['S1', 'S2']) })));
    const info = { sourceId: id, organizationId: 'test-import', feedId: 'tx', feedName: null, operatorId: null };
    let seen: string | null = null;
    await assert.rejects(applyModel(sql, info, model, {
      onApplied: async (tx, result) => {
        seen = (await tx<{ operator_id: string | null }[]>`select operator_id from public.gtfs_source where id = ${id}`)[0]?.operator_id ?? null;
        assert.equal(seen, result.operatorId);
        throw new Error('rolled back on purpose');
      },
    }), /on purpose/);
    assert.ok(seen, 'runs after the operator is created, in the same transaction');
    const [after] = await sql<{ operator_id: string | null }[]>`select operator_id from public.gtfs_source where id = ${id}`;
    assert.equal(after?.operator_id, null, 'no operator without its version');
    const [o] = await sql<{ n: number }[]>`select count(*)::int as n from public.operator where id = ${seen}`;
    assert.equal(o?.n, 0);
  });

  it('rejects a file that the policy blocks, and keeps the last good one', async () => {
    const zip = buildZip([{ name: 'stops.txt', data: 'stop_id,stop_name,stop_lat,stop_lon\nS1,a,34.7,135.2\n' }]);
    const uid = await receive(zip, 'current', '2026-12-11');
    await importer.settle(sourceId, null, { now: new Date('2026-12-11T00:00:00Z') });
    assert.equal(await status(uid), 'rejected');
    assert.equal(await status('uid-3'), 'active');
  });

  describe('a file Buspilot made (server#113)', () => {
    const OWN = 'f9600000-0000-4000-8000-0000000000a0';
    const ROUTE = 'f9600000-0000-4000-8000-0000000000a1';
    const NUMBER = '8000020282049';
    const day = { now: new Date('2026-12-02T00:00:00Z') };
    let k = 0;

    async function removeOwn(): Promise<void> {
      await sql`delete from public.operator where id = ${OWN}`;
      await sql`delete from public.operator_slug_history where slug = 'own-feed-town'`;
    }
    before(async () => {
      await removeOwn();
      await sql`insert into public.operator (id, slug, name) values (${OWN}, 'own-feed-town', ${sql.json({ ja: '自分の町' })})`;
      await sql`insert into public.route (id, operator_id, name, visibility) values (${ROUTE}, ${OWN}, ${sql.json({ ja: '本線' })}, 'public')`;
      await sql`insert into public.gtfs_publication (operator_id, enabled, website, contact_email) values (${OWN}, true, 'https://example.org', 'bus@example.org')`;
    });
    after(removeOwn);

    const source = async (feedId: string): Promise<string> => (await sql<{ id: string }[]>`
      insert into public.gtfs_source (organization_id, feed_id, pref_id) values ('test-import', ${feedId}, 28) returning id`)[0]?.id ?? '';
    /** A file of the feed, received and settled; its status after that. */
    async function settle(id: string, agencyId: string, routeId?: string, more: Partial<FeedSpec> = {}): Promise<{ status: string | undefined; blocking: unknown }> {
      const zip = feed({ stops: twelve, trips: trips(2 + (++k)), agencyId, ...more, ...(routeId ? { routeId } : {}) });
      const uid = `own-${String(k)}`;
      const key = `gtfs-data.jp/test-import/own/${uid}.zip`;
      const sha = sha256Hex(zip);
      await storage.put(key, zip, sha);
      await sql`
        insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, size_bytes, sha256, starts_on, fetched_at)
        values (${id}, ${uid}, 'current', 'received', ${key}, ${zip.length}, ${sha}, '2026-12-01', now() + ${`${String(k)} seconds`}::interval)`;
      await importer.settle(id, null, day);
      const [v] = await sql<{ blocking: unknown }[]>`
        select validation #> '{import,blocking}' as blocking from public.gtfs_source_version where source_id = ${id} and file_uid = ${uid}`;
      return { status: await status(uid, id), blocking: v?.blocking };
    }
    const active = async (id: string): Promise<number> => (await sql`select 1 from public.gtfs_source_version where source_id = ${id} and status = 'active'`).length;

    it('is not imported, and the feed\'s earlier timetable leaves search', async () => {
      const id = await source('own');
      await sql`update public.gtfs_publication set corporate_number = ${NUMBER} where operator_id = ${OWN}`;
      assert.equal((await settle(id, NUMBER, 'old-line')).status, 'active', 'made with another tool: imported');
      assert.equal(await active(id), 1);
      const own = await settle(id, NUMBER, ROUTE);
      assert.deepEqual(own, { status: 'rejected', blocking: [{ code: 'own-feed', count: 1, sample: ['own-feed-town'] }] });
      assert.equal(await active(id), 0, 'no copy of the operator is left');
    });

    it('is recognised by the operator\'s id and by a route\'s GTFS id', async () => {
      await sql`update public.gtfs_publication set corporate_number = null where operator_id = ${OWN}`;
      const id = await source('own-id');
      assert.equal((await settle(id, OWN, ROUTE)).status, 'rejected');
      await sql`update public.route set gtfs_id = 'main' where id = ${ROUTE}`;
      assert.equal((await settle(id, OWN, 'main')).status, 'rejected');
      await sql`update public.route set gtfs_id = null where id = ${ROUTE}`;
    });

    it('GTFS ids that happen to be the same do not make a file ours', async () => {
      await sql`update public.gtfs_publication set corporate_number = ${NUMBER} where operator_id = ${OWN}`;
      await sql`update public.route set gtfs_id = '1' where id = ${ROUTE}`;
      const town = await source('own-town');
      assert.equal((await settle(town, NUMBER, '1', { moreRoutes: ['2', '3'] })).status, 'active', 'other lines of the town');
      const joint = await source('own-joint');
      // Two agencies give no feed key, so it waits for one like any other joint feed.
      assert.deepEqual(await settle(joint, NUMBER, '1', { otherAgency: 'neighbour' }), { status: 'received', blocking: null }, 'a joint feed');
      await sql`update public.route set gtfs_id = null where id = ${ROUTE}`;
    });

    it('is recognised by a route\'s row id also after publishing ended and the number changed', async () => {
      await sql`update public.gtfs_publication set corporate_number = null, enabled = false where operator_id = ${OWN}`;
      const id = await source('own-ended');
      assert.equal((await settle(id, NUMBER, ROUTE)).status, 'rejected');
      await sql`update public.gtfs_publication set enabled = true where operator_id = ${OWN}`;
    });

    it('another line of the same town, and a file made elsewhere after the operator stopped publishing here, are imported', async () => {
      await sql`update public.gtfs_publication set corporate_number = ${NUMBER} where operator_id = ${OWN}`;
      const other = await source('own-other');
      assert.equal((await settle(other, NUMBER, 'ferry')).status, 'active');
      await sql`update public.gtfs_publication set enabled = false where operator_id = ${OWN}`;
      await sql`update public.route set gtfs_id = 'main' where id = ${ROUTE}`;
      const moved = await source('own-moved');
      assert.equal((await settle(moved, NUMBER, 'main')).status, 'active');
    });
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

    it('holds a new file of a feed in use that has no key (server#175: no timetable without a key)', async () => {
      const id = await legacy('legacy-nokey', 'A');
      await importer.settle(id, null, day);
      assert.equal((await sourceRow(id)).feed_key, null, 'nothing to take a key from');
      await addFile(id, 'test-import', 'legacy-nokey', 'legacy-nokey-2', 'A', 4);
      await importer.settle(id, null, day);
      const row = await sourceRow(id);
      assert.equal(row.status, 'held');
      assert.match(row.last_error ?? '', /^feed-key-missing: agency_id "A" is not a corporate number/);
      assert.equal(await status('legacy-nokey-2', id), 'received');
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
