/**
 * Attribution of imported timetables (server#46, view public.gtfs_attribution,
 * migration 20261216120000): the live snapshot carries it for an imported
 * operator, office operators have none, and riders can read the view but not
 * the tables behind it.
 *
 * Needs `supabase start` (or DATABASE_URL). Creates its own rows with IDs
 * e6600000-… and deletes them afterwards.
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
    await sql`insert into public.route (operator_id, gtfs_id, name) values (${OP}, 'R1', ${sql.json({ ja: '循環線' })})`;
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

  it('is in the live snapshot for the imported operator, from the active file', async () => {
    const snap = await store.loadLiveSnapshot(['schedule', 'access', 'trips', 'follows']) as LiveSnapshot;
    const dir = new Directory(snap);
    assert.deepEqual(dir.operators.get(OP)?.attribution, {
      publisherName: 'テスト町',
      publisherUrl: 'https://example.org/',
      feedName: '循環バス',
      feedPageUrl: 'https://gtfs-data.jp/search?target_feed=e66-town*loop',
      licenceId: 'CC BY 4.0',
      licenceUrl: 'https://creativecommons.org/licenses/by/4.0/deed.ja',
      asOf: '2026-10-04T06:16:46.000Z',
      timetableStartsOn: '2026-12-01',
      timetableEndsOn: '2027-03-31',
      provider: { name: { ja: 'GTFSデータリポジトリ', en: 'GTFS data repository' }, url: 'https://gtfs-data.jp/', licenceId: 'CC BY 4.0' },
    });
    const office = dir.operators.get(OFFICE);
    assert.ok(office);
    assert.equal(office.attribution, null, 'office operators have none');
  });

  it('is readable by riders, unlike the tables behind it', async () => {
    const rows = await sql.begin(async (tx) => {
      await tx`set local role anon`;
      return tx<{ publisher_name: string; publisher_has_realtime: boolean }[]>`
        select publisher_name, publisher_has_realtime from public.gtfs_attribution where operator_id = ${OP}`;
    });
    assert.deepEqual(rows.map((r) => ({ ...r })), [{ publisher_name: 'テスト町', publisher_has_realtime: true }]);
    await assert.rejects(sql.begin(async (tx) => {
      await tx`set local role anon`;
      await tx`select 1 from public.gtfs_source`;
    }), /permission denied/);
  });

  it('shows only these columns, from the active file only', async () => {
    const rows = await sql`select * from public.gtfs_attribution where operator_id = ${OP}`;
    assert.equal(rows.length, 1, 'the staged next file is not shown');
    assert.deepEqual(Object.keys(rows[0] ?? {}).sort(), [
      'as_of', 'feed_name', 'feed_page_url', 'licence_id', 'licence_url', 'operator_id', 'provider', 'provider_licence_id',
      'provider_name', 'provider_url', 'publisher_has_realtime', 'publisher_name', 'publisher_url', 'timetable_ends_on', 'timetable_starts_on',
    ]);
  });

  it('disappears when the feed is excluded or gone, or the operator no longer an import', async () => {
    const count = async () => (await sql<{ n: number }[]>`select count(*)::int as n from public.gtfs_attribution where operator_id = ${OP}`)[0]?.n;
    try {
      await sql`update public.gtfs_source set status = 'gone' where id = ${SOURCE}`;
      assert.equal(await count(), 0, 'gone');
      await sql`update public.gtfs_source set status = 'excluded', excluded_reason = 'test' where id = ${SOURCE}`;
      assert.equal(await count(), 0, 'excluded');
      await sql`update public.gtfs_source set status = 'ok', excluded_reason = null where id = ${SOURCE}`;
      await sql`update public.operator set source = 'office' where id = ${OP}`;
      assert.equal(await count(), 0, 'claimed');
    } finally {
      await sql`update public.gtfs_source set status = 'ok', excluded_reason = null where id = ${SOURCE}`;
      await sql`update public.operator set source = 'import' where id = ${OP}`;
    }
  });
});
