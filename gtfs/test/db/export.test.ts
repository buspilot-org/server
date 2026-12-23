/**
 * The export reads only what is public, straight from the database
 * (server#44). Against a local database:
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import { parseCsv } from '../../src/csv.ts';
import { buildFeed } from '../../src/export/build.ts';
import { exportOperator } from '../../src/export/export.ts';
import type { ExportSource } from '../../src/export/source.ts';
import { readExportSource } from '../../src/export/source.ts';

const databaseUrl = process.env.DATABASE_URL;
const OP = 'fd000000-0000-4000-8000-000000000001';
const id = (kind: number, n: number): string => `fd${String(kind)}00000-0000-4000-8000-00000000000${String(n)}`;
const now = new Date('2026-12-23T16:00:00Z'); // 24 December in Japan

describe('GTFS export (database)', { skip: databaseUrl ? false : 'DATABASE_URL not set' }, () => {
  let sql: postgres.Sql;

  async function cleanup(): Promise<void> {
    await sql`delete from public.operator where id = ${OP}`;
    // Deleting an operator keeps its slug reserved for good: free the test's slug again.
    await sql`delete from public.operator_slug_history where slug = 'gtfs-export-test'`;
  }
  const read = async (): Promise<ExportSource> => {
    const source = await readExportSource(sql, OP, now);
    assert.ok(source);
    return source;
  };

  before(async () => {
    sql = postgres(databaseUrl ?? '', { max: 2, onnotice: () => undefined });
    await cleanup();
    await sql`insert into public.operator (id, slug, name, default_visibility) values (${OP}, 'gtfs-export-test', ${sql.json({ ja: 'みほん町', en: 'Mihon Town' })}, 'public')`;
    // Stop 2 is shared with the school route; stop 3 is the school's alone.
    await sql`insert into public.stop (id, operator_id, name, location) values
      (${id(2, 1)}, ${OP}, ${sql.json({ ja: '駅前', 'ja-Hrkt': 'えきまえ', en: 'Station' })}, 'SRID=4326;POINT(135.1953 34.7067)'),
      (${id(2, 2)}, ${OP}, ${sql.json({ ja: '役場', 'ja-Hrkt': 'やくば', en: 'Town Hall' })}, 'SRID=4326;POINT(135.1915 34.6995)'),
      (${id(2, 3)}, ${OP}, ${sql.json({ ja: 'ひみつ幼稚園', en: 'Secret kindergarten' })}, 'SRID=4326;POINT(135.1866 34.6897)')`;
    await sql`insert into public.route (id, operator_id, name, visibility, fare_kind, fare_yen) values
      (${id(1, 1)}, ${OP}, ${sql.json({ ja: '循環線', en: 'Loop' })}, null, 'flat', 200),
      (${id(1, 2)}, ${OP}, ${sql.json({ ja: 'ひみつ園バス', en: 'Secret school bus' })}, 'invited_eta', null, null)`;
    await sql`insert into public.shape (id, operator_id, geom, source) values
      (${id(4, 1)}, ${OP}, 'SRID=4326;LINESTRING(135.1953 34.7067, 135.1940 34.7030, 135.1915 34.6995)', 'drawn'),
      (${id(4, 2)}, ${OP}, 'SRID=4326;LINESTRING(135.1915 34.6995, 135.1866 34.6897)', 'drawn')`;
    await sql`insert into public.trip_pattern (id, operator_id, route_id, shape_id, name, direction) values
      (${id(3, 1)}, ${OP}, ${id(1, 1)}, ${id(4, 1)}, '循環', 0), (${id(3, 2)}, ${OP}, ${id(1, 2)}, ${id(4, 2)}, '園', 0)`;
    await sql`insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset, dist_along_shape)
      select ${OP}::uuid, ${id(3, 1)}::uuid, n, s, o, o, d from (values (1, ${id(2, 1)}::uuid, 0, 0::float8),
        (2, ${id(2, 2)}::uuid, 300, (select extensions.st_length(geom) from public.shape where id = ${id(4, 1)}))) v(n, s, o, d)`;
    await sql`insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
      (${OP}, ${id(3, 2)}, 1, ${id(2, 2)}, 0, 0), (${OP}, ${id(3, 2)}, 2, ${id(2, 3)}, 300, 300)`;
    await sql`insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
      (${id(5, 1)}, ${OP}, '平日', 31, '2026-04-01', '2027-03-31'), (${id(5, 2)}, ${OP}, 'ひみつ園', 31, '2026-04-01', '2027-03-31')`;
    await sql`insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values
      (${id(6, 1)}, ${OP}, ${id(3, 1)}, ${id(5, 1)}, 28800), (${id(6, 2)}, ${OP}, ${id(3, 2)}, ${id(5, 2)}, 28800)`;
  });

  after(async () => {
    await cleanup();
    await sql.end();
  });

  it('gives nothing until the settings are saved', async () => {
    assert.equal(await readExportSource(sql, OP, now), null);
    await sql`insert into public.gtfs_publication (operator_id, website) values (${OP}, 'https://example.org/')`;
    assert.ok(await readExportSource(sql, OP, now));
  });

  it('exports the public route and nothing of the school', async () => {
    const source = await read();
    assert.deepEqual(source.routes.map((r) => r.id), [id(1, 1)]);
    assert.deepEqual(source.stops.map((s) => s.id), [id(2, 1), id(2, 2)]);
    assert.deepEqual(source.shapes.map((s) => s.id), [id(4, 1)]);
    assert.deepEqual(source.calendars.map((c) => c.id), [id(5, 1)]);
    assert.deepEqual(source.trips.map((t) => t.id), [id(6, 1)]);
    const { files, problems } = buildFeed(source, 'v1');
    assert.deepEqual(problems, []);
    const all = [...files.values()].join('\n');
    assert.doesNotMatch(all, /ひみつ|Secret/);
    for (const secret of [id(1, 2), id(2, 3), id(3, 2), id(4, 2), id(5, 2), id(6, 2)]) assert.ok(!all.includes(secret), secret);
  });

  it('covers yesterday to 90 days ahead, in the operator\'s time zone', async () => {
    const source = await read();
    assert.deepEqual([source.from, source.to, source.holidaysTo], ['2026-12-23', '2027-03-24', '2027-12-31']);
    assert.ok(source.days.some((d) => d.day === '2027-01-01' && d.regular && !d.runs));
  });

  it('measures the shape like the stops along it', async () => {
    const rows = parseCsv(buildFeed(await read(), 'v1').files.get('stop_times.txt') ?? '').rows;
    const shape = parseCsv(buildFeed(await read(), 'v1').files.get('shapes.txt') ?? '').rows;
    assert.equal(shape.length, 3);
    assert.equal(rows[1]?.shape_dist_traveled, shape[2]?.shape_dist_traveled);
  });

  it('does not call a feed publishable when no validator ran', async () => {
    const result = await exportOperator(sql, OP, { gtfsJpKit: null, mobilityDataJar: null, java: 'java', timeoutMs: 1000, memoryMb: 256 }, now);
    assert.ok(result);
    assert.equal(result.ok, false);
    assert.deepEqual(result.tools.map((t) => t.status), ['skipped', 'skipped']);
    const later = await exportOperator(sql, OP, { gtfsJpKit: null, mobilityDataJar: null, java: 'java', timeoutMs: 1000, memoryMb: 256 }, new Date(now.getTime() + 60_000));
    assert.ok(later);
    assert.equal(later.contentHash, result.contentHash);
    assert.notEqual(later.version, result.version);
  });
});
