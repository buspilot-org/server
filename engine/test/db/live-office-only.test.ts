/**
 * The engine reads only Office operators from Postgres: imported ones come
 * from the timetable file (server#173; test/unit/live-imported.test.ts).
 * Against the local Supabase database (`npx supabase start` and
 * `npx supabase db reset` first).
 *
 * One imported operator (with a gtfs_source and an active version) and one
 * office operator, each with a route, two stops, a shape, a pattern and a
 * trip. Removes what it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });
const NOW = new Date();

const id = (prefix: string, n: string): string => `${prefix}-0000-4000-8000-${n.padStart(12, '0')}`;
const IMP = 'e1040000';
const OFF = 'e1041000';
const OP_IMPORT = id(IMP, '1');
const OP_OFFICE = id(OFF, '1');
const SOURCE = id(IMP, '2');
const pattern = (prefix: string): string => id(prefix, '301');

async function cleanup(): Promise<void> {
  await sql`delete from public.gtfs_source where id = ${SOURCE}`;
  await sql`delete from public.operator where id in (${OP_IMPORT}, ${OP_OFFICE})`;
  // A deleted operator's slug stays reserved; free ours so the test can run again.
  await sql`delete from public.operator_slug_history where slug like 'e104-%'`;
}

/** A route, two stops, a shape, a pattern with both stops and one trip. */
async function timetable(op: string, prefix: string, source: 'import' | 'office'): Promise<void> {
  await sql`insert into public.operator (id, slug, name, default_visibility, source)
            values (${op}, ${`e104-${source}`}, ${sql.json({ ja: source })}, 'public', ${source})`;
  await sql`insert into public.route (id, operator_id, name, short_name) values (${id(prefix, '101')}, ${op}, ${sql.json({ ja: '線' })}, '300')`;
  await sql`insert into public.stop (id, operator_id, name, location) values
              (${id(prefix, '201')}, ${op}, ${sql.json({ ja: 'A' })}, 'SRID=4326;POINT(135.20 34.70)'),
              (${id(prefix, '202')}, ${op}, ${sql.json({ ja: 'B' })}, 'SRID=4326;POINT(135.21 34.70)')`;
  await sql`insert into public.shape (id, operator_id, geom, source)
            values (${id(prefix, '401')}, ${op}, 'SRID=4326;LINESTRING(135.20 34.70, 135.21 34.70)', ${source === 'import' ? 'import' : 'drawn'})`;
  await sql`insert into public.trip_pattern (id, operator_id, route_id, name, shape_id)
            values (${pattern(prefix)}, ${op}, ${id(prefix, '101')}, 'p', ${id(prefix, '401')})`;
  await sql`insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
              (${op}, ${pattern(prefix)}, 1, ${id(prefix, '201')}, 0, 0),
              (${op}, ${pattern(prefix)}, 2, ${id(prefix, '202')}, 300, 300)`;
  await sql`insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date)
            values (${id(prefix, '501')}, ${op}, 'all', 127, '2026-01-01', '2027-12-31')`;
  await sql`insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time)
            values (${id(prefix, '801')}, ${op}, ${pattern(prefix)}, ${id(prefix, '501')}, 28800)`;
}

/** The gtfs service applying a new file: the old version superseded, a new one active. */
async function newVersion(uid: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`update public.gtfs_source_version set status = 'superseded' where source_id = ${SOURCE} and status = 'active'`;
    await tx`insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256, applied_at)
             values (${SOURCE}, ${uid}, 'current', 'active', ${uid}, ${'a'.repeat(64)}, now())`;
  });
}

const of = (snap: LiveSnapshot, op: string) => ({
  operators: snap.operators.filter((o) => o.id === op).length,
  routes: snap.routes.filter((r) => r.operatorId === op).length,
  stops: snap.stops.filter((s) => s.operatorId === op).length,
  patternStops: snap.patternStops.filter((s) => s.patternId === pattern(op === OP_IMPORT ? IMP : OFF)).length,
  codes: snap.publicCodes.filter((c) => c.operatorId === op).length,
});

describe('live snapshot: Office operators only (server#173)', () => {
  before(async () => {
    await cleanup();
    await timetable(OP_IMPORT, IMP, 'import');
    await timetable(OP_OFFICE, OFF, 'office');
    await sql`insert into public.gtfs_source (id, organization_id, feed_id, operator_id, status, feed_key)
              values (${SOURCE}, 'e104-town', 'loop', ${OP_IMPORT}, 'ok', '7000020284467-e104-loop')`;
    await newVersion('v1');
    // Both have public routes, so both get short codes.
    assert.ok((await sql`select 1 from public.public_code where operator_id = ${OP_IMPORT}`).length > 0);
  });

  after(async () => {
    await cleanup();
    await store.close();
    await sql.end();
  });

  it('has the office operator\'s rows and none of the imported one\'s', async () => {
    const snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    assert.deepEqual(of(snap, OP_OFFICE), { operators: 1, routes: 1, stops: 2, patternStops: 2, codes: 3 });
    assert.deepEqual(of(snap, OP_IMPORT), { operators: 0, routes: 0, stops: 0, patternStops: 0, codes: 0 });
    assert.ok(snap.importedOperatorIds.includes(OP_IMPORT), 'only its id: the rows come from the timetable file');
    assert.ok(!snap.importedOperatorIds.includes(OP_OFFICE));
    const rows = await store.loadSnapshot(NOW);
    assert.ok(!rows.operators.some((o) => o.id === OP_IMPORT));
    assert.ok(rows.operators.some((o) => o.id === OP_OFFICE));
  });

  it('loads an operator once it is claimed (an Office operator now), and not before', async () => {
    await sql`update public.operator set source = 'office' where id = ${OP_IMPORT}`;
    try {
      const snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
      assert.deepEqual(of(snap, OP_IMPORT), { operators: 1, routes: 1, stops: 2, patternStops: 2, codes: 3 });
      assert.equal(snap.operators.find((o) => o.id === OP_IMPORT)?.imported, undefined);
      assert.equal(snap.operators.find((o) => o.id === OP_IMPORT)?.feedKey, undefined);
      assert.ok(!snap.importedOperatorIds.includes(OP_IMPORT));
    } finally {
      await sql`update public.operator set source = 'import' where id = ${OP_IMPORT}`;
    }
  });

  it('keeps the short codes of a deleted operator as tombstones', async () => {
    const codes = (await sql<{ code: string }[]>`select code from public.public_code where operator_id = ${OP_IMPORT}`).map((c) => c.code);
    await sql`delete from public.gtfs_source where id = ${SOURCE}`;
    await sql`delete from public.operator where id = ${OP_IMPORT}`;
    const snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    for (const code of codes) assert.equal(snap.publicCodes.find((c) => c.code === code)?.operatorId, null);
    assert.ok(!snap.importedOperatorIds.includes(OP_IMPORT), 'deleted: no longer imported');
  });
});
