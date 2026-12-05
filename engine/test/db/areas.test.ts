/**
 * Area files from the database (server#95), against the local Supabase
 * database (`npx supabase start` and `npx supabase db reset` first).
 *
 * An imported operator in Hyogo with a public route, an invite-only route
 * and a route of a gone feed's kind (inactive), and an office operator with
 * a public route (not in v1). Removes what it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import type { AreaFileBody } from '../../src/areas/build.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { buildAreas } from '../../src/areas/build.ts';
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

/** Our operator's part of the Hyogo file. */
async function hyogo(): Promise<AreaFileBody> {
  const { rows } = await store.loadAreaRows();
  const area = buildAreas(rows.values()).areas.find((a) => a.id === 'jp-28');
  assert.ok(area, 'a Hyogo area');
  const f = JSON.parse(area.json) as AreaFileBody;
  const op = f.operators.findIndex((o) => o.id === OP);
  assert.ok(op >= 0, 'our operator is in it');
  return {
    ...f,
    operators: [f.operators[op] as AreaFileBody['operators'][number]],
    routes: f.routes.filter((r) => r.op === op),
    stops: f.stops.filter((s) => s.op === op),
    calendars: f.calendars.filter((c) => c.op === op),
    trips: f.trips.filter((t) => t.id.startsWith('e0950000')),
  };
}

describe('area files from the database (server#95)', () => {
  before(async () => {
    await cleanup();
    await seed();
  });

  after(async () => {
    await cleanup();
    await store.close();
    await sql.end();
  });

  it('an imported operator with its public route only; no office operator', async () => {
    const f = await hyogo();
    const o = f.operators[0];
    assert.ok(o);
    assert.equal(o.slug, 'e095-import');
    assert.equal(o.publisherHasRealtime, true);
    assert.equal(o.realtime, false);
    assert.equal(o.attribution.publisherName, '神河町');
    assert.equal(o.attribution.licenceId, 'CC BY 2.1 JP');
    assert.equal(o.attribution.asOf, '2026-10-04T00:00:00.000Z');
    assert.equal(o.attribution.timetableStartsOn, '2026-10-01');
    assert.deepEqual(f.routes.map((r) => ({ ...r, id: '' })), [{ id: '', op: f.routes[0]?.op ?? -1, gtfsId: 'R1', name: { ja: '本線', en: 'Main' }, shortName: '1', color: 'E60012', textColor: 'FFFFFF', type: 3 }]);
    assert.deepEqual(f.stops.map((s) => [s.gtfsId, s.name, s.lon, s.lat, s.platform]), [
      ['S1', { ja: '役場前', 'ja-Hrkt': 'やくばまえ', en: 'Town Office' }, 134.75, 35.06, '2'],
      ['S2', { ja: '駅' }, 134.76, 35.07, undefined],
    ]);
    assert.deepEqual(f.calendars.map((c) => ({ ...c, op: 0 })), [{ op: 0, weekdays: 31, start: '2026-10-01', end: '2027-03-31', removed: [['2026-12-29', '2027-01-03']] }]);
    assert.deepEqual(f.trips.map((t) => [t.id, t.gtfsId, t.start, t.headsign]), [[id('18301'), 'T301', 88200, { ja: '駅', en: 'Station' }]]);
    const { rows } = await store.loadAreaRows();
    assert.equal(rows.has(OFFICE), false, 'office operators are not loaded');
  });

  it('loads the operator again only when its version changes', async () => {
    await hyogo();
    const loads = store.areaImports.stats.operatorLoads;
    const generation = store.areaImports.generation;
    await sql`update public.trip set start_time = 30000 where id = ${id('18301')}`;
    assert.equal((await hyogo()).trips[0]?.start, 88200, 'cached until the version changes');
    assert.equal(store.areaImports.stats.operatorLoads, loads);
    assert.equal(store.areaImports.generation, generation);
    await newVersion('v2');
    assert.equal((await hyogo()).trips[0]?.start, 30000);
    assert.equal(store.areaImports.stats.operatorLoads, loads + 1);
    assert.deepEqual(store.areaImports.stats.lastLoaded, [OP]);
  });

  it('a feed key set later loads the operator again, with refs in the area file and the live directory (server#171)', async () => {
    assert.equal((await hyogo()).operators[0]?.feedKey, undefined, 'no key yet');
    const loads = store.areaImports.stats.operatorLoads;
    await sql`update public.gtfs_source set feed_key = '7000020284467-e095-bus' where id = ${SOURCE}`;
    const f = await hyogo();
    assert.equal(store.areaImports.stats.operatorLoads, loads + 1, 'the key is in the version token');
    assert.equal(f.operators[0]?.feedKey, '7000020284467-e095-bus');
    assert.deepEqual(f.routes.map((r) => r.ref), ['7000020284467-e095-bus:R1']);
    assert.deepEqual(f.stops.map((x) => x.ref), ['7000020284467-e095-bus:S1', '7000020284467-e095-bus:S2']);
    assert.deepEqual(f.trips.map((t) => t.ref), ['7000020284467-e095-bus:T301']);
    const snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    assert.equal(snap.operators.find((o) => o.id === OP)?.feedKey, '7000020284467-e095-bus');
    assert.equal(snap.routes.find((r) => r.id === id('1101'))?.ref, '7000020284467-e095-bus:R1');
    // Imported stops are looked up in the timetable file, refs and all (server#173, test/unit/live-imported.test.ts).
    assert.ok(!snap.stops.some((x) => x.id === id('1201')));
    assert.equal(snap.operators.find((o) => o.id === OFFICE)?.feedKey, undefined, 'office operators have none');
    assert.equal(snap.routes.find((r) => r.id === id('2101'))?.ref, undefined, 'nor their routes, even with a GTFS id');
  });

  it('leaves out a feed that is gone', async () => {
    await sql`update public.gtfs_source set status = 'gone' where id = ${SOURCE}`;
    const { rows } = await store.loadAreaRows();
    const built = buildAreas(rows.values());
    assert.ok(!built.areas.some((a) => a.json.includes(OP)));
    assert.ok(built.skipped.some((s) => s.operatorId === OP && s.reason === 'no attribution'));
    await sql`update public.gtfs_source set status = 'ok' where id = ${SOURCE}`;
  });
});
