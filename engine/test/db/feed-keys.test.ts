/**
 * Feed keys in the live snapshot (server#171), against the local Supabase
 * database (`npx supabase start` and `npx supabase db reset` first). The area
 * files are built by the gtfs service now (server#173, gtfs/test).
 *
 * An imported operator in Hyogo and an office operator, each with routes
 * that have GTFS ids. Removes what it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });

const id = (n: string): string => `e0950000-0000-4000-8000-${n.padStart(12, '0')}`;
const OP = id('1');
const OFFICE = id('2');
const SOURCE = id('3');

async function cleanup(): Promise<void> {
  await sql`delete from public.gtfs_source where id = ${SOURCE}`;
  await sql`delete from public.operator where id in (${OP}, ${OFFICE})`;
  await sql`delete from public.operator_slug_history where slug like 'e095-%'`;
}

async function newVersion(uid: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`update public.gtfs_source_version set status = 'superseded' where source_id = ${SOURCE} and status = 'active'`;
    await tx`insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256, applied_at, starts_on, ends_on, last_updated_at)
             values (${SOURCE}, ${uid}, 'current', 'active', ${uid}, ${'a'.repeat(64)}, now(), '2026-10-01', '2027-03-31', '2026-10-04T09:00:00+09:00')`;
  });
}

async function seed(): Promise<void> {
  await sql`insert into public.operator (id, slug, name, default_visibility, source) values
              (${OP}, 'e095-import', ${sql.json({ ja: '神河町', en: 'Kamikawa' })}, 'public', 'import'),
              (${OFFICE}, 'e095-office', ${sql.json({ ja: 'ホテル' })}, 'public', 'office')`;
  for (const op of [OP, OFFICE]) {
    const k = op === OP ? '1' : '2';
    await sql`insert into public.route (id, operator_id, gtfs_id, name, short_name, color, text_color, route_type, visibility, active) values
                (${id(`${k}101`)}, ${op}, 'R1', ${sql.json({ ja: '本線', en: 'Main', ko: '본선' })}, '1', 'e60012', 'ffffff', 3, null, true),
                (${id(`${k}102`)}, ${op}, 'R2', ${sql.json({ ja: '招待' })}, null, null, null, 3, 'invited_eta', true),
                (${id(`${k}103`)}, ${op}, 'R3', ${sql.json({ ja: '休止' })}, null, null, null, 3, null, false)`;
    await sql`insert into public.stop (id, operator_id, gtfs_id, name, location, platform_code) values
                (${id(`${k}201`)}, ${op}, 'S1', ${sql.json({ ja: '役場前', 'ja-Hrkt': 'やくばまえ', en: 'Town Office' })}, 'SRID=4326;POINT(134.7500001 35.0600001)', '2'),
                (${id(`${k}202`)}, ${op}, 'S2', ${sql.json({ ja: '駅' })}, 'SRID=4326;POINT(134.76 35.07)', null),
                (${id(`${k}203`)}, ${op}, 'S3', ${sql.json({ ja: '学校' })}, 'SRID=4326;POINT(134.77 35.08)', null)`;
    await sql`insert into public.service_calendar (id, operator_id, gtfs_id, name, weekdays, start_date, end_date, skip_national_holidays)
              values (${id(`${k}501`)}, ${op}, 'weekday', 'weekday', 31, '2026-10-01', '2027-03-31', false)`;
    await sql`insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type)
              values (${op}, ${id(`${k}501`)}, '2026-12-29', '2027-01-03', 'removed')`;
    for (const [route, p, stops] of [['101', '301', ['201', '202']], ['102', '302', ['203', '202']], ['103', '303', ['203', '201']]] as const) {
      await sql`insert into public.trip_pattern (id, operator_id, route_id, name, direction)
                values (${id(`${k}${p}`)}, ${op}, ${id(`${k}${route}`)}, 'p', ${p === '301' ? 1 : null})`;
      await sql`insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
                  (${op}, ${id(`${k}${p}`)}, 1, ${id(`${k}${stops[0]}`)}, 0, 0),
                  (${op}, ${id(`${k}${p}`)}, 2, ${id(`${k}${stops[1]}`)}, 420, 450)`;
      await sql`insert into public.trip (id, operator_id, gtfs_id, pattern_id, service_calendar_id, start_time, headsign)
                values (${id(`${k}8${p}`)}, ${op}, ${`T${p}`}, ${id(`${k}${p}`)}, ${id(`${k}501`)}, 88200, ${sql.json({ ja: '駅', en: 'Station' })})`;
    }
  }
  await sql`insert into public.gtfs_source (id, organization_id, feed_id, operator_id, status, pref_id, organization_name, licence_id, realtime)
            values (${SOURCE}, 'e095-town', 'bus', ${OP}, 'ok', 28, '神河町', 'CC BY 2.1 JP', ${sql.json({ vehicle_position_url: 'https://example.jp/vp' })})`;
  await newVersion('v1');
}

describe('feed keys in the live snapshot (server#171)', () => {
  before(async () => {
    await cleanup();
    await seed();
  });

  after(async () => {
    await cleanup();
    await store.close();
    await sql.end();
  });

  it('a feed key set later is in the live snapshot, with the routes\' refs', async () => {
    const before = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    assert.equal(before.operators.find((o) => o.id === OP)?.feedKey, undefined, 'no key yet');
    const loads = store.liveImports.stats.operatorLoads;
    await sql`update public.gtfs_source set feed_key = '7000020284467-e095-bus' where id = ${SOURCE}`;
    const snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    assert.equal(store.liveImports.stats.operatorLoads, loads + 1, 'the key is in the version token');
    assert.equal(snap.operators.find((o) => o.id === OP)?.feedKey, '7000020284467-e095-bus');
    assert.equal(snap.routes.find((r) => r.id === id('1101'))?.ref, '7000020284467-e095-bus:R1');
    // Imported stops are looked up in the timetable file, refs and all (server#173, test/unit/live-imported.test.ts).
    assert.ok(!snap.stops.some((x) => x.id === id('1201')));
    assert.equal(snap.operators.find((o) => o.id === OFFICE)?.feedKey, undefined, 'office operators have none');
    assert.equal(snap.routes.find((r) => r.id === id('2101'))?.ref, undefined, 'nor their routes, even with a GTFS id');
  });
});
