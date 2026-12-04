/**
 * A feed whose names are over the database's size limits (server#98) is
 * imported with the names cut, instead of being rolled back as a whole
 * (server#134). Against a local database:
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import { applyModel } from '../../src/apply.ts';
import { openFeed } from '../../src/feed.ts';
import { buildModel } from '../../src/model.ts';
import { buildZip } from '../zipbuilder.ts';

const databaseUrl = process.env.DATABASE_URL;

describe('names over the database limits (database)', { skip: databaseUrl ? false : 'DATABASE_URL not set' }, () => {
  let sql: postgres.Sql;
  let sourceId = '';

  async function cleanup(): Promise<void> {
    const ops = await sql<{ operator_id: string }[]>`select operator_id from public.gtfs_source where organization_id = 'test-limits' and operator_id is not null`;
    await sql`delete from public.gtfs_source where organization_id = 'test-limits'`;
    for (const o of ops) await sql`delete from public.operator where id = ${o.operator_id}`;
    // Deleting an operator keeps its slug reserved for good: free the test's slug again.
    await sql`delete from public.operator_slug_history where slug like 'gtfs-test-limits-long%'`;
  }

  before(async () => {
    sql = postgres(databaseUrl ?? '', { max: 2, onnotice: () => undefined });
    await cleanup();
    const [src] = await sql<{ id: string }[]>`
      insert into public.gtfs_source (organization_id, feed_id, pref_id, feed_name) values ('test-limits', 'long', 28, '長い名前') returning id`;
    sourceId = src?.id ?? '';
  });

  after(async () => {
    await cleanup();
    await sql.end();
  });

  it('imports a feed whose names are over the limits, cut, instead of rolling it back', async () => {
    const langs = ['en', 'ja-Hrkt', 'ko', 'zh-Hans', 'zh-Hant', 'fr', 'de', 'es', 'it', 'pt', 'th'];
    const files: Record<string, string> = {
      'agency.txt': `agency_id,agency_name,agency_url,agency_timezone\nA,${'町'.repeat(600)},https://example.org,Asia/Tokyo\n`,
      'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon,platform_code\n'
        + `S1,${'𠮷'.repeat(501)},34.70000,135.20000,${'1'.repeat(60)}\nS2,${'停'.repeat(500)},34.71000,135.21000,\n`,
      'routes.txt': `route_id,agency_id,route_short_name,route_long_name,route_type\nR1,A,${'系'.repeat(120)},${'線'.repeat(800)},3\n`,
      'trips.txt': `route_id,service_id,trip_id,trip_headsign\nR1,平日,T1,${'行'.repeat(700)}\n`,
      'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\nT1,08:00:00,08:00:00,S1,1\nT1,08:10:00,08:10:00,S2,2\n',
      'calendar.txt': `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${'平'.repeat(255)},1,1,1,1,1,0,0,20261201,20270331\n`,
      'translations.txt': `table_name,field_name,language,translation,record_id\n${langs.map((l) => `stops,stop_name,${l},${'x'.repeat(600)},S1`).join('\n')}\n`,
    };
    files['trips.txt'] = (files['trips.txt'] ?? '').replace('R1,平日,', `R1,${'平'.repeat(255)},`);
    const model = buildModel(openFeed(buildZip(Object.entries(files).map(([name, data]) => ({ name, data })))));
    // The agency name, 10 languages of S1's name, its platform code, the route's name and short name, the calendar name, the headsign.
    assert.equal(model.cuts.length, 16);
    assert.deepEqual(model.findings.find((f) => f.code === 'languages-cut')?.sample, ['stops.txt:stop_name:S1']);
    const result = await applyModel(sql, { sourceId, organizationId: 'test-limits', feedId: 'long', feedName: '長い名前', operatorId: null }, model);
    assert.equal(result.status, 'applied');
    const op = result.operatorId;
    const [r] = await sql<{ op: number; stop: number; langs: number; pc: number; atLimit: number; route: number; short: number; head: number; pattern: number; cal: number }[]>`
      select (select char_length(name->>'ja') from public.operator where id = ${op})::int as op,
             (select char_length(name->>'ja') from public.stop where operator_id = ${op} and gtfs_id = 'S1')::int as stop,
             (select count(*) from public.stop s, jsonb_object_keys(s.name) where s.operator_id = ${op} and s.gtfs_id = 'S1')::int as langs,
             (select char_length(platform_code) from public.stop where operator_id = ${op} and gtfs_id = 'S1')::int as pc,
             (select char_length(name->>'ja') from public.stop where operator_id = ${op} and gtfs_id = 'S2')::int as "atLimit",
             (select char_length(name->>'ja') from public.route where operator_id = ${op})::int as route,
             (select char_length(short_name) from public.route where operator_id = ${op})::int as short,
             (select char_length(headsign->>'ja') from public.trip where operator_id = ${op})::int as head,
             (select char_length(name) from public.trip_pattern where operator_id = ${op})::int as pattern,
             (select char_length(name) from public.service_calendar where operator_id = ${op})::int as cal`;
    assert.deepEqual({ ...r }, { op: 500, stop: 500, langs: 10, pc: 50, atLimit: 500, route: 500, short: 100, head: 500, pattern: 200, cal: 200 });
  });
});
