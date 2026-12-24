/**
 * Codes and follow endings by ref at publish (server#174 step 3b) against a
 * local database: building a feed's file syncs its public codes, the merged
 * build places codes by ref, and a follow by ref whose stop left the feed is
 * ended before the new build is published, with the stop's name from the
 * previous build. The feed's rows are deleted in between, as server#175
 * will, so the follows can be made by ref.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import postgres from 'postgres';
import { PgImporter } from '../../src/importer.ts';
import { ImportLockLost } from '../../src/lock.ts';
import { silentLogger } from '../../src/log.ts';
import { FsStorage, sha256Hex } from '../../src/storage.ts';
import { buildTimetables, readManifest } from '../../src/timetables.ts';
import { minimalFeed } from '../zipbuilder.ts';

const databaseUrl = process.env.DATABASE_URL;
const ORG = 'test-ref-publish';
const KEY = '9000020282031-rp-one';
const DEVICE = 'f5100000-0000-4000-8000-00000000000a';

describe('codes and follows by ref at publish (database)', { skip: databaseUrl ? false : 'DATABASE_URL not set' }, () => {
  let sql: postgres.Sql;
  let dir = '';
  let storage: FsStorage;
  let importer: PgImporter;
  let source = '';
  let operator = '';
  let n = 0;

  async function cleanup(): Promise<void> {
    const ops = await sql<{ operator_id: string }[]>`select operator_id from public.gtfs_source where organization_id = ${ORG} and operator_id is not null`;
    await sql`delete from public.gtfs_source where organization_id = ${ORG}`;
    // Codes are never deleted: they stay as tombstones.
    for (const o of ops) await sql`delete from public.operator where id = ${o.operator_id}`;
    await sql`delete from public.operator_slug_history where slug like 'gtfs-test-ref-publish-%'`;
    // Codes by ref outlive their operator (operator_id set null), and a second run would find them taken.
    // Codes are never deleted (a trigger refuses): only a test, on its own local rows, turns that off.
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from public.public_code where feed_key like '9000020282031-rp-%'`;
    });
    await sql`delete from auth.users where id = ${DEVICE}`;
  }

  async function receiveAndApply(zip: Buffer): Promise<void> {
    n++;
    const uid = `rp-${String(n)}`;
    const key = `gtfs-data.jp/${ORG}/one/${uid}.zip`;
    await storage.put(key, zip, sha256Hex(zip));
    await sql`
      insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, size_bytes, sha256, starts_on, fetched_at)
      values (${source}, ${uid}, 'current', 'received', ${key}, ${zip.length}, ${sha256Hex(zip)}, '2026-12-01', now() + ${`${String(n)} seconds`}::interval)`;
    await importer.settle(source, null, { now: new Date('2026-12-02T00:00:00Z') });
  }

  const build = () => buildTimetables({ sql, storage, log: silentLogger, workDir: dir, onlySources: [source] });

  async function openBuild(): Promise<DatabaseSync> {
    const m = await readManifest(storage);
    assert.ok(m);
    const body = await storage.get(m.file);
    assert.ok(body);
    const path = join(dir, `check-${m.build}.sqlite`);
    await writeFile(path, body);
    return new DatabaseSync(path, { readOnly: true });
  }

  before(async () => {
    sql = postgres(databaseUrl ?? '', { max: 2, onnotice: () => undefined });
    await cleanup();
    dir = await mkdtemp(join(tmpdir(), 'gtfs-ref-publish-'));
    storage = new FsStorage(join(dir, 'bucket'));
    importer = new PgImporter(sql, storage, silentLogger, (o, f) => (o === ORG && f === 'one' ? KEY : undefined));
    const [src] = await sql<{ id: string }[]>`
      insert into public.gtfs_source (organization_id, feed_id, pref_id, feed_name, licence_id) values (${ORG}, 'one', 16, 'one', 'CC BY 4.0') returning id`;
    source = src?.id ?? '';
    await sql`insert into auth.users (id, is_anonymous) values (${DEVICE}, true)`;
    await sql`insert into public.device (id) values (${DEVICE})`;
  });

  after(async () => {
    await cleanup();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  });

  it('places codes in the build by ref', async () => {
    await receiveAndApply(minimalFeed());
    const summary = await build();
    assert.ok(summary.build);
    operator = (await sql<{ operator_id: string }[]>`select operator_id from public.gtfs_source where id = ${source}`)[0]?.operator_id ?? '';
    const pg = await sql<{ kind: string; ref: string; code: string }[]>`
      select kind, ref, code from public.public_code where feed_key = ${KEY} and revoked_at is null and gone_at is null order by kind, ref`;
    assert.deepEqual(pg.map((c) => `${c.kind} ${c.ref}`), [`route ${KEY}:R1`, `stop ${KEY}:S1`, `stop ${KEY}:S2`]);
    const db = await openBuild();
    try {
      const file = db.prepare(`
        select c.kind, f.key || ':' || coalesce(r.gtfs_id, s.gtfs_id) as ref, c.code from public_code c join feed f on f.id = c.feed
          left join route r on c.kind = 'route' and r.id = c.target left join stop s on c.kind = 'stop' and s.id = c.target
         order by c.kind, ref`).all() as { kind: string; ref: string; code: string }[];
      assert.deepEqual(file.map((c) => ({ ...c })), pg.map((c) => ({ kind: c.kind, ref: c.ref, code: c.code })), 'each code on its route or stop');
    } finally {
      db.close();
    }
  });

  it('ends a follow by ref whose stop left, with its name from the previous build', async () => {
    // No rows in Postgres (server#175): follows are by ref.
    assert.equal((await sql`select 1 from public.stop where operator_id = ${operator}`).length, 0, 'no stop rows');
    await sql`
      insert into public.subscription (id, operator_id, device_id, scope, feed_key, stop_ref, trip_ref) values
        ('a5130000-0000-4000-8000-000000000001', ${operator}, ${DEVICE}, 'stop', ${KEY}, ${`${KEY}:S2`}, null),
        ('a5130000-0000-4000-8000-000000000002', ${operator}, ${DEVICE}, 'trip', ${KEY}, ${`${KEY}:S1`}, ${`${KEY}:T1`})`;

    // The next version drops S2; T1 now runs S1 → S3.
    await receiveAndApply(minimalFeed({
      'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\nS1,駅前,34.70000,135.20000\nS3,病院,34.72000,135.22000\n',
      'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nT1,08:00:00,08:00:00,S1,1\nT1,08:15:00,08:15:00,S3,2\n',
    }));
    // A run that lost the import lock during the upload ends no follow (server#400).
    let asked = 0;
    const lock = { confirm: () => (++asked <= 2 ? Promise.resolve() : Promise.reject(new ImportLockLost('test'))) };
    await assert.rejects(buildTimetables({ sql, storage, log: silentLogger, workDir: dir, onlySources: [source], lock }), ImportLockLost);
    assert.equal(asked, 3, 'asked for before the feed file, the upload and the follows');
    assert.equal((await sql`select 1 from public.subscription where device_id = ${DEVICE}`).length, 2);

    const summary = await build();
    assert.ok(summary.build);

    const notices = await sql<{ subscription_id: string; reason: string; stop_ref: string; name: string | null }[]>`
      select subscription_id, reason::text, stop_ref, stop_name->>'ja' as name from public.follow_notice where device_id = ${DEVICE}`;
    assert.deepEqual(notices.map((x) => ({ ...x })), [
      { subscription_id: 'a5130000-0000-4000-8000-000000000001', reason: 'stop_removed', stop_ref: `${KEY}:S2`, name: '市役所' },
    ]);
    assert.deepEqual((await sql<{ id: string }[]>`select id from public.subscription where device_id = ${DEVICE}`).map((s) => s.id),
      ['a5130000-0000-4000-8000-000000000002'], 'the trip follow stays: its trip still stops there');
  });
});
