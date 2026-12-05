/**
 * Imported timetables are loaded only when their version changes
 * (server#104), against the local Supabase database (`npx supabase start`
 * and `npx supabase db reset` first).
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
  await sql`insert into public.route (id, operator_id, name) values (${id(prefix, '101')}, ${op}, ${sql.json({ ja: '線' })})`;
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

/**
 * The last stop's arrival offset as the core snapshot (office operators) or
 * the alert timetable (imported ones, server#167) and the live directory
 * have it (undefined: not loaded).
 */
async function lastOffsets(prefix: string): Promise<{ core: number | undefined; live: number | undefined }> {
  const rows = await store.loadSnapshot(NOW);
  const snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
  const p = pattern(prefix);
  const coreStops = [...rows.patternStops, ...[...(rows.importedTimetables?.values() ?? [])].flatMap((t) => t.patternStops)];
  return {
    core: coreStops.find((s) => s.patternId === p && s.sequence === 2)?.arrivalOffsetS,
    live: snap.patternStops.find((s) => s.patternId === p && s.sequence === 2)?.arrivalOffsetS,
  };
}

const loads = (): { core: number; live: number } => ({ core: store.coreImports.stats.operatorLoads, live: store.liveImports.stats.operatorLoads });

async function setOffset(prefix: string, seconds: number): Promise<void> {
  await sql`update public.pattern_stop set arrival_offset = ${seconds}, departure_offset = ${seconds}
             where pattern_id = ${pattern(prefix)} and stop_sequence = 2`;
}

/** The gtfs service applying a new file: the old version superseded, a new one active. */
async function newVersion(uid: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`update public.gtfs_source_version set status = 'superseded' where source_id = ${SOURCE} and status = 'active'`;
    await tx`insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256, applied_at)
             values (${SOURCE}, ${uid}, 'current', 'active', ${uid}, ${'a'.repeat(64)}, now())`;
  });
}

