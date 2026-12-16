/**
 * Blank stop events (upcoming, no ETA, no times: the stops of planned trips)
 * are not loaded; the readers treat a missing row exactly like a blank one
 * (live/views.ts visitsOf, core/cache.ts progressFromRow). Every other row is
 * loaded. Saves most of the stop rows the engine reads (server#239).
 *
 * Compares the loads with the database as it is (seed and any local demo
 * data); skips if it holds no blank row in the trip window. Needs the local
 * Supabase database (`npx supabase start`). Writes nothing.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const store = new PgStore(DATABASE_URL, { max: 2 });
const sql = store.sql;

const BLANK = `state = 'upcoming' and eta is null and arrived_at is null and departed_at is null and passed_at is null`;

/** `instance:sequence` keys of the database's stop events of these instances, blank or not. */
async function dbEvents(ids: readonly string[], blank: boolean): Promise<Set<string>> {
  const rows = await sql<{ k: string }[]>`
    select trip_instance_id || ':' || stop_sequence as k
      from public.stop_event
     where trip_instance_id = any(${ids}::uuid[])
       and (${sql.unsafe(BLANK)}) = ${blank}`;
  return new Set(rows.map((r) => r.k));
}

describe('blank stop events are not loaded (server#239)', () => {
  after(async () => { await store.close(); });

  it('live API snapshot: every non-blank row, no blank one', async (t) => {
    const snap = await store.loadLiveSnapshot(['trips']);
    const instances = snap.instances ?? [];
    const ids = instances.map((i) => i.id);
    const blank = await dbEvents(ids, true);
    if (blank.size === 0) { t.skip('no blank stop event in the trip window'); return; }
    const loaded = new Set(instances.flatMap((i) => i.stopEvents.map((e) => `${i.id}:${e.sequence}`)));
    assert.deepEqual(loaded, await dbEvents(ids, false));
    for (const k of blank) assert.equal(loaded.has(k), false, k);
  });

  it('engine cache snapshot: every non-blank row, no blank one', async (t) => {
    const snap = await store.loadSnapshot(new Date());
    const ids = snap.instances.map((i) => i.id);
    const blank = await dbEvents(ids, true);
    if (blank.size === 0) { t.skip('no blank stop event in the trip window'); return; }
    const loaded = new Set(snap.instances.flatMap((i) => i.stopEvents.map((e) => `${i.id}:${e.sequence}`)));
    assert.deepEqual(loaded, await dbEvents(ids, false));
  });
});
