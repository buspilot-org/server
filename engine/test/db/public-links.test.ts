/**
 * Stable public links against the local database (migration
 * 20261209100000_public_links): the live snapshot carries the slug history,
 * readable links (20270309100000_readable_links) and printed sheets, short codes (20261210100000_public_codes) are created
 * and kept through renames, and scan counts add up per sheet and day.
 *
 * Needs `supabase start` (or DATABASE_URL). Creates its own operator with
 * IDs e6500000-… and deletes it afterwards.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import { Directory } from '../../src/live/directory.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });

const OP = 'e6500000-0000-4000-8000-000000000001';
const ROUTE = 'e6510000-0000-4000-8000-000000000001';
const STOP = 'e6520000-0000-4000-8000-000000000001';
const PATTERN = 'e6530000-0000-4000-8000-000000000001';

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = ${OP}`;
  await sql`delete from public.readable_link_name where name like 'e65-%'`;
}

describe('public links in the database', () => {
  before(async () => {
    await cleanup();
    await sql`insert into public.operator (id, slug, name, default_visibility) values (${OP}, 'e65-hotel', ${sql.json({ en: 'E65 Hotel' })}, 'invited_eta')`;
    await sql`insert into public.route (id, operator_id, name, visibility) values (${ROUTE}, ${OP}, ${sql.json({ ja: '空港線', en: 'Airport Line' })}, 'public')`;
    await sql`insert into public.stop (id, operator_id, name, location) values (${STOP}, ${OP}, ${sql.json({ ja: 'ホテル前' })}, 'SRID=4326;POINT(135.2 34.7)')`;
    await sql`insert into public.trip_pattern (id, operator_id, route_id, name) values (${PATTERN}, ${OP}, ${ROUTE}, 'p')`;
    await sql`insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
              values (${OP}, ${PATTERN}, 1, ${STOP}, 0, 0)`;
  });

  after(async () => {
    await cleanup();
    await store.close();
    await sql.end();
  });

  it('generates slugs; readable links (server#71) work by current and earlier name and slug, only while on', async () => {
    const [r] = await sql<{ slug: string }[]>`select slug from public.route where id = ${ROUTE}`;
    const [s] = await sql<{ slug: string }[]>`select slug from public.stop where id = ${STOP}`;
    assert.equal(r?.slug, 'airport-line');
    assert.equal(s?.slug, 'stop-e65200');
    await sql`update public.stop set slug = 'hotel-entrance' where id = ${STOP}`;
    const load = async (): Promise<Directory> => new Directory(await store.loadLiveSnapshot(['schedule', 'access', 'trips', 'follows']) as LiveSnapshot);
    assert.equal((await load()).readableOperator('e65-hotel'), undefined, 'off: the internal slug is no name');

    await sql`insert into public.readable_link_name (name, operator_id, state) values
      ('e65-first', ${OP}, 'approved'), ('e65-now', ${OP}, 'approved'), ('e65-waits', ${OP}, 'waiting'), ('e65-taken-back', ${OP}, 'refused')`;
    await sql`insert into public.readable_link (operator_id, enabled, name) values (${OP}, true, 'e65-now')`;
    const on = await load();
    assert.equal(on.readableOperator('e65-now')?.id, OP);
    assert.equal(on.readableOperator('e65-first')?.id, OP, 'an earlier name');
    assert.equal(on.readableOperator('e65-waits'), undefined);
    assert.equal(on.readableOperator('e65-taken-back'), undefined);
    const [code] = await sql<{ code: string }[]>`select code from public.public_code where stop_id = ${STOP} and revoked_at is null`;
    for (const slug of ['hotel-entrance', 'stop-e65200']) assert.deepEqual(on.byReadable('stop', OP, slug), { id: STOP, code: code?.code });
    assert.equal(on.byReadable('route', OP, 'airport-line')?.id, ROUTE);
    assert.equal(on.byReadable('route', OP, 'hotel-entrance'), undefined);

    await sql`update public.readable_link set enabled = false where operator_id = ${OP}`;
    assert.equal((await load()).readableOperator('e65-now'), undefined, 'switched off');
  });

  it('gives the public route and its stop short codes, kept through renames, loaded into the live directory', async () => {
    const codes = await sql<{ kind: string; code: string; target: string }[]>`
      select kind, code, coalesce(route_id, stop_id)::text as target from public.public_code where operator_id = ${OP} order by kind`;
    assert.deepEqual(codes.map((c) => [c.kind, c.target]), [['route', ROUTE], ['stop', STOP]]);
    for (const c of codes) assert.match(c.code, /^[0-9a-hjkmnp-tv-z]{7}$/);
    await sql`update public.route set name = ${sql.json({ en: 'Kansai Airport Line' })}, slug = 'kix-line' where id = ${ROUTE}`;
    const snap = await store.loadLiveSnapshot(['schedule', 'access', 'trips', 'follows']) as LiveSnapshot;
    const dir = new Directory(snap);
    const routeCode = codes.find((c) => c.kind === 'route')?.code ?? '';
    const stopCode = codes.find((c) => c.kind === 'stop')?.code ?? '';
    assert.equal(dir.byCode('route', routeCode)?.id, ROUTE, 'the code survives the rename');
    assert.equal(dir.byCode('stop', stopCode)?.id, STOP);
    assert.equal(dir.byCode('stop', routeCode), undefined, 'a route code is not a stop code');
    const [resolved] = await sql<{ kind: string; id: string }[]>`select kind, id::text from public.resolve_public_code(${routeCode})`;
    assert.deepEqual({ ...resolved }, { kind: 'route', id: ROUTE });
  });

  it('adds scan counts per sheet and day; deleted sheets are skipped', async () => {
    const [sheet] = await sql<{ id: string }[]>`insert into public.print_sheet (operator_id, route_id, label) values (${OP}, ${ROUTE}, 'lobby') returning id`;
    assert.ok(sheet);
    const snap = await store.loadLiveSnapshot(['schedule']);
    assert.ok(snap.printSheets?.some((p) => p.id === sheet.id && p.operatorId === OP));
    const [withCode] = await sql<{ code: string }[]>`select code from public.print_sheet where id = ${sheet.id}`;
    assert.ok(snap.publicCodes?.some((c) => c.code === withCode?.code && c.targetId === ROUTE && !c.revoked), 'the sheet carries its route\'s code');
    await store.addSheetScans([{ sheetId: sheet.id, day: '2026-12-09', scans: 3 }, { sheetId: 'deleted001', day: '2026-12-09', scans: 9 }]);
    await store.addSheetScans([{ sheetId: sheet.id, day: '2026-12-09', scans: 2 }, { sheetId: sheet.id, day: '2026-12-10', scans: 1 }]);
    const rows = await sql<{ day: string; scans: number }[]>`
      select day::text as day, scans from public.print_sheet_scan where sheet_id = ${sheet.id} order by day`;
    assert.deepEqual(rows.map((r) => ({ ...r })), [{ day: '2026-12-09', scans: 5 }, { day: '2026-12-10', scans: 1 }]);
  });
});