describe('imported timetables load only when their version changes (server#104)', () => {
  before(async () => {
    await cleanup();
    await timetable(OP_IMPORT, IMP, 'import');
    await timetable(OP_OFFICE, OFF, 'office');
    await sql`insert into public.gtfs_source (id, organization_id, feed_id, operator_id, status)
              values (${SOURCE}, 'e104-town', 'loop', ${OP_IMPORT}, 'ok')`;
    await newVersion('v1');
  });

  after(async () => {
    await cleanup();
    await store.close();
    await sql.end();
  });

  it('loads an imported operator once on start, not again on later reloads', async () => {
    assert.deepEqual(await lastOffsets(IMP), { core: 300, live: 300 });
    assert.ok(store.coreImports.stats.lastLoaded.includes(OP_IMPORT));
    assert.ok(store.liveImports.stats.lastLoaded.includes(OP_IMPORT));
    const before = loads();
    assert.deepEqual(await lastOffsets(IMP), { core: 300, live: 300 });
    assert.deepEqual(await lastOffsets(IMP), { core: 300, live: 300 });
    assert.deepEqual(loads(), before, 'no imported operator loaded again');
    const snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    assert.ok(snap.operators.some((o) => o.id === OP_IMPORT), 'the imported operator stays in the snapshot');
    assert.ok(snap.trips.some((t) => t.id === id(IMP, '801')));
    assert.ok(snap.stops.some((s) => s.id === id(IMP, '201')));
    assert.ok(snap.publicCodes.some((c) => c.operatorId === OP_IMPORT), 'its short codes too');
    const rows = await store.loadSnapshot(NOW);
    assert.ok(rows.operators.some((o) => o.id === OP_IMPORT));
    // Only the alert timetable: nothing for the vehicle-tracking cache (server#167).
    assert.ok(!rows.shapes.some((s) => s.id === id(IMP, '401')), 'no imported shapes');
    assert.ok(!rows.patterns.some((x) => x.id === pattern(IMP)), 'no imported patterns');
    assert.ok(!rows.patternStops.some((x) => x.patternId === pattern(IMP)), 'no imported pattern stops');
    const t = rows.importedTimetables?.get(OP_IMPORT);
    assert.ok(t, 'the alert timetable');
    assert.deepEqual(t.patterns, [{ id: pattern(IMP), routeId: id(IMP, '101') }]);
    assert.deepEqual(t.trips.map((x) => x.id), [id(IMP, '801')]);
    // Exactly what alerts read: no coordinates or distances along shapes come back (server#167).
    assert.deepEqual(t.patternStops.map((x) => ({ ...x })).sort((a, b) => a.sequence - b.sequence), [
      { patternId: pattern(IMP), sequence: 1, stopId: id(IMP, '201'), arrivalOffsetS: 0, departureOffsetS: 0 },
      { patternId: pattern(IMP), sequence: 2, stopId: id(IMP, '202'), arrivalOffsetS: 300, departureOffsetS: 300 },
    ]);
  });

  it('ignores writes to an imported operator until its version changes, then loads it again', async () => {
    await setOffset(IMP, 360);
    const before = loads();
    assert.deepEqual(await lastOffsets(IMP), { core: 300, live: 300 }, 'the cached rows stay until the version changes');
    assert.deepEqual(loads(), before);
    await newVersion('v2');
    assert.deepEqual(await lastOffsets(IMP), { core: 360, live: 360 });
    assert.deepEqual(loads(), { core: before.core + 1, live: before.live + 1 }, 'one load of that operator');
    assert.deepEqual(store.coreImports.stats.lastLoaded, [OP_IMPORT]);
    assert.deepEqual(store.liveImports.stats.lastLoaded, [OP_IMPORT]);
  });

  it('loads it again when its routes are hidden or shown (feed gone from the list and back)', async () => {
    const before = loads();
    await sql`update public.route set active = false where operator_id = ${OP_IMPORT}`;
    let snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    assert.equal(snap.routes.find((r) => r.id === id(IMP, '101'))?.active, false);
    await sql`update public.route set active = true where operator_id = ${OP_IMPORT}`;
    snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    assert.equal(snap.routes.find((r) => r.id === id(IMP, '101'))?.active, true);
    assert.equal(loads().live, before.live + 2);
  });

  it('reloads office operators on every reload, as before', async () => {
    assert.deepEqual(await lastOffsets(OFF), { core: 300, live: 300 });
    const before = loads();
    await setOffset(OFF, 420);
    assert.deepEqual(await lastOffsets(OFF), { core: 420, live: 420 });
    assert.deepEqual(loads(), before, 'an office edit loads no imported operator');
  });

  it('moves an operator that becomes an office operator to the office reloads, without duplicates', async () => {
    await sql`update public.operator set source = 'office' where id = ${OP_IMPORT}`;
    await setOffset(IMP, 480);
    assert.deepEqual(await lastOffsets(IMP), { core: 480, live: 480 });
    const rows = await store.loadSnapshot(NOW);
    assert.equal(rows.patternStops.filter((s) => s.patternId === pattern(IMP)).length, 2);
    assert.equal(rows.operators.filter((o) => o.id === OP_IMPORT).length, 1);
    const snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    assert.equal(snap.patternStops.filter((s) => s.patternId === pattern(IMP)).length, 2);
    assert.equal(snap.operators.filter((o) => o.id === OP_IMPORT).length, 1);
    await sql`update public.operator set source = 'import' where id = ${OP_IMPORT}`;
    const before = loads();
    assert.deepEqual(await lastOffsets(IMP), { core: 480, live: 480 });
    assert.deepEqual(loads(), { core: before.core + 1, live: before.live + 1 }, 'imported again: loaded again');
  });

  it('drops the rows of an imported operator that is gone', async () => {
    const codes = (await store.loadLiveSnapshot(['schedule']) as LiveSnapshot).publicCodes
      .filter((c) => c.operatorId === OP_IMPORT).map((c) => c.code);
    assert.ok(codes.length > 0);
    await sql`delete from public.gtfs_source where id = ${SOURCE}`;
    await sql`delete from public.operator where id = ${OP_IMPORT}`;
    assert.deepEqual(await lastOffsets(IMP), { core: undefined, live: undefined });
    const snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    assert.ok(!snap.operators.some((o) => o.id === OP_IMPORT));
    assert.ok(!snap.stops.some((s) => s.operatorId === OP_IMPORT));
    // Its short codes stay as tombstones of a deleted operator (loaded with every reload, for the 404 page).
    for (const code of codes) assert.equal(snap.publicCodes.find((c) => c.code === code)?.operatorId, null);
    assert.ok(!snap.publicCodes.some((c) => c.operatorId === OP_IMPORT));
    const rows = await store.loadSnapshot(NOW);
    assert.ok(!rows.shapes.some((s) => s.operatorId === OP_IMPORT));
    assert.ok(!rows.operators.some((o) => o.id === OP_IMPORT));
  });
});
