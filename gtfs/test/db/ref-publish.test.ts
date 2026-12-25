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

  it('moves riders to the next edition of a route, also without a new build (server#498)', async () => {
    const DEVICE_ROUTE = 'a5130000-0000-4000-8000-000000000011';
    const DEVICE_TRIP = 'a5130000-0000-4000-8000-000000000012';
    const files = (editions: [id: string, from: string, to: string][]) => minimalFeed({
      'routes.txt': `route_id,agency_id,route_long_name,route_type\n${editions.map(([id]) => `R_${id},A,循環線,3\n`).join('')}`,
      'calendar.txt': `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${
        editions.map(([id, from, to]) => `C_${id},1,1,1,1,1,1,1,${from},${to}\n`).join('')}`,
      'trips.txt': `route_id,service_id,trip_id\n${editions.map(([id]) => `R_${id},C_${id},T_${id}\n`).join('')}`,
      'stop_times.txt': `trip_id,arrival_time,departure_time,stop_id,stop_sequence\n${
        editions.map(([id]) => `T_${id},08:00:00,08:00:00,S1,1\nT_${id},08:10:00,08:10:00,S2,2\n`).join('')}`,
    });
    const dec: [string, string, string] = ['20261202', '20261202', '20261228'];
    const jan: [string, string, string] = ['20261229', '20261229', '20270401'];
    const at = (time: string) => buildTimetables({ sql, storage, log: silentLogger, workDir: dir, onlySources: [source], now: () => new Date(time) });
    const state = async () => {
      const [r] = await sql<{ routes: string[]; trip: string; joined: string[]; notices: number }[]>`
        select (select array_agg(split_part(route_ref, ':', 2) order by route_ref) from public.subscription_route where subscription_id = ${DEVICE_ROUTE}) as routes,
               (select split_part(trip_ref, ':', 2) from public.subscription where id = ${DEVICE_TRIP}) as trip,
               (select array_agg(split_part(route_ref, ':', 2) order by route_ref) from public.public_route_member where device_id = ${DEVICE}) as joined,
               (select count(*)::int from public.follow_notice where device_id = ${DEVICE}) as notices`;
      return { ...r };
    };

    await sql`delete from public.subscription where device_id = ${DEVICE}`;
    await sql`delete from public.follow_notice where device_id = ${DEVICE}`;
    await receiveAndApply(files([dec, jan]));
    assert.ok((await at('2026-12-19T19:00:00Z')).build);

    // Followed after the build that has both editions.
    await sql.begin(async (tx) => {
      await tx`
        insert into public.subscription (id, operator_id, device_id, scope, feed_key, stop_ref, trip_ref) values
          (${DEVICE_ROUTE}, ${operator}, ${DEVICE}, 'routes', ${KEY}, ${`${KEY}:S1`}, null),
          (${DEVICE_TRIP}, ${operator}, ${DEVICE}, 'trip', ${KEY}, ${`${KEY}:S1`}, ${`${KEY}:T_20261202`})`;
      await tx`insert into public.subscription_route (operator_id, subscription_id, route_ref) values (${operator}, ${DEVICE_ROUTE}, ${`${KEY}:R_20261202`})`;
    });
    await sql`insert into public.public_route_member (device_id, operator_id, feed_key, route_ref) values (${DEVICE}, ${operator}, ${KEY}, ${`${KEY}:R_20261202`})`;

    assert.equal((await at('2026-12-20T19:00:00Z')).build, null, 'no new build');
    const both = ['R_20261202', 'R_20261229'];
    assert.deepEqual(await state(), { routes: both, trip: 'T_20261202', joined: both, notices: 0 });
    assert.equal((await at('2026-12-28T19:00:00Z')).build, null, '04:00 on the first day of the new edition');
    assert.deepEqual(await state(), { routes: both, trip: 'T_20261229', joined: both, notices: 0 });
    assert.equal((await at('2026-12-29T19:00:00Z')).build, null);
    assert.deepEqual(await state(), { routes: ['R_20261229'], trip: 'T_20261229', joined: ['R_20261229'], notices: 0 });

    // The next file has only a later edition: riders and the code of the route that left go on.
    const [code] = await sql<{ code: string }[]>`select code from public.public_code where ref = ${`${KEY}:R_20261229`} and gone_at is null`;
    await receiveAndApply(files([['20270115', '20270115', '20270401']]));
    assert.ok((await at('2027-01-14T19:00:00Z')).build);
    assert.deepEqual(await state(), { routes: ['R_20270115'], trip: 'T_20270115', joined: ['R_20270115'], notices: 0 });
    const [opens] = await sql<{ ref: string }[]>`select ref from public.resolve_public_code_ref(${code?.code ?? ''})`;
    assert.equal(opens?.ref, `${KEY}:R_20270115`);
    const db = await openBuild();
    try {
      const target = db.prepare('select r.gtfs_id, r.code from public_code c join route r on r.id = c.target where c.code = ?').get(code?.code ?? '') as { gtfs_id: string; code: string };
      assert.equal(target.gtfs_id, 'R_20270115', 'also in the build the live API reads');
      assert.notEqual(target.code, code?.code, 'the route keeps its own code');
    } finally {
      db.close();
    }
  });

  it('moves riders within the published build when a new file can\'t be built (server#498)', async () => {
    const FOLLOW = 'a5130000-0000-4000-8000-000000000021';
    const edition = (id: string, from: string, to: string) => ({ id, from, to });
    const files = (editions: { id: string; from: string; to: string }[]) => minimalFeed({
      'routes.txt': `route_id,agency_id,route_long_name,route_type\n${editions.map((e) => `R_${e.id},A,循環線,3\n`).join('')}`,
      'calendar.txt': `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${
        editions.map((e) => `C_${e.id},1,1,1,1,1,1,1,${e.from},${e.to}\n`).join('')}`,
      'trips.txt': `route_id,service_id,trip_id\n${editions.map((e) => `R_${e.id},C_${e.id},T_${e.id}\n`).join('')}`,
      'stop_times.txt': `trip_id,arrival_time,departure_time,stop_id,stop_sequence\n${
        editions.map((e) => `T_${e.id},08:00:00,08:00:00,S1,1\nT_${e.id},08:10:00,08:10:00,S2,2\n`).join('')}`,
    });
    const at = (time: string) => buildTimetables({ sql, storage, log: silentLogger, workDir: dir, onlySources: [source], now: () => new Date(time) });
    const both = [edition('a_20261202', '20261202', '20261228'), edition('a_20261229', '20261229', '20270401')];
    await receiveAndApply(files(both));
    assert.ok((await at('2026-12-19T19:00:00Z')).build);
    await sql.begin(async (tx) => {
      await tx`insert into public.subscription (id, operator_id, device_id, scope, feed_key, stop_ref) values (${FOLLOW}, ${operator}, ${DEVICE}, 'routes', ${KEY}, ${`${KEY}:S1`})`;
      await tx`insert into public.subscription_route (operator_id, subscription_id, route_ref) values (${operator}, ${FOLLOW}, ${`${KEY}:R_a_20261202`})`;
    });
    await receiveAndApply(files([...both, edition('b', '20261202', '20270401')]));
    await storage.delete(`gtfs-data.jp/${ORG}/one/rp-${String(n)}.zip`);
    const run = await at('2026-12-20T19:00:00Z');
    assert.deepEqual([run.feedFilesFailed, run.build], [1, null]);
    assert.deepEqual((await sql<{ r: string }[]>`select split_part(route_ref, ':', 2) as r from public.subscription_route where subscription_id = ${FOLLOW} order by 1`).map((x) => x.r),
      ['R_a_20261202', 'R_a_20261229']);
  });

  describe('a check of the follows that is still due (server#506)', () => {
    const FOLLOW = 'a5130000-0000-4000-8000-000000000031';
    const files = (line: string, dates: [id: string, from: string, to: string][]) => minimalFeed({
      'routes.txt': `route_id,agency_id,route_long_name,route_type\n${dates.map(([id]) => `${line}_${id},A,循環線,3\n`).join('')}`,
      'calendar.txt': `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${
        dates.map(([id, from, to]) => `C_${id},1,1,1,1,1,1,1,${from},${to}\n`).join('')}`,
      'trips.txt': `route_id,service_id,trip_id\n${dates.map(([id]) => `${line}_${id},C_${id},T_${id}\n`).join('')}`,
      'stop_times.txt': `trip_id,arrival_time,departure_time,stop_id,stop_sequence\n${
        dates.map(([id]) => `T_${id},08:00:00,08:00:00,S1,1\nT_${id},08:10:00,08:10:00,S2,2\n`).join('')}`,
    });
    const dec: [string, string, string] = ['20261202', '20261202', '20261228'];
    const jan: [string, string, string] = ['20261229', '20261229', '20270401'];
    const at = (time: string) => buildTimetables({ sql, storage, log: silentLogger, workDir: dir, onlySources: [source], now: () => new Date(time) });
    const state = async () => {
      const [r] = await sql<{ routes: string[] | null; notices: number }[]>`
        select (select array_agg(split_part(route_ref, ':', 2) order by route_ref) from public.subscription_route where subscription_id = ${FOLLOW}) as routes,
               (select count(*)::int from public.follow_notice where device_id = ${DEVICE}) as notices`;
      return { ...r };
    };
    /** The follow of the December edition, published. */
    const start = async (line: string) => {
      await sql`delete from public.subscription where device_id = ${DEVICE}`;
      await sql`delete from public.follow_notice where device_id = ${DEVICE}`;
      await receiveAndApply(files(line, [dec]));
      assert.ok((await at('2026-12-19T19:00:00Z')).build);
      await sql.begin(async (tx) => {
        await tx`insert into public.subscription (id, operator_id, device_id, scope, feed_key, stop_ref) values (${FOLLOW}, ${operator}, ${DEVICE}, 'routes', ${KEY}, ${`${KEY}:S1`})`;
        await tx`insert into public.subscription_route (operator_id, subscription_id, route_ref) values (${operator}, ${FOLLOW}, ${`${KEY}:${line}_20261202`})`;
      });
    };

    it('is made up for with the next run, also one without a new build', async () => {
      await start('F');
      await receiveAndApply(files('F', [jan]));
      await sql`alter function private.move_ref_follows(text, jsonb, jsonb) rename to move_ref_follows_off`;
      try {
        assert.ok((await at('2026-12-28T19:00:00Z')).build, 'the timetable is published all the same');
      } finally {
        await sql`alter function private.move_ref_follows_off(text, jsonb, jsonb) rename to move_ref_follows`;
      }
      assert.deepEqual(await state(), { routes: ['F_20261202'], notices: 0 });
      assert.deepEqual((await readManifest(storage))?.unchecked?.map((u) => [u.key, u.files.length]), [[KEY, 1]]);

      assert.equal((await at('2026-12-29T19:00:00Z')).build, null, 'no new build');
      assert.deepEqual(await state(), { routes: ['F_20261229'], notices: 0 });
      assert.equal((await readManifest(storage))?.unchecked, undefined, 'done');
    });

    it('is tried once more in the same run', async () => {
      await start('G');
      await receiveAndApply(files('G', [jan]));
      let calls = 0;
      const once = new Proxy(sql, {
        get: (target, name) => {
          // The first transaction reads what the build is made of, the second moves the follows.
          if (name === 'begin' && ++calls === 2) return () => Promise.reject(new Error('connection lost'));
          return Reflect.get(target, name) as unknown;
        },
      });
      assert.ok((await buildTimetables({ sql: once, storage, log: silentLogger, workDir: dir, onlySources: [source], now: () => new Date('2026-12-28T19:00:00Z') })).build);
      assert.equal(calls, 3);
      assert.deepEqual(await state(), { routes: ['G_20261229'], notices: 0 });
      assert.equal((await readManifest(storage))?.unchecked, undefined);
    });

    it('is remembered when single follows fail, or the feed is held', async () => {
      await start('I');
      await receiveAndApply(files('I', [jan]));
      await sql`
        create function public.test_refuse_follow_route() returns trigger language plpgsql as $$ begin raise exception 'refused'; end $$`;
      await sql`create trigger test_refuse before insert on public.subscription_route for each row execute function public.test_refuse_follow_route()`;
      try {
        assert.ok((await at('2026-12-28T19:00:00Z')).build);
      } finally {
        await sql`drop function public.test_refuse_follow_route() cascade`;
      }
      assert.deepEqual(await state(), { routes: ['I_20261202'], notices: 0 });
      assert.equal((await readManifest(storage))?.unchecked?.length, 1);

      // Three more followed stops, none of them in the file: held.
      await sql`
        insert into public.subscription (operator_id, device_id, scope, feed_key, stop_ref)
        select ${operator}, ${DEVICE}, 'stop', ${KEY}, ${`${KEY}:gone`} || n from generate_series(1, 3) n`;
      assert.equal((await at('2026-12-29T19:00:00Z')).build, null);
      assert.deepEqual(await state(), { routes: ['I_20261202'], notices: 0 });
      assert.equal((await readManifest(storage))?.unchecked?.length, 1, 'still due');

      await sql`delete from public.subscription where device_id = ${DEVICE} and scope = 'stop'`;
      assert.equal((await at('2026-12-30T19:00:00Z')).build, null);
      assert.deepEqual(await state(), { routes: ['I_20261229'], notices: 0 });
      assert.equal((await readManifest(storage))?.unchecked, undefined);
    });

    it('lets a follow go whose next edition another one of the phone has (server#505)', async () => {
      const LATER = 'a5130000-0000-4000-8000-000000000032';
      await start('J');
      await receiveAndApply(files('J', [dec, jan]));
      await sql.begin(async (tx) => {
        await tx`insert into public.subscription (id, operator_id, device_id, scope, feed_key, stop_ref) values (${LATER}, ${operator}, ${DEVICE}, 'routes', ${KEY}, ${`${KEY}:S1`})`;
        await tx`insert into public.subscription_route (operator_id, subscription_id, route_ref) values (${operator}, ${LATER}, ${`${KEY}:J_20261229`})`;
      });
      assert.ok((await at('2026-12-20T19:00:00Z')).build);
      assert.deepEqual(await state(), { routes: ['J_20261202'], notices: 0 });
      assert.equal((await at('2026-12-29T19:00:00Z')).build, null);
      assert.deepEqual(await state(), { routes: null, notices: 0 });
      assert.deepEqual((await sql<{ id: string }[]>`select id from public.subscription where device_id = ${DEVICE}`).map((x) => x.id), [LATER]);
    });

    it('waits for a feed that is missing from a build, with its codes', async () => {
      await start('H');
      const [code] = await sql<{ code: string }[]>`select code from public.public_code where ref = ${`${KEY}:H_20261202`} and gone_at is null`;
      await sql`update public.gtfs_source set status = 'gone' where id = ${source}`;
      assert.ok((await at('2026-12-20T19:00:00Z')).build, 'a build without the feed');
      assert.deepEqual((await readManifest(storage))?.unchecked?.map((u) => u.key), [KEY]);
      assert.deepEqual(await state(), { routes: ['H_20261202'], notices: 0 });

      await sql`update public.gtfs_source set status = 'ok' where id = ${source}`;
      await receiveAndApply(files('H', [jan]));
      assert.ok((await at('2026-12-28T19:00:00Z')).build);
      assert.deepEqual(await state(), { routes: ['H_20261229'], notices: 0 });
      assert.equal((await sql<{ ref: string }[]>`select ref from public.resolve_public_code_ref(${code?.code ?? ''})`)[0]?.ref, `${KEY}:H_20261229`);
      assert.equal((await readManifest(storage))?.unchecked, undefined);
    });
  });
});
