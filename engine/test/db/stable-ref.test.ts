/**
 * Refs made in Postgres (private.stable_ref, server#174) equal the engine's
 * (stableRef, src/ref.ts) and the area files', and decode back
 * (private.ref_gtfs_id). Rider data written by the database and refs from
 * the timetable file must name the same rows.
 *
 * Needs `supabase start` (or DATABASE_URL). Writes nothing.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import postgres from 'postgres';
import { stableRef } from '../../src/ref.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });

const IDS = [
  'A_1',
  '1001_01',
  '路線 1',
  'x/y?z=1&a#b',
  "it's (ok)!~*.-",
  '%41',
  '😀バス',
  'a:b:c',
  '+ ;,@$=',
  'tab\there',
  'ｶﾀｶﾅ・全角　空白',
];
const KEY = '1234567890123-test';

describe('stable refs in Postgres', () => {
  after(async () => {
    await sql.end();
  });

  it('are the engine’s refs and decode to the GTFS id', async () => {
    const rows = await sql<{ id: string; ref: string; back: string | null }[]>`
      select x as id, private.stable_ref(${KEY}, x) as ref, private.ref_gtfs_id(private.stable_ref(${KEY}, x)) as back
        from unnest(${IDS}::text[]) as x`;
    assert.equal(rows.length, IDS.length);
    for (const r of rows) {
      assert.equal(r.ref, stableRef(KEY, r.id), r.id);
      assert.equal(r.back, r.id, r.id);
    }
  });

  it('give no ref without a key or an id, as the engine', async () => {
    const [r] = await sql<{ a: string | null; b: string | null }[]>`
      select private.stable_ref(null, 'x') as a, private.stable_ref(${KEY}, '') as b`;
    assert.ok(r);
    assert.equal(r.a, null);
    assert.equal(r.b, null);
    assert.equal(stableRef(null, 'x'), undefined);
    assert.equal(stableRef(KEY, ''), undefined);
  });
});
