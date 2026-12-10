/**
 * Catalog versions (server#253, migration
 * 20270121100000_catalog_versions.sql) against the local Supabase database:
 * a committed change raises the operator's counter and notifies
 * `catalog_version` on buspilot_live; the live API's `versions` part reads
 * the counters. The triggers themselves are tested in pgTAP
 * (supabase/tests/56_catalog_versions_test.sql).
 *
 * Creates its own Office and imported operators (ids c253…) and removes them.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { Directory } from '../../src/live/directory.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OFFICE = 'c2530000-0000-4000-8000-000000000001';
const IMPORTED = 'c2530000-0000-4000-8000-000000000002';
const SLUGS = ['catalog-versions-office', 'catalog-versions-imported'];

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;
const payloads: string[] = [];
let unlisten: (() => Promise<void>) | null = null;

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id in (${OFFICE}, ${IMPORTED})`;
  await sql`delete from public.operator_slug_history where slug = any(${SLUGS})`;
}

/** Payloads received since the last call, after the notifications of the last commit arrived. */
async function received(): Promise<string[]> {
  await new Promise((r) => setTimeout(r, 300));
  return payloads.splice(0);
}

async function versions(): Promise<LiveSnapshot['catalogVersions']> {
  const part = await store.loadLiveSnapshot(['versions']);
  return (part.catalogVersions ?? []).filter((v) => v.operatorId === OFFICE || v.operatorId === IMPORTED);
}

describe('catalog versions against the local database', () => {
  before(async () => {
    await cleanup();
    unlisten = await store.listenLiveChanges((p) => { payloads.push(p); }, () => undefined);
    await received();
  });

  after(async () => {
    await unlisten?.();
    await cleanup();
    await store.close();
  });

  it('raises the counter of the part that changed and notifies catalog_version', async () => {
    await sql`insert into public.operator (id, slug, name) values (${OFFICE}, ${SLUGS[0] ?? ''}, ${sql.json({ en: 'Office' })})`;
    assert.ok((await received()).includes('catalog_version'), 'a new operator: places');
    assert.deepEqual(await versions(), [{ operatorId: OFFICE, timetable: 0, places: 1, posts: 0 }]);

    await sql.begin(async (tx) => {
      await tx`insert into public.route (operator_id, name, slug) values (${OFFICE}, ${sql.json({ en: 'A' })}, 'a'), (${OFFICE}, ${sql.json({ en: 'B' })}, 'b')`;
      await tx`insert into public.service_calendar (operator_id, name, weekdays, start_date, end_date)
               values (${OFFICE}, 'all', 127, '2026-01-01', '2027-12-31')`;
    });
    const got = await received();
    assert.ok(got.includes('route') && got.includes('catalog_version'), 'the table and the counters');
    assert.equal(got.filter((p) => p === 'catalog_version').length, 1, 'once per transaction');
    assert.deepEqual(await versions(), [{ operatorId: OFFICE, timetable: 1, places: 2, posts: 0 }], 'two routes in one statement: +1');
  });

  it('notifies nothing for statements without rows, updated_at touches and imported operators', async () => {
    await sql`update public.route set name = name where false`;
    await sql`update public.route set updated_at = now() where operator_id = ${OFFICE}`;
    assert.ok(!(await received()).includes('catalog_version'), 'no counter changed');

    await sql`insert into public.operator (id, slug, name, source) values (${IMPORTED}, ${SLUGS[1] ?? ''}, ${sql.json({ en: 'Imported' })}, 'import')`;
    await sql`insert into public.route (operator_id, name, slug) values (${IMPORTED}, ${sql.json({ en: 'I' })}, 'i')`;
    assert.ok(!(await received()).includes('catalog_version'), 'imported: no counters');
    assert.deepEqual(await versions(), [{ operatorId: OFFICE, timetable: 1, places: 2, posts: 0 }]);
  });

  it('the live directory has the counters of Office operators only, 0 without a row', async () => {
    const snapshot = (await store.loadLiveSnapshot()) as LiveSnapshot;
    const dir = new Directory(snapshot);
    assert.deepEqual(dir.catalogVersions(OFFICE), { timetable: 1, places: 2, posts: 0 });
    assert.equal(dir.catalogVersions(IMPORTED), undefined, 'imported (not in the Office snapshot)');
    assert.equal(dir.catalogVersions('c2530000-0000-4000-8000-0000000000ff'), undefined, 'unknown');
    const seed = snapshot.operators.find((o) => !snapshot.catalogVersions.some((v) => v.operatorId === o.id));
    if (seed) assert.deepEqual(dir.catalogVersions(seed.id), { timetable: 0, places: 0, posts: 0 }, 'no row yet');
  });
});
