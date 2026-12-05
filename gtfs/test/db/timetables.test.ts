/**
 * Timetable files (server#172) against a local database: a feed imported by
 * the importer gets its file with the Postgres ids of its rows, the files are
 * merged into a build named in the manifest, a run without changes builds
 * nothing, a new version gives a new build, old builds are deleted after
 * KEEP_BUILDS_MS, a feed file missing in the bucket is built again, a
 * changed public code gives a new build, and a feed file that fails keeps
 * the current build.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
 */
import assert from 'node:assert/strict';
import { SCHEMA_VERSION } from '../../src/sqlite.ts';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import postgres from 'postgres';
import { PgImporter } from '../../src/importer.ts';
import { silentLogger } from '../../src/log.ts';
import { FsStorage, sha256Hex } from '../../src/storage.ts';
import type { FeedFileRecord } from '../../src/timetables.ts';
import { KEEP_BUILDS_MS, buildTimetables, readManifest } from '../../src/timetables.ts';
import { minimalFeed } from '../zipbuilder.ts';

const databaseUrl = process.env.DATABASE_URL;
const ORG = 'test-timetables';
const KEYS = { one: '9000020282031-tt-one', two: '9000020282031-tt-two' } as const;

describe('timetable files (database)', { skip: databaseUrl ? false : 'DATABASE_URL not set' }, () => {
  let sql: postgres.Sql;
  let dir = '';
  let storage: FsStorage;
  let importer: PgImporter;
  const sources: Record<string, string> = {};
  let n = 0;
  let clock = new Date('2026-12-05T00:00:00Z');
  const now = () => clock;

  async function cleanup(): Promise<void> {
    const ops = await sql<{ operator_id: string }[]>`select operator_id from public.gtfs_source where organization_id = ${ORG} and operator_id is not null`;
    await sql`delete from public.gtfs_source where organization_id = ${ORG}`;
    for (const o of ops) await sql`delete from public.operator where id = ${o.operator_id}`;
    await sql`delete from public.operator_slug_history where slug like 'gtfs-test-timetables-%'`;
  }

  async function receiveAndApply(feed: string, zip: Buffer): Promise<void> {
    n++;
    const uid = `tt-${String(n)}`;
    const key = `gtfs-data.jp/${ORG}/${feed}/${uid}.zip`;
    await storage.put(key, zip, sha256Hex(zip));
    await sql`
      insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, size_bytes, sha256, starts_on, fetched_at)
      values (${sources[feed] ?? ''}, ${uid}, 'current', 'received', ${key}, ${zip.length}, ${sha256Hex(zip)}, '2026-12-01', now() + ${`${String(n)} seconds`}::interval)`;
    await importer.settle(sources[feed] ?? '', null, { now: new Date('2026-12-02T00:00:00Z') });
  }

  const build = () => buildTimetables({ sql, storage, log: silentLogger, workDir: dir, now, onlySources: Object.values(sources) });
  const fileOf = async (feed: string) => (await sql<{ timetable_file: FeedFileRecord | null }[]>`
    select timetable_file from public.gtfs_source_version where source_id = ${sources[feed] ?? ''} and status = 'active'`)[0]?.timetable_file ?? null;

  /** The merged build named in the manifest, opened read-only. */
  async function openBuild(): Promise<DatabaseSync> {
    const m = await readManifest(storage);
    assert.ok(m);
    const body = await storage.get(m.file);
    assert.ok(body);
    assert.equal(sha256Hex(body), m.sha256);
    const path = join(dir, `check-${m.build}.sqlite`);
    await writeFile(path, body);
    return new DatabaseSync(path, { readOnly: true });
  }

  before(async () => {
    sql = postgres(databaseUrl ?? '', { max: 2, onnotice: () => undefined });
    await cleanup();
    dir = await mkdtemp(join(tmpdir(), 'gtfs-timetables-'));
    storage = new FsStorage(join(dir, 'bucket'));
    importer = new PgImporter(sql, storage, silentLogger, (o, f) => (o === ORG && (f === 'one' || f === 'two') ? KEYS[f] : undefined));
    for (const feed of ['one', 'two']) {
      const [src] = await sql<{ id: string }[]>`
        insert into public.gtfs_source (organization_id, feed_id, pref_id, feed_name, licence_id) values (${ORG}, ${feed}, 16, ${feed}, 'CC BY 4.0') returning id`;
      sources[feed] = src?.id ?? '';
    }
  });

  after(async () => {
    await cleanup();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  });

  it('builds a file per feed with the Postgres ids, and one merged build in the manifest', async () => {
    await receiveAndApply('one', minimalFeed());
    await receiveAndApply('two', minimalFeed());
    const summary = await build();
    assert.deepEqual({ ...summary, build: summary.build !== null }, { feeds: 2, feedFilesBuilt: 2, feedFilesFailed: 0, withoutKey: 0, build: true });

    const one = await fileOf('one');
    assert.ok(one);
    assert.equal(one.schema, SCHEMA_VERSION);
    assert.deepEqual(one.check, { missing: 0, extra: 0 }, 'the file has exactly the rows Postgres has');
    assert.match(one.key, /^timetables\/feeds\/9000020282031-tt-one\/[0-9a-f]{16}\.sqlite$/);

    const m = await readManifest(storage);
    assert.ok(m);
    assert.equal(m.file, `timetables/builds/${summary.build ?? ''}.sqlite`);
    assert.deepEqual(m.feeds.map((f) => [f.key, f.prefId]), [[KEYS.one, 16], [KEYS.two, 16]]);
    assert.deepEqual(m.previous, []);

    const db = await openBuild();
    try {
      // Every trip's Postgres id is the row the importer wrote, found by its ref.
      const trips = db.prepare(`select f.key || ':' || t.gtfs_id as ref, t.pg_id from trip t join feed f on f.id = t.feed order by ref`).all() as { ref: string; pg_id: string }[];
      const pgTrips = await sql<{ ref: string; id: string }[]>`
        select s.feed_key || ':' || t.gtfs_id as ref, t.id from public.trip t join public.gtfs_source s on s.operator_id = t.operator_id
         where s.organization_id = ${ORG} order by ref`;
      assert.deepEqual(trips.map((t) => [t.ref, t.pg_id]), pgTrips.map((t) => [t.ref, t.id]));
      // Public codes come along (stops get one on insert).
      const codes = db.prepare('select count(*) as n from stop where code is not null').get() as { n: number };
      const pgCodes = await sql<{ n: number }[]>`
        select count(*)::int as n from public.public_code c join public.stop s on s.id = c.stop_id
          join public.gtfs_source g on g.operator_id = s.operator_id where g.organization_id = ${ORG} and c.revoked_at is null`;
      assert.equal(codes.n, pgCodes[0]?.n);
      const attribution = db.prepare('select attribution from feed where key = ?').get(KEYS.one) as { attribution: string };
      assert.equal((JSON.parse(attribution.attribution) as { licence_id: string }).licence_id, 'CC BY 4.0');
    } finally {
      db.close();
    }
  });

  it('builds nothing when nothing changed', async () => {
    const before = await readManifest(storage);
    const summary = await build();
    assert.equal(summary.feedFilesBuilt, 0);
    assert.equal(summary.build, null);
    assert.deepEqual(await readManifest(storage), before);
  });

  it('builds again for a new version and keeps the replaced build for a while', async () => {
    const first = await readManifest(storage);
    assert.ok(first);
    await receiveAndApply('one', minimalFeed({
      'trips.txt': 'route_id,service_id,trip_id\nR1,平日,T1\nR1,平日,T9\n',
      'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
        + 'T1,08:00:00,08:00:00,S1,1\nT1,08:10:00,08:10:00,S2,2\nT9,18:00:00,18:00:00,S1,1\nT9,18:10:00,18:10:00,S2,2\n',
    }));
    const summary = await build();
    assert.equal(summary.feedFilesBuilt, 1, 'only the feed with a new version');
    assert.ok(summary.build && summary.build !== first.build);
    const second = await readManifest(storage);
    assert.deepEqual(second?.previous.map((p) => p.build), [first.build]);
    assert.ok(await storage.get(first.file), 'the replaced build is still there');
    const db = await openBuild();
    try {
      assert.equal((db.prepare('select count(*) as n from trip').get() as { n: number }).n, 3);
    } finally {
      db.close();
    }

    clock = new Date(clock.getTime() + KEEP_BUILDS_MS + 60_000);
    await build();
    assert.equal(await storage.get(first.file), null, 'deleted once it was replaced long enough ago');
    assert.deepEqual((await readManifest(storage))?.previous, []);
  });

  it('builds again when a public code changes, and builds a feed file gone from the bucket again', async () => {
    const before = await readManifest(storage);
    const one = await fileOf('one');
    assert.ok(one);
    await storage.delete(one.key);
    assert.equal((await build()).build, null, 'the inputs are the same: the current build still stands');

    const [stop] = await sql<{ id: string }[]>`
      select s.id from public.stop s join public.gtfs_source g on g.operator_id = s.operator_id
       where g.id = ${sources.one ?? ''} order by s.gtfs_id limit 1`;
    await sql`update public.public_code set revoked_at = now() where stop_id = ${stop?.id ?? ''} and revoked_at is null`;
    const summary = await build();
    assert.equal(summary.feedFilesFailed, 0);
    assert.equal(summary.feedFilesBuilt, 1, 'the missing feed file, built again for the new build');
    assert.ok(summary.build && summary.build !== before?.build);
    const again = await fileOf('one');
    assert.ok(again && await storage.get(again.key), 'the file is back and recorded');
    assert.equal((await readManifest(storage))?.feeds.find((f) => f.key === KEYS.one)?.file, again.key);
    const db = await openBuild();
    try {
      const row = db.prepare('select code from stop where pg_id = ?').get(stop?.id ?? '') as { code: string | null };
      assert.equal(row.code, null, 'the revoked code is gone from the build');
    } finally {
      db.close();
    }
  });

  it('keeps the current build when a feed file fails', async () => {
    const before = await readManifest(storage);
    // A file of the active version that can't be built (its copy is gone): no new build.
    await sql`update public.gtfs_source_version set timetable_file = null where source_id = ${sources.two ?? ''} and status = 'active'`;
    const [v] = await sql<{ storage_key: string }[]>`select storage_key from public.gtfs_source_version where source_id = ${sources.two ?? ''} and status = 'active'`;
    await storage.delete(v?.storage_key ?? '');
    const summary = await build();
    assert.equal(summary.feedFilesFailed, 1);
    assert.equal(summary.build, null);
    assert.deepEqual(await readManifest(storage), before);
  });
});
