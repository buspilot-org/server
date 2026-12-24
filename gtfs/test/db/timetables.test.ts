/**
 * Timetable files (server#172) against a local database: a feed imported by
 * the importer gets its file, without Postgres ids (server#175: its rows are
 * only in the file, keyed by ref), the files are
 * merged into a build named in the manifest, a run without changes builds
 * nothing, a new version gives a new build, old builds are deleted after
 * KEEP_BUILDS_MS, a feed file missing in the bucket is built again, a
 * changed public code gives a new build, and a feed file that fails keeps
 * the current build. Each build has its area files (server#173): built from
 * the merged file with operator slugs and visibility from Postgres,
 * deleted with their build unless a newer one still names them.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
 */
import assert from 'node:assert/strict';
import { SCHEMA_VERSION } from '../../src/sqlite.ts';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import type { AreaFileBody } from '../../src/areas/build.ts';
import { areaKeys } from '../../src/areas/publish.ts';
import postgres from 'postgres';
import { PgImporter } from '../../src/importer.ts';
import { ImportLockLost } from '../../src/lock.ts';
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
    // Codes by ref outlive their operator (operator_id set null), and a second run would find them taken.
    // Codes are never deleted (a trigger refuses): only a test, on its own local rows, turns that off.
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from public.public_code where feed_key like '9000020282031-tt-%'`;
    });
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

  /** The current build's area file of Toyama (both test feeds are filed there). */
  async function toyama(): Promise<AreaFileBody> {
    const m = await readManifest(storage);
    const f = m?.areas?.files.find((a) => a.id === 'jp-16');
    assert.ok(f, 'a Toyama area file');
    const body = await storage.get(f.key);
    assert.ok(body);
    assert.equal(sha256Hex(body), f.sha256);
    return JSON.parse(gunzipSync(body).toString('utf8')) as AreaFileBody;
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

  it('builds a file per feed by ref, and one merged build in the manifest', async () => {
    await receiveAndApply('one', minimalFeed());
    await receiveAndApply('two', minimalFeed());
    const summary = await build();
    assert.deepEqual({ ...summary, build: summary.build !== null }, { feeds: 2, feedFilesBuilt: 2, feedFilesFailed: 0, withoutKey: 0, build: true });

    const one = await fileOf('one');
    assert.ok(one);
    assert.equal(one.schema, SCHEMA_VERSION);
    assert.match(one.key, /^timetables\/feeds\/9000020282031-tt-one\/[0-9a-f]{16}\.sqlite$/);

    const m = await readManifest(storage);
    assert.ok(m);
    assert.equal(m.file, `timetables/builds/${summary.build ?? ''}-${m.sha256.slice(0, 16)}.sqlite`);
    assert.deepEqual(m.feeds.map((f) => [f.key, f.prefId]), [[KEYS.one, 16], [KEYS.two, 16]]);
    assert.deepEqual(m.previous, []);

    const db = await openBuild();
    try {
      // No Postgres ids: the rows are in the file only (server#175).
      const withIds = db.prepare(`select (select count(*) from trip where pg_id is not null) + (select count(*) from stop where pg_id is not null)
                                        + (select count(*) from route where pg_id is not null) as n`).get() as { n: number };
      assert.equal(withIds.n, 0);
      assert.equal((db.prepare('select count(*) as n from trip').get() as { n: number }).n, 2);
      // Codes by ref (issued at the feed file's build) come along.
      const codes = db.prepare('select count(*) as n from stop where code is not null').get() as { n: number };
      const pgCodes = await sql<{ n: number }[]>`
        select count(*)::int as n from public.public_code c where c.kind = 'stop' and c.feed_key in ${sql([KEYS.one, KEYS.two])}
           and c.revoked_at is null and c.gone_at is null`;
      assert.ok(codes.n > 0);
      assert.equal(codes.n, pgCodes[0]?.n);
      const attribution = db.prepare('select attribution from feed where key = ?').get(KEYS.one) as { attribution: string };
      assert.equal((JSON.parse(attribution.attribution) as { licence_id: string }).licence_id, 'CC BY 4.0');
      // What the engine took from Postgres before (server#173): operators, routes, every code.
      const fileOps = db.prepare('select operator_pg_id as id, operator_slug as slug, operator_name as name, default_visibility from feed order by operator_slug').all()
        .map((o) => ({ ...o, name: JSON.parse((o as { name: string }).name) as unknown }));
      const pgOps = await sql`
        select o.id, o.slug, o.name, o.default_visibility::text from public.operator o join public.gtfs_source s on s.operator_id = o.id
         where s.organization_id = ${ORG} order by o.slug`;
      assert.deepEqual(fileOps, pgOps.map((o) => ({ ...o })));
      const [pgRoutes] = await sql<{ n: number }[]>`
        select count(*)::int as n from public.route r join public.gtfs_source s on s.operator_id = r.operator_id where s.organization_id = ${ORG}`;
      assert.equal(pgRoutes?.n, 0, 'no route rows in Postgres');
      const fileCodes = db.prepare('select count(*) as n from public_code').get() as { n: number };
      const pgAllCodes = await sql<{ n: number }[]>`
        select count(*)::int as n from public.public_code c join public.gtfs_source g on g.operator_id = c.operator_id where g.organization_id = ${ORG}`;
      assert.equal(fileCodes.n, pgAllCodes[0]?.n);
    } finally {
      db.close();
    }

    // The area files of the build, with the catalogue (server#173).
    assert.ok(m.areas);
    for (const key of areaKeys(m.areas)) assert.ok(await storage.get(key), key);
    const area = await toyama();
    const ops = await sql<{ id: string; slug: string }[]>`
      select o.id, o.slug from public.operator o join public.gtfs_source s on s.operator_id = o.id where s.organization_id = ${ORG} order by o.slug`;
    assert.deepEqual(area.operators.map((o) => [o.id, o.slug, o.feedKey]).sort(), ops.map((o) => [o.id, o.slug, o.slug.endsWith('one') ? KEYS.one : KEYS.two]).sort());
    assert.equal(area.trips.length, 2);
    assert.deepEqual(area.trips.map((t) => t.ref).sort(), [`${KEYS.one}:T1`, `${KEYS.two}:T1`]);
    assert.deepEqual(area.trips.map((t) => t.id).sort(), [`${KEYS.one}:T1`, `${KEYS.two}:T1`], 'trips by ref');
    const catalogue = JSON.parse((await storage.get(m.areas.catalogue.key))?.toString('utf8') ?? '') as { areas: { id: string; version: string }[] };
    assert.deepEqual(catalogue.areas.map((a) => [a.id, a.version]), m.areas.files.map((f) => [f.id, f.version]));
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

    assert.equal((await toyama()).trips.length, 3, 'the area file has the new trip');
    assert.notDeepEqual(second.areas?.files, first.areas?.files);

    clock = new Date(clock.getTime() + KEEP_BUILDS_MS + 60_000);
    await build();
    assert.equal(await storage.get(first.file), null, 'deleted once it was replaced long enough ago');
    for (const key of areaKeys(first.areas)) assert.equal(await storage.get(key), null, `${key} deleted with its build`);
    for (const key of areaKeys(second.areas)) assert.ok(await storage.get(key), `${key} of the current build stays`);
    assert.deepEqual((await readManifest(storage))?.previous, []);
  });

  it('carries a feed\'s flat fare, boarding rules and stop headsigns to the area file (server#111, server#114)', async () => {
    await receiveAndApply('two', minimalFeed({
      'fare_attributes.txt': 'fare_id,price,currency_type,payment_method,transfers\nF,200,JPY,0,0\n',
      'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign,pickup_type,drop_off_type\n'
        + 'T1,08:00:00,08:00:00,S1,1,市役所方面,0,1\nT1,08:10:00,08:10:00,S2,2,,1,0\n',
    }));
    assert.ok((await build()).build);
    const area = await toyama();
    assert.deepEqual(area.operators.map((o) => [o.feedKey, o.fare]), [[KEYS.one, null], [KEYS.two, 200]]);
    const op = area.operators.findIndex((o) => o.feedKey === KEYS.two);
    const patterns = area.patterns.filter((p) => area.routes[p.route]?.op === op);
    assert.deepEqual(patterns.map((p) => [p.noPickup, p.noDropOff, p.headsigns]), [[[1], [0], [{ ja: '市役所方面' }, null]]]);
  });

  it('builds again when an operator is no longer public, and leaves it out of the area file', async () => {
    const before = await readManifest(storage);
    await sql`update public.operator set default_visibility = 'invited_eta'
               where id = (select operator_id from public.gtfs_source where id = ${sources.two ?? ''})`;
    const summary = await build();
    assert.ok(summary.build && summary.build !== before?.build);
    assert.deepEqual((await toyama()).operators.map((o) => o.feedKey), [KEYS.one]);
    await sql`update public.operator set default_visibility = 'public'
               where id = (select operator_id from public.gtfs_source where id = ${sources.two ?? ''})`;
    assert.ok((await build()).build);
    assert.equal((await toyama()).operators.length, 2);
  });

  it('hands the publisher\'s live data addresses to the engine, and builds again when they change (server#47)', async () => {
    const realtime = { trip_update_url: 'https://rt.example/tu.pb', vehicle_position_url: 'https://rt.example/vp.pb' };
    await sql`update public.gtfs_source set realtime = ${sql.json(realtime)} where id = ${sources.one ?? ''}`;
    const summary = await build();
    assert.ok(summary.build);
    assert.equal(summary.feedFilesBuilt, 0, 'no feed file is built again for it');
    const db = await openBuild();
    try {
      const rows = db.prepare('select key, realtime from feed order by key').all() as { key: string; realtime: string | null }[];
      assert.deepEqual(rows.map((r) => [r.key, r.realtime === null ? null : JSON.parse(r.realtime) as unknown]), [[KEYS.one, realtime], [KEYS.two, null]]);
    } finally {
      db.close();
    }
    assert.equal(JSON.stringify(await toyama()).includes('rt.example'), false, 'the addresses are not public');
    assert.equal((await build()).build, null);
  });

  it('builds again when a public code changes, and builds a feed file gone from the bucket again', async () => {
    const before = await readManifest(storage);
    const one = await fileOf('one');
    assert.ok(one);
    await storage.delete(one.key);
    assert.equal((await build()).build, null, 'the inputs are the same: the current build still stands');

    const [stop] = await sql<{ ref: string }[]>`
      select ref from public.public_code where feed_key = ${KEYS.one} and kind = 'stop' and revoked_at is null order by ref limit 1`;
    assert.ok(stop);
    await sql`update public.public_code set revoked_at = now() where ref = ${stop.ref} and kind = 'stop' and revoked_at is null`;
    const gtfsId = decodeURIComponent(stop.ref.slice(KEYS.one.length + 1));
    const summary = await build();
    assert.equal(summary.feedFilesFailed, 0);
    assert.equal(summary.feedFilesBuilt, 1, 'the missing feed file, built again for the new build');
    assert.ok(summary.build && summary.build !== before?.build);
    const again = await fileOf('one');
    assert.ok(again && await storage.get(again.key), 'the file is back and recorded');
    assert.equal((await readManifest(storage))?.feeds.find((f) => f.key === KEYS.one)?.file, again.key);
    const db = await openBuild();
    try {
      const row = db.prepare('select s.code from stop s join feed f on f.id = s.feed where f.key = ? and s.gtfs_id = ?').get(KEYS.one, gtfsId) as { code: string | null };
      assert.equal(row.code, null, 'the revoked code is gone from the build');
      const revoked = db.prepare(`select c.revoked from public_code c join stop s on s.id = c.target join feed f on f.id = s.feed
                                   where f.key = ? and s.gtfs_id = ? and c.revoked = 1`).all(KEYS.one, gtfsId);
      assert.equal(revoked.length, 1, 'kept as revoked, for the "not shown here any more" page');
    } finally {
      db.close();
    }
  });

  it('builds a feed file that changed in the bucket again (server#160)', async () => {
    const one = await fileOf('one');
    assert.ok(one);
    const bad = Buffer.from('not the file');
    await storage.put(one.key, bad, sha256Hex(bad));
    const [stop] = await sql<{ ref: string }[]>`
      select ref from public.public_code where feed_key = ${KEYS.one} and kind = 'stop' and revoked_at is null order by ref limit 1`;
    assert.ok(stop);
    await sql`update public.public_code set revoked_at = now() where ref = ${stop.ref} and kind = 'stop' and revoked_at is null`;
    const summary = await build();
    assert.equal(summary.feedFilesFailed, 0);
    assert.equal(summary.feedFilesBuilt, 1, 'the changed feed file, built again');
    assert.ok(summary.build);
    const again = await fileOf('one');
    assert.ok(again);
    const body = await storage.get(again.key);
    assert.ok(body && sha256Hex(body) === again.sha256, 'the bucket holds the file as recorded');
  });

  it('moves a feed that becomes restricted out of the public area files, and back (server#217)', async () => {
    const catalogueText = async (key: string | undefined) => (await storage.get(key ?? ''))?.toString('utf8') ?? '';
    const before = await readManifest(storage);
    assert.ok(before?.restrictedAreas, 'named also while no feed is restricted');
    assert.deepEqual(before.restrictedAreas.files, []);
    await sql`update public.gtfs_source set access = 'restricted' where id = ${sources.two ?? ''}`;
    assert.ok((await build()).build, 'the access alone gives a new build');
    const m = await readManifest(storage);
    assert.ok(m?.areas && m.restrictedAreas);
    assert.deepEqual((await toyama()).operators.map((o) => o.feedKey), [KEYS.one]);
    assert.ok(!(await catalogueText(m.areas.catalogue.key)).includes(KEYS.two));
    const file = m.restrictedAreas.files[0];
    assert.ok(file && m.restrictedAreas.files.length === 1);
    const restricted = JSON.parse(gunzipSync(await storage.get(file.key) ?? Buffer.alloc(0)).toString('utf8')) as AreaFileBody;
    assert.deepEqual(restricted.operators.map((o) => o.feedKey), [KEYS.two]);
    const db = await openBuild();
    try {
      assert.deepEqual(db.prepare('select key, access from feed order by key').all().map((r) => Object.values(r)), [[KEYS.one, 'open'], [KEYS.two, 'restricted']]);
    } finally {
      db.close();
    }

    await sql`update public.gtfs_source set access = 'open' where id = ${sources.two ?? ''}`;
    assert.ok((await build()).build);
    assert.equal((await toyama()).operators.length, 2);
    const replaced = (await readManifest(storage))?.previous.find((p) => p.build === m.build);
    assert.ok(replaced?.areas?.includes(file.key), 'its restricted file is deleted with its build');
  });

  it('publishes nothing, ends no follow and deletes nothing without the import lock (server#400)', async () => {
    const before = await readManifest(storage);
    const [src] = await sql<{ feed_name: string }[]>`select feed_name from public.gtfs_source where id = ${sources.one ?? ''}`;
    // Something new to publish, and old builds to delete.
    await sql`update public.gtfs_source set feed_name = 'renamed' where id = ${sources.one ?? ''}`;
    const lost = new ImportLockLost('test');
    const deleted: string[] = [];
    const watched = Object.assign(Object.create(storage) as FsStorage, { delete: (key: string) => { deleted.push(key); return storage.delete(key); } });
    const held = { confirm: () => Promise.resolve() };
    const gone = { confirm: () => Promise.reject(lost) };
    const deps = { sql, storage: watched, log: silentLogger, workDir: dir, onlySources: Object.values(sources) };
    const later = () => new Date(clock.getTime() + 2 * KEEP_BUILDS_MS);
    // Lost while it built: not even the build is uploaded.
    const builds = async () => (await readdir(join(dir, 'bucket', 'timetables', 'builds'))).sort();
    const filesBefore = await builds();
    await assert.rejects(buildTimetables({ ...deps, now: later, lock: gone }), ImportLockLost);
    assert.deepEqual([await readManifest(storage), await builds()], [before, filesBefore]);
    // Nothing new to publish, but old builds due for deletion: kept as well.
    await sql`update public.gtfs_source set feed_name = ${src?.feed_name ?? ''} where id = ${sources.one ?? ''}`;
    assert.ok((before?.previous.length ?? 0) > 0);
    assert.equal((await buildTimetables({ ...deps, now: later, lock: gone })).build, null);
    assert.deepEqual([await readManifest(storage), deleted], [before, []]);
    // With the lock, the same run does it.
    assert.equal((await buildTimetables({ ...deps, now: later, lock: held })).build, null);
    assert.ok(deleted.length > 0);
    assert.deepEqual((await readManifest(storage))?.previous, []);
  });

  it('the same build made twice never overwrites the first file (server#400)', async () => {
    const m = await readManifest(storage);
    assert.ok(m);
    const body = await storage.get(m.file);
    // As a run that started before this build was published: it sees no manifest and makes the same build again, later.
    const blind = Object.assign(Object.create(storage) as FsStorage, {
      get: (key: string) => (key === 'timetables/manifest.json' ? Promise.resolve(null) : storage.get(key)),
    });
    clock = new Date(clock.getTime() + 60_000);
    const builds = async () => (await readdir(join(dir, 'bucket', 'timetables', 'builds'))).sort();
    const filesBefore = await builds();
    // It loses the lock during the upload, or while it ends follows: no manifest, and its own file is deleted again.
    for (const held of [1, 2]) {
      let asked = 0;
      const lock = { confirm: () => (++asked <= held ? Promise.resolve() : Promise.reject(new ImportLockLost('test'))) };
      await assert.rejects(buildTimetables({ sql, storage: blind, log: silentLogger, workDir: dir, now, onlySources: Object.values(sources), lock }), ImportLockLost);
      assert.equal(asked, held + 1);
      assert.deepEqual(await readManifest(storage), m);
      assert.ok(body && (await storage.get(m.file))?.equals(body));
      assert.deepEqual(await builds(), filesBefore);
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
