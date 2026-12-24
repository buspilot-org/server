/**
 * Which published files the realtime feeds belong to (server#45), from the
 * local Supabase database (`npx supabase db reset` first): only stored ones
 * with their index, of operators whose switch and plan are on. Turns plan
 * limits on only for the test and removes everything it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { RealtimeIndex } from '../../src/gtfs-rt/feeds.ts';
import { PgFeedStore, PublishedFeeds } from '../../src/gtfs-rt/feeds.ts';
import { silentLogger } from '../../src/log.ts';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OP = 'b4500000-0000-4000-8000-000000000001';
const INDEX: RealtimeIndex = { v: 1, routes: { r: 'route-1' }, patterns: {}, calendars: {}, trips: {} };

const pg = new PgStore(DATABASE_URL, { max: 4 });
const sql = pg.sql;
const store = new PgFeedStore(sql);
let code = '';
let enforcedBefore = false;

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = ${OP}`;
  await sql`delete from public.gtfs_feed where feed_code = ${code}`;
  await sql`delete from public.operator_slug_history where slug = 'gtfs-rt-test'`;
}
const mine = async (): Promise<string[]> => (await store.publishedFeeds()).filter((f) => f.operatorId === OP).map((f) => f.code);

describe('published feeds (database)', () => {
  before(async () => {
    await cleanup();
    await sql`insert into public.operator (id, slug, name, plan) values (${OP}, 'gtfs-rt-test', ${sql.json({ en: 'Test' })}, 'free')`;
    enforcedBefore = (await sql<{ enforce_limits: boolean }[]>`select enforce_limits from private.billing_setting`)[0]?.enforce_limits ?? false;
    await sql`update private.billing_setting set enforce_limits = true`;
    await sql`insert into public.gtfs_publication (operator_id, website, enabled) values (${OP}, 'https://example.org/', true)`;
    await sql`insert into public.operator_entitlement_override (operator_id, key, value, reason) values (${OP}, 'gtfs_publishing', 'true', 'test')`;
    code = (await sql<{ feed_code: string }[]>`select feed_code from public.gtfs_publication where operator_id = ${OP}`)[0]?.feed_code ?? '';
    await sql`insert into public.gtfs_feed (feed_code, operator_id) values (${code}, ${OP})`;
  });
  after(async () => {
    await sql`update private.billing_setting set enforce_limits = ${enforcedBefore}`;
    await cleanup();
    await pg.close();
  });

  it('a file without an index has no feed', async () => {
    assert.deepEqual(await mine(), []);
    await sql`update public.gtfs_feed set version = 'v1', realtime = ${sql.json(INDEX)} where feed_code = ${code}`;
    assert.deepEqual(await mine(), [code]);
    const [feed] = await store.loadFeeds([code]);
    assert.deepEqual([feed?.version, feed?.index], ['v1', INDEX]);
  });

  it('the switch and the plan end it at once', async () => {
    const feeds = new PublishedFeeds({ store, log: silentLogger, now: () => new Date(), maxAgeS: 300, debounceMs: 10 });
    await feeds.refresh();
    const until = async (on: boolean): Promise<void> => {
      const end = Date.now() + 5_000;
      while ((feeds.get(code) !== undefined) !== on) {
        assert.ok(Date.now() < end, on ? 'the feed did not come' : 'the feed did not go');
        await new Promise((r) => { setTimeout(r, 10); });
      }
    };
    try {
      await until(true);
      await sql`update public.gtfs_publication set enabled = false where operator_id = ${OP}`;
      await until(false);
      await sql`update public.gtfs_publication set enabled = true where operator_id = ${OP}`;
      await until(true);
      await sql`update public.operator_entitlement_override set value = 'false' where operator_id = ${OP}`;
      await until(false);
      await sql`update public.operator_entitlement_override set value = 'true' where operator_id = ${OP}`;
      await until(true);
      // The file goes, or nobody knows which one is stored.
      await sql`update public.gtfs_feed set realtime = null where feed_code = ${code}`;
      await until(false);
    } finally {
      await feeds.close();
    }
  });
});
