/**
 * Attribution of imported timetables (server#46): the engine takes an imported
 * operator's attribution from the timetable file (server#173,
 * test/unit/live-imported.test.ts), and the rider app from the area files.
 * Riders cannot read the tables behind them; the view public.gtfs_attribution
 * is gone (server#214).
 *
 * Needs `supabase start` (or DATABASE_URL). Creates its own rows with IDs
 * e6600000-… and deletes them afterwards.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });

const OP = 'e6600000-0000-4000-8000-000000000001';
const OFFICE = 'e6600000-0000-4000-8000-000000000002';
const SOURCE = 'e6610000-0000-4000-8000-000000000001';

async function cleanup(): Promise<void> {
  await sql`delete from public.gtfs_source where id = ${SOURCE}`;
  await sql`delete from public.operator where id in (${OP}, ${OFFICE})`;
}

describe('attribution of imported timetables', () => {
  before(async () => {
    await cleanup();
    await sql`insert into public.operator (id, slug, name, default_visibility, source)
              values (${OP}, 'gtfs-e66-town-loop', ${sql.json({ ja: 'テスト町' })}, 'public', 'import')`;
    await sql`insert into public.operator (id, slug, name, default_visibility) values (${OFFICE}, 'e66-school', ${sql.json({ ja: '学校' })}, 'public')`;
    await sql`insert into public.route (operator_id, name) values (${OFFICE}, ${sql.json({ ja: '朝便' })})`;
    await sql`insert into public.gtfs_source (id, organization_id, feed_id, pref_id, operator_id, organization_name, organization_url,
                feed_name, feed_page_url, licence_id, licence_url, realtime, status)
              values (${SOURCE}, 'e66-town', 'loop', 28, ${OP}, 'テスト町', 'https://example.org/',
                '循環バス', 'https://gtfs-data.jp/search?target_feed=e66-town*loop', 'CC BY 4.0',
                'https://creativecommons.org/licenses/by/4.0/deed.ja', ${sql.json({ vehicle_position_url: 'https://example.org/vp' })}, 'ok')`;
    await sql`insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256, starts_on, ends_on, last_updated_at, applied_at)
              values (${SOURCE}, 'old', 'current', 'superseded', 'k0', ${'b'.repeat(64)}, '2026-04-01', '2026-11-30', '2026-03-01T10:00:00+09:00', now()),
                     (${SOURCE}, 'uid', 'current', 'active', 'k', ${'a'.repeat(64)}, '2026-12-01', '2027-03-31', '2026-10-04T15:16:46+09:00', now())`;
    await sql`insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256, starts_on, ends_on)
              values (${SOURCE}, 'next', 'next', 'staged', 'k2', ${'c'.repeat(64)}, '2027-04-01', '2028-03-31')`;
  });

  after(async () => {
    await cleanup();
    await store.close();
    await sql.end();
  });

  it('is not in the live snapshot: the imported operator comes from the timetable file', async () => {
    const snap = await store.loadLiveSnapshot(['schedule']) as LiveSnapshot;
    assert.equal(snap.operators.find((o) => o.id === OP), undefined);
    const office = snap.operators.find((o) => o.id === OFFICE);
    assert.ok(office);
    assert.equal(office.attribution, undefined, 'office operators have none');
  });

  it('keeps the import tables closed to riders', async () => {
    for (const table of ['gtfs_source', 'gtfs_source_version', 'gtfs_provider']) {
      await assert.rejects(sql.begin(async (tx) => {
        await tx`set local role anon`;
        await tx`select 1 from ${tx('public.' + table)}`;
      }), /permission denied/, table);
    }
  });

  it('has no attribution view any more (server#214)', async () => {
    const [row] = await sql<{ name: string | null }[]>`select to_regclass('public.gtfs_attribution')::text as name`;
    assert.equal(row?.name, null);
  });
});
