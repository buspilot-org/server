/**
 * From a change in the timetable to the stored file (server#44), with stand-ins
 * for the two validators. Against a local database:
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
 */
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import type { RealtimeIndex } from '../../src/export/build.ts';
import type { PublishDeps } from '../../src/export/publish.ts';
import { exportKey, publishOperator, publishingOperators, removeWithdrawn, unbuiltOperators } from '../../src/export/publish.ts';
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
  const stored = (): Promise<Buffer | null> => deps.storage.get(exportKey(deps, code));
  const feed = async (): Promise<Record<string, unknown>> => (await sql`select * from public.gtfs_feed where feed_code = ${code}`)[0] ?? {};
  /** Two minutes later: nothing sent before can still arrive. */
  const later = (): Promise<unknown> => sql`update public.gtfs_feed set storage_since = now() - interval '121 seconds' where feed_code = ${code} and storage_claim is not null`;
  const visibility = (v: string | null): Promise<unknown> => sql`update public.route set visibility = ${v} where id = ${id(1, 2)}`;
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
    sql = postgres(databaseUrl ?? '', { max: 4, onnotice: () => undefined });
    dir = await mkdtemp(join(tmpdir(), 'gtfs-publish-test-'));
    deps = {
      sql, storage: new FsStorage(join(dir, 'bucket')), feeds: null, log: silentLogger,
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

  it('with the ids in it, for the realtime feeds', async () => {
    const realtime = (await feed()).realtime as RealtimeIndex;
    assert.deepEqual(realtime.trips[id(6, 1)], [id(6, 1), id(1, 1), id(3, 1), id(5, 1)]);
    assert.deepEqual(realtime.patterns[id(3, 1)], [[1, id(2, 1), id(2, 1)], [2, id(2, 2), id(2, 2)]]);
    assert.equal(realtime.calendars[id(5, 1)]?.[0], '2026-12-23');
  });

  it('and says when only those change', async () => {
    const live: string[] = [];
    const req = await sql.listen('buspilot_live', (p) => { live.push(p); });
    await sql`update public.gtfs_feed set checked_at = now() where feed_code = ${code}`;
    await sql`update public.gtfs_feed set realtime = realtime || '{"x": 1}' where feed_code = ${code}`;
    await sql`update public.gtfs_feed set realtime = realtime - 'x' where feed_code = ${code}`;
    await sql`select pg_notify('buspilot_live', 'end')`;
    while (!live.includes('end')) await new Promise((r) => { setTimeout(r, 5); });
    await req.unlisten();
    assert.deepEqual(live.filter((p) => p === `gtfs_feed:${OP}`).length, 2);
  });

  it('leaves an unchanged file alone and does not check it again', async () => {
    await rm(join(dir, 'runs'));
    const before = await feed();
    // As for a file stored before there was an index.
    await sql`update public.gtfs_feed set realtime = null where feed_code = ${code}`;
    assert.equal(await publish(), 'unchanged');
    assert.equal((await feed()).version, before.version);
    assert.deepEqual((await feed()).realtime, before.realtime);
    // Another process stores a newer file while this one builds.
    const racing = new Proxy(sql, {
      apply: (target, self, args: unknown[]) => {
        const run = (): Promise<unknown> => (Reflect.apply as (f: unknown, self: unknown, args: unknown[]) => Promise<unknown>)(target, self, args);
        if (!String((args[0] as string[])[0]).includes('set realtime =')) return run();
        return sql`update public.gtfs_feed set content_hash = ${'0'.repeat(64)}, realtime = '{"v": 1}' where feed_code = ${code}`.then(run);
      },
    });
    assert.equal(await publishOperator({ ...deps, sql: racing }, OP), 'unchanged');
    assert.deepEqual((await feed()).realtime, { v: 1 });
    await sql`update public.gtfs_feed set content_hash = ${before.content_hash as string}, realtime = ${sql.json(before.realtime as RealtimeIndex)} where feed_code = ${code}`;
    await assert.rejects(rm(join(dir, 'runs')), 'no validator ran');
  });

  it('keeps the last good file while the timetable has errors', async () => {
    const good = await stored();
    const { realtime } = await feed();
    await sql`update public.pattern_stop set stop_sequence = 7 where pattern_id = ${id(3, 1)} and stop_sequence = 2`;
    await sql`update public.route set fare_kind = null, fare_yen = null where id = ${id(1, 1)}`;
    assert.equal(await publish(), 'blocked');
    const row = await feed();
    assert.deepEqual([row.status, (row.problems as unknown[])[0], row.version], ['blocked', { code: 'route-no-fare', severity: 'error', id: id(1, 1), name: '循環線' }, '20261224_010000']);
    assert.deepEqual(await stored(), good);
    assert.deepEqual((await feed()).realtime, realtime, 'the ids of that file, not of the timetable now');
    await sql`update public.pattern_stop set stop_sequence = 2 where pattern_id = ${id(3, 1)} and stop_sequence = 7`;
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
    assert.deepEqual([await stored(), row.status, row.version, row.storage_key, row.route_ids, row.realtime], [null, 'pending', null, null, [], null]);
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
    await visibility('invited_eta');
    assert.deepEqual(await remove(), { rebuild: [], failed: false });
    assert.equal(await stored(), null);
    assert.equal((await feed()).status, 'pending');
    assert.equal(await publish(), 'retry', 'the upload may still arrive');
    // It does, on top of the deletion, and after a restart.
    await deps.storage.put(exportKey(deps, code), Buffer.from('late'), sha256Hex(Buffer.from('late')));
    assert.deepEqual(await remove(), { rebuild: [], failed: false }, 'deleted again at each look');
    assert.equal(await stored(), null);
    await deps.storage.put(exportKey(deps, code), Buffer.from('late'), sha256Hex(Buffer.from('late')));
    await later();
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
    assert.equal(await stored(), null);
    assert.equal(await publish(), 'published');
    assert.deepEqual((await feed()).route_ids, [id(1, 1)]);
    await sql`update public.route set visibility = null where id = ${id(1, 2)}`;
    assert.equal(await publish(), 'published');
  });

  it('nor does a failed upload forget what the old file shows', async () => {
    await sql`update public.route set active = false where id = ${id(1, 2)}`;
    await assert.rejects(publishOperator(broken({ put: () => Promise.reject(new Error('down')) }), OP), /down/);
    assert.ok(await stored());
    await sql`update public.route set active = true, visibility = 'invited_eta' where id = ${id(1, 2)}`;
    assert.deepEqual(await remove(), { rebuild: [], failed: false });
    assert.equal(await stored(), null);
    await later();
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
    await sql`update public.route set visibility = null where id = ${id(1, 2)}`;
    assert.equal(await publish(), 'published');
  });

  it('a route that goes private during the build or the upload does not get out', async () => {
    await sql`update public.route set name = ${sql.json({ ja: '環状線' })} where id = ${id(1, 1)}`;
    // During the checks: MobilityData's stand-in waits for the change.
    await writeFile(join(dir, 'gtfs-jp'), `#!/bin/sh\ntouch '${join(dir, 'checking')}'\nwhile [ ! -e '${join(dir, 'go')}' ]; do sleep 0.05; done\necho '{"findings":[]}'\n`);
    const building = publish();
    while (await readFile(join(dir, 'checking')).then(() => false, () => true)) await new Promise((r) => { setTimeout(r, 10); });
    await visibility('invited_eta');
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false }, 'the old file goes while the build runs');
    assert.equal(await stored(), null);
    await writeFile(join(dir, 'go'), '');
    assert.equal(await building, 'retry');
    assert.equal(await stored(), null);
    await validators([]);
    await visibility(null);
    assert.equal(await publish(), 'published');

    // During the upload: it arrives after the deletion.
    await sql`update public.route set name = ${sql.json({ ja: '循環線' })} where id = ${id(1, 1)}`;
    const slow = broken({
      put: async (...args) => {
        await visibility('invited_eta');
        assert.deepEqual(await remove(), { rebuild: [], failed: false });
        assert.equal(await stored(), null);
        await deps.storage.put(...args);
      },
    });
    assert.equal(await publishOperator(slow, OP), 'retry');
    assert.deepEqual(await remove(), { rebuild: [], failed: false });
    assert.equal(await stored(), null, 'gone at once');
    assert.equal(await publish(), 'retry');
    await later();
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
    assert.equal(await publish(), 'published');
    assert.deepEqual((await feed()).route_ids, [id(1, 1)]);

    // Switched off during the upload: no row is left behind, and no file.
    await visibility(null);
    const off = broken({
      put: async (...args) => {
        await sql`update public.gtfs_publication set enabled = false where operator_id = ${OP}`;
        await remove();
        await deps.storage.put(...args);
      },
    });
    assert.equal(await publishOperator(off, OP), 'retry');
    await remove();
    assert.equal(await stored(), null);
    await later();
    await remove();
    assert.deepEqual([await stored(), await feed()], [null, {}]);
    await sql`update public.gtfs_publication set enabled = true where operator_id = ${OP}`;
    assert.equal(await publish(), 'published');
  });

  it('an unanswered upload with nothing private in it leaves no gap', async () => {
    await sql`update public.route set color = '112233' where id = ${id(1, 1)}`;
    const lost = broken({ put: async (...args) => { await deps.storage.put(...args); throw new Error('timeout'); } });
    await sql`update public.gtfs_feed set status = 'blocked' where feed_code = ${code}`;
    await assert.rejects(publishOperator(lost, OP), /timeout/);
    assert.deepEqual(await remove(), { rebuild: [], failed: false });
    assert.ok(await stored());
    await later();
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false }, 'and is stored anew');
    assert.equal((await feed()).realtime, null, 'whose ids are in it, nobody knows');
    assert.deepEqual(await unbuiltOperators(sql), [OP]);
    assert.ok(await stored());
    assert.equal(await publish(), 'published');
  });

  it('a removal that acts on what it saw earlier leaves a newer file alone', async () => {
    await sql`update public.gtfs_publication set enabled = false where operator_id = ${OP}`;
    await remove();
    await sql`insert into public.gtfs_feed (feed_code, operator_id, status) values (${code}, ${OP}, 'blocked')`;
    // The look has read the row; before it acts, publishing is on again and a build is done.
    let first = true;
    const slow = new Proxy(sql, {
      apply: (target, self, args: unknown[]) => {
        const query = (Reflect.apply as (f: unknown, self: unknown, args: unknown[]) => Promise<unknown>)(target, self, args);
        if (!first || !String((args[0] as string[])[0]).includes('as gone')) return query;
        first = false;
        return query.then(async (rows) => {
          await sql`update public.gtfs_publication set enabled = true where operator_id = ${OP}`;
          assert.equal(await publish(), 'published');
          return rows;
        });
      },
    });
    await removeWithdrawn({ ...deps, sql: slow });
    assert.equal(first, false);
    assert.ok(await stored());
    assert.equal((await feed()).status, 'ok');
  });

  it('an upload does not start long after its check', async () => {
    await sql`update public.route set color = '223344' where id = ${id(1, 1)}`;
    let t = 0;
    const slow = { ...broken({ put: () => Promise.reject(new Error('sent')) }), clock: () => (t += 31_000) };
    assert.equal(await publishOperator(slow, OP), 'retry');
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
    assert.equal(await publish(), 'published');
  });

  it('an unanswered upload is accounted for after a removal and a new file', async () => {
    await sql`update public.route set color = '334455' where id = ${id(1, 1)}`;
    const asleep = broken({
      put: async (...args) => {
        await visibility('invited_eta');
        await later();
        await remove();
        assert.equal(await publish(), 'published');
        await deps.storage.put(...args);
        throw new Error('timeout');
      },
    });
    await assert.rejects(publishOperator(asleep, OP), /timeout/);
    await remove();
    assert.equal(await stored(), null, 'the file with the private route is gone');
    await later();
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
    assert.equal(await publish(), 'published');
    await visibility(null);
    assert.equal(await publish(), 'published');
  });

  it('nothing new is stored while a deletion may still take effect', async () => {
    // The deletion hangs, the upload it interrupted is answered meanwhile.
    await sql`update public.route set color = '556677' where id = ${id(1, 1)}`;
    let hang = (): void => undefined;
    let removing: Promise<unknown> = Promise.resolve();
    const both = broken({
      put: async (...args) => {
        await visibility('invited_eta');
        await new Promise<void>((started) => {
          removing = removeWithdrawn(broken({ delete: () => new Promise((_, reject) => { hang = () => { reject(new Error('timeout')); }; started(); }) }));
        });
        await deps.storage.put(...args);
      },
    });
    assert.equal(await publishOperator(both, OP), 'retry');
    hang();
    await removing;
    assert.deepEqual(await remove(), { rebuild: [], failed: false });
    assert.equal(await publish(), 'retry');
    // A deletion late in the two minutes gets its own.
    await sql`update public.gtfs_feed set storage_since = now() - interval '119 seconds' where feed_code = ${code}`;
    await removeWithdrawn(broken({ delete: () => Promise.reject(new Error('timeout')) }));
    const [row] = await sql<{ s: number }[]>`select extract(epoch from now() - storage_since)::float8 as s from public.gtfs_feed where feed_code = ${code}`;
    assert.ok(row && row.s < 60);
    await later();
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
    assert.deepEqual(await unbuiltOperators(sql), [OP]);
    await visibility(null);
    assert.equal(await publish(), 'published');
    assert.deepEqual(await unbuiltOperators(sql), []);
  });

  it('two processes do not store at the same time', async () => {
    await sql`update public.route set color = '445566' where id = ${id(1, 1)}`;
    const during = broken({
      put: async (...args) => {
        assert.equal(await publish(), 'retry');
        await deps.storage.put(...args);
      },
    });
    assert.equal(await publishOperator(during, OP), 'published');
  });

  it('one feed whose deletion hangs does not hold up another', async () => {
    await sql`insert into public.gtfs_feed (feed_code, storage_key) values ('hangs', 'exports/hangs/gtfs.zip'), ('goes', 'exports/goes/gtfs.zip')`;
    let release = (): void => undefined;
    const half = broken({ delete: (key) => (key.includes('hangs') ? new Promise((r) => { release = r; }) : deps.storage.delete(key)) });
    const removing = removeWithdrawn(half);
    while ((await sql`select from public.gtfs_feed where feed_code = 'goes'`).length > 0) await new Promise((r) => { setTimeout(r, 5); });
    release();
    await removing;
    assert.equal((await sql`select from public.gtfs_feed where feed_code = 'hangs'`).length, 0);
  });

  it('is stored again when the feeds move to a bucket of their own', async () => {
    const own: PublishDeps = { ...deps, feeds: new FsStorage(join(dir, 'public')) };
    const isPublic = (): Promise<Buffer | null> => new FsStorage(join(dir, 'public')).get(`${code}/gtfs.zip`);
    assert.equal(await publishOperator(own, OP), 'retry', 'not before the old one is gone');
    assert.deepEqual(await removeWithdrawn(own), { rebuild: [OP], failed: false });
    assert.equal(await stored(), null);
    assert.equal(await publishOperator(own, OP), 'published');
    assert.ok(await isPublic());
    // Without the settings the public file can't be removed: it says so, and does not forget it.
    assert.deepEqual(await remove(), { rebuild: [], failed: true });
    assert.equal(await publish(), 'retry');
    assert.equal((await feed()).storage_key, `${code}/gtfs.zip`);
    await visibility('invited_eta');
    assert.deepEqual(await removeWithdrawn(own), { rebuild: [], failed: false });
    assert.ok(!await isPublic());
    await visibility(null);
    await later();
    await remove();
    await sql`delete from public.gtfs_feed where feed_code = ${code}`;
    assert.equal(await publish(), 'published');
  });

  it('an upload that arrives after everything was settled is still accounted for', async () => {
    await sql`update public.route set color = '778899' where id = ${id(1, 1)}`;
    const asleep = broken({
      put: async (...args) => {
        await sql`update public.gtfs_publication set enabled = false where operator_id = ${OP}`;
        await later();
        await remove();
        assert.deepEqual(await feed(), {});
        await deps.storage.put(...args);
      },
    });
    assert.equal(await publishOperator(asleep, OP), 'retry');
    await remove();
    assert.deepEqual([await stored(), await feed()], [null, {}]);
    await sql`update public.gtfs_publication set enabled = true where operator_id = ${OP}`;
    assert.equal(await publish(), 'published');
  });

  it('tells Office about a new result, not about each check', async () => {
    const told: string[] = [];
    const live = await sql.listen('buspilot_live', (p) => { if (p.startsWith('gtfs_feed:') || p === 'end') told.push(p); });
    await sql`update public.gtfs_feed set checked_at = now() where feed_code = ${code}`;
    await sql`update public.gtfs_feed set status = 'blocked' where feed_code = ${code}`;
    await sql`update public.gtfs_feed set status = 'ok' where feed_code = ${code}`;
    await sql.begin(async (tx) => {
      await tx`delete from public.gtfs_feed where feed_code = ${code}`;
      await tx`select pg_notify('buspilot_live', 'gtfs_feed:deleted')`;
    });
    await sql`select pg_notify('buspilot_live', 'end')`;
    while (!told.includes('end')) await new Promise((r) => { setTimeout(r, 5); });
    await live.unlisten();
    assert.deepEqual(told, [...Array.from({ length: 3 }, () => `gtfs_feed:${OP}`), 'gtfs_feed:deleted', 'end']);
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
    await later();
    // The file is deleted, but the row is not: switched on again, it is stored again.
    const half = broken({ delete: async (key) => { await deps.storage.delete(key); throw new Error('stopped'); } });
    assert.equal((await removeWithdrawn(half)).failed, true);
    await sql`update public.gtfs_publication set enabled = true where operator_id = ${OP}`;
    assert.equal(await publish(), 'retry', 'the deletion may still take effect');
    await later();
    assert.deepEqual(await remove(), { rebuild: [OP], failed: false });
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
