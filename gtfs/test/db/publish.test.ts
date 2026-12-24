/**
 * From a change in the timetable to the stored file (server#44), with stand-ins
 * for the two validators. Against a local database:
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
 */
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import type { PublishDeps } from '../../src/export/publish.ts';
import { exportKey, publishOperator, publishingOperators, removeWithdrawn } from '../../src/export/publish.ts';
import { silentLogger } from '../../src/log.ts';
import { FsStorage, sha256Hex } from '../../src/storage.ts';

const databaseUrl = process.env.DATABASE_URL;
const OP = 'fe000000-0000-4000-8000-000000000001';
const id = (kind: number, n: number): string => `fe${String(kind)}00000-0000-4000-8000-00000000000${String(n)}`;

describe('GTFS publishing (database)', { skip: databaseUrl ? false : 'DATABASE_URL not set' }, () => {
  let sql: postgres.Sql;
  let dir: string;
  let deps: PublishDeps;
  let code: string;
  let heard: string[] = [];
  let unlisten: () => Promise<void>;

  /** gtfs-jp-kit and java, answering `findings` / `notices`. */
  async function validators(findings: object[], javaExit = 0): Promise<void> {
    await writeFile(join(dir, 'gtfs-jp'), `#!/bin/sh\necho '${JSON.stringify({ findings })}'\n`);
    await writeFile(join(dir, 'java'), `#!/bin/sh\necho run >> '${join(dir, 'runs')}'\nwhile [ "$1" != -o ]; do shift; done\necho '{"notices":[]}' | tee "$2/report.json" > "$2/system_errors.json"\nexit ${String(javaExit)}\n`);
    await chmod(join(dir, 'gtfs-jp'), 0o755);
    await chmod(join(dir, 'java'), 0o755);
  }
  async function cleanup(): Promise<void> {
    await sql`delete from public.operator where id = ${OP}`;
    await sql`delete from public.gtfs_feed where operator_id is null`;
    await sql`delete from public.operator_slug_history where slug = 'gtfs-publish-test'`;
  }
  const publish = (): ReturnType<typeof publishOperator> => publishOperator(deps, OP);
  const remove = (): ReturnType<typeof removeWithdrawn> => removeWithdrawn(deps);
  /** The deps with a storage that fails in one call. */
  const broken = (calls: Partial<PublishDeps['storage']>): PublishDeps => ({ ...deps, storage: Object.assign(Object.create(deps.storage) as PublishDeps['storage'], calls) });
  const stored = (): Promise<Buffer | null> => deps.storage.get(exportKey(code));
  const feed = async (): Promise<Record<string, unknown>> => (await sql`select * from public.gtfs_feed where feed_code = ${code}`)[0] ?? {};
  /** The payloads a change sends. */
  async function sends(change: () => Promise<unknown>): Promise<string[]> {
    heard = [];
    await change();
    await sql`select pg_notify('buspilot_gtfs', 'end')`;
    while (!heard.includes('end')) await new Promise((r) => { setTimeout(r, 5); });
    // Other test files may be at work in the same database.
    return heard.filter((p) => p === OP || p === '');
  }

  before(async () => {
    sql = postgres(databaseUrl ?? '', { max: 1, onnotice: () => undefined });
    dir = await mkdtemp(join(tmpdir(), 'gtfs-publish-test-'));
    deps = {
      sql, storage: new FsStorage(join(dir, 'bucket')), log: silentLogger,
      tools: { gtfsJpKit: join(dir, 'gtfs-jp'), mobilityDataJar: 'x.jar', java: join(dir, 'java'), timeoutMs: 10_000, memoryMb: 1024 },
      now: () => new Date('2026-12-23T16:00:00Z'),
    };
    await validators([]);
    await cleanup();
    await sql`insert into public.operator (id, slug, name, default_visibility) values (${OP}, 'gtfs-publish-test', ${sql.json({ ja: 'みほん町' })}, 'public')`;
    await sql`insert into public.stop (id, operator_id, name, location) values
      (${id(2, 1)}, ${OP}, ${sql.json({ ja: '駅前', 'ja-Hrkt': 'えきまえ' })}, 'SRID=4326;POINT(135.1953 34.7067)'),
      (${id(2, 2)}, ${OP}, ${sql.json({ ja: '役場', 'ja-Hrkt': 'やくば' })}, 'SRID=4326;POINT(135.1915 34.6995)')`;
    await sql`insert into public.route (id, operator_id, name, fare_kind, fare_yen) values
      (${id(1, 1)}, ${OP}, ${sql.json({ ja: '循環線' })}, 'flat', 200), (${id(1, 2)}, ${OP}, ${sql.json({ ja: '病院線' })}, 'free', null)`;
    await sql`insert into public.trip_pattern (id, operator_id, route_id, name) values (${id(3, 1)}, ${OP}, ${id(1, 1)}, 'A'), (${id(3, 2)}, ${OP}, ${id(1, 2)}, 'B')`;
    await sql`insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
      select ${OP}::uuid, p, n, s, n * 300, n * 300 from unnest(array[${id(3, 1)}, ${id(3, 2)}]::uuid[]) p, (values (1, ${id(2, 1)}::uuid), (2, ${id(2, 2)}::uuid)) v(n, s)`;
    await sql`insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values (${id(5, 1)}, ${OP}, '毎日', 127, '2026-04-01', '2027-03-31')`;
    await sql`insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values
      (${id(6, 1)}, ${OP}, ${id(3, 1)}, ${id(5, 1)}, 28800), (${id(6, 2)}, ${OP}, ${id(3, 2)}, ${id(5, 1)}, 28800)`;
    const req = await sql.listen('buspilot_gtfs', (p) => { heard.push(p); });
    unlisten = () => req.unlisten();
  });
  after(async () => {
    await unlisten();
    await cleanup();
    await sql.end();
    await rm(dir, { recursive: true, force: true });
  });

  it('edits send nothing until publishing is on', async () => {
    assert.deepEqual(await sends(() => sql`update public.stop set notes = notes where operator_id = ${OP}`), []);
    assert.deepEqual(await sends(() => sql`insert into public.gtfs_publication (operator_id, website) values (${OP}, 'https://example.org/')`), [OP]);
    code = (await sql<{ feed_code: string }[]>`select feed_code from public.gtfs_publication where operator_id = ${OP}`)[0]?.feed_code ?? '';
    assert.deepEqual(await sends(() => sql`update public.route set sort_order = 1 where operator_id = ${OP}`), []);
    assert.equal(await publish(), 'off');
    assert.deepEqual([await stored(), await feed()], [null, {}]);
  });

  it('then every table of the timetable does, once per statement', async () => {
    assert.deepEqual(await sends(() => sql`update public.gtfs_publication set enabled = true where operator_id = ${OP}`), [OP]);
    assert.ok((await publishingOperators(sql)).includes(OP));
    const shape = (): Promise<unknown> => sql`insert into public.shape (id, operator_id, geom, source) values (${id(4, 1)}, ${OP}, 'SRID=4326;LINESTRING(135.1953 34.7067, 135.1915 34.6995)', 'drawn')`;
    assert.deepEqual(await sends(shape), [OP]);
    const override = (): Promise<unknown> => sql`insert into public.operator_entitlement_override (operator_id, key, value, reason) values (${OP}, 'gtfs_publishing', 'true', 'test')`;
    assert.deepEqual(await sends(override), [OP]);
    for (const table of ['route', 'stop', 'shape', 'operator_entitlement_override', 'trip_pattern', 'pattern_stop', 'trip', 'service_calendar']) {
      assert.deepEqual(await sends(() => sql`update public.${sql(table)} set operator_id = operator_id where operator_id = ${OP}`), [OP], table);
    }
    const exception = (): Promise<unknown> => sql`insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type) values (${OP}, ${id(5, 1)}, '2027-01-01', '2027-01-01', 'removed')`;
    assert.deepEqual(await sends(exception), [OP]);
    assert.deepEqual(await sends(() => sql`delete from public.calendar_exception where operator_id = ${OP}`), [OP]);
    assert.deepEqual(await sends(() => sql`delete from public.calendar_exception where operator_id = ${OP}`), [], 'nothing changed');
    assert.deepEqual(await sends(() => sql`update public.operator set timezone = 'Asia/Seoul' where id = ${OP}`), [OP]);
    assert.deepEqual(await sends(() => sql`update public.operator set timezone = 'Asia/Tokyo' where id = ${OP}`), [OP]);
    assert.deepEqual(await sends(() => sql`update public.operator set shift_end_margin_minutes = shift_end_margin_minutes where id = ${OP}`), []);
    assert.deepEqual(await sends(() => sql`update public.national_holiday set name = name where date = '2027-01-01'`), ['']);
  });

  it('stores a good file and says so', async () => {
    assert.equal(await publish(), 'published');
    const zip = await stored();
    assert.ok(zip);
    const row = await feed();
    assert.deepEqual([row.status, row.sha256, row.size_bytes, row.version, row.licence], ['ok', sha256Hex(zip), zip.length, '20261224_010000', 'CC-BY-4.0']);
    assert.deepEqual((row.route_ids as string[]).sort(), [id(1, 1), id(1, 2)]);
    assert.ok((row.problems as { code: string }[]).some((p) => p.code === 'stop-no-english-name'));
  });

  it('leaves an unchanged file alone and does not check it again', async () => {
    await rm(join(dir, 'runs'));
    const before = await feed();
    assert.equal(await publish(), 'unchanged');
    assert.equal((await feed()).version, before.version);
    await assert.rejects(rm(join(dir, 'runs')), 'no validator ran');
  });

  it('keeps the last good file while the timetable has errors', async () => {
    const good = await stored();
    await sql`update public.route set fare_kind = null, fare_yen = null where id = ${id(1, 1)}`;
    assert.equal(await publish(), 'blocked');
    const row = await feed();
    assert.deepEqual([row.status, (row.problems as unknown[])[0], row.version], ['blocked', { code: 'route-no-fare', severity: 'error', id: id(1, 1), name: '循環線' }, '20261224_010000']);
    assert.deepEqual(await stored(), good);
  });

  it('and is good again when the change is undone', async () => {
    await sql`update public.route set fare_kind = 'flat', fare_yen = 200 where id = ${id(1, 1)}`;
    assert.equal(await publish(), 'published');
    assert.equal((await feed()).status, 'ok');
  });

  it('a route that goes private takes the file with it at once, whatever the next build says', async () => {
    assert.deepEqual(await remove(), { rebuild: [], failed: false });
    await sql`update public.route set active = false where id = ${id(1, 2)}`;
    assert.deepEqual(await remove(), { rebuild: [], failed: false }, 'only switched off');
    await sql`update public.route set active = true, visibility = 'invited_eta' where id = ${id(1, 2)}`;
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
    const row = await feed();
    assert.deepEqual([await stored(), row.status, row.version, row.storage_key, row.route_ids], [null, 'pending', null, null, []]);
    assert.deepEqual(await remove(), { rebuild: [], failed: false });
    assert.equal(await publish(), 'published');
    assert.deepEqual((await feed()).route_ids, [id(1, 1)]);
    await sql`update public.route set visibility = null where id = ${id(1, 2)}`;
    assert.equal(await publish(), 'published');
  });

  it('so does a deleted one', async () => {
    await sql`update public.gtfs_feed set route_ids = route_ids || ${id(1, 9)}::uuid where feed_code = ${code}`;
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
    assert.equal(await publish(), 'published');
  });

  it('a route without a bus in the file\'s days is not in it', async () => {
    await sql`insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values (${id(5, 2)}, ${OP}, '来年度', 127, '2028-04-01', '2029-03-31')`;
    await sql`update public.trip set service_calendar_id = ${id(5, 2)} where id = ${id(6, 2)}`;
    assert.equal(await publish(), 'published');
    assert.deepEqual((await feed()).route_ids, [id(1, 1)]);
    await sql`update public.trip set service_calendar_id = ${id(5, 1)} where id = ${id(6, 2)}`;
  });

  it('an upload whose answer is lost is not taken for the old file', async () => {
    // Route 2 is back and gets uploaded, but nobody hears that it worked.
    const lost = broken({
      put: async (...args) => {
        await deps.storage.put(...args);
        const row = await feed();
        assert.deepEqual([[...new Set(row.route_ids as string[])].sort(), row.content_hash], [[id(1, 1), id(1, 2)], null]);
        throw new Error('timeout');
      },
    });
    await assert.rejects(publishOperator(lost, OP), /timeout/);
    // Undone before the next build: the timetable is the old one again.
    await sql`update public.route set visibility = 'invited_eta' where id = ${id(1, 2)}`;
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
    assert.equal(await stored(), null);
    assert.equal(await publish(), 'published');
    await sql`update public.route set visibility = null where id = ${id(1, 2)}`;
    assert.equal(await publish(), 'published');
  });

  it('nor does a failed upload forget what the old file shows', async () => {
    await sql`update public.route set active = false where id = ${id(1, 2)}`;
    await assert.rejects(publishOperator(broken({ put: () => Promise.reject(new Error('down')) }), OP), /down/);
    await sql`update public.route set active = true, visibility = 'invited_eta' where id = ${id(1, 2)}`;
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
    await sql`update public.route set visibility = null where id = ${id(1, 2)}`;
    assert.equal(await publish(), 'published');
  });

  it('a finding blocks, a check that did not run is tried again', async () => {
    const good = await stored();
    await sql`update public.route set name = ${sql.json({ ja: '新循環線' })} where id = ${id(1, 1)}`;
    await validators([{ severity: 'ERROR', code: 'bad-thing', file: 'stops.txt', message: 'm' }, { severity: 'INFO', code: 'hint' }]);
    assert.equal(await publish(), 'blocked');
    assert.deepEqual((await feed()).findings, [{ tool: 'gtfs-jp-kit', code: 'bad-thing', severity: 'error', count: 1, file: 'stops.txt', sample: 'm' }]);
    await validators([], 1);
    assert.equal(await publish(), 'retry');
    assert.equal((await feed()).status, 'error');
    assert.deepEqual(await stored(), good);
    await validators([]);
    assert.equal(await publish(), 'published');
    assert.notDeepEqual(await stored(), good);
  });

  it('switching off removes the file; a failed removal is tried again and does not leave a gap', async () => {
    await sql`update public.gtfs_publication set enabled = false where operator_id = ${OP}`;
    assert.deepEqual(await removeWithdrawn(broken({ delete: () => Promise.reject(new Error('down')) })), { rebuild: [], failed: true });
    assert.ok((await feed()).storage_key);
    // The file is deleted, but the row is not: switched on again, it is stored again.
    const half = broken({ delete: async (key) => { await deps.storage.delete(key); throw new Error('stopped'); } });
    assert.equal((await removeWithdrawn(half)).failed, true);
    await sql`update public.gtfs_publication set enabled = true where operator_id = ${OP}`;
    assert.equal(await publish(), 'published');
    assert.ok(await stored());
    await sql`update public.gtfs_publication set enabled = false where operator_id = ${OP}`;
    assert.equal(await publish(), 'off');
    assert.deepEqual(await remove(), { rebuild: [], failed: false });
    assert.deepEqual([await stored(), await feed()], [null, {}]);
  });

  it('deleting the operator does too', async () => {
    await sql`update public.gtfs_publication set enabled = true where operator_id = ${OP}`;
    assert.equal(await publish(), 'published');
    assert.ok((await sends(() => sql`delete from public.operator where id = ${OP}`)).includes(OP));
    assert.ok(await stored());
    await remove();
    assert.deepEqual([await stored(), await feed()], [null, {}]);
  });
});
