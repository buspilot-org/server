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

  it('posts: only cancellations and delays on a route, for everyone, with a time and not over', async () => {
    const [route, audience, trip] = ['b4500000-0000-4000-8000-000000000002', 'b4500000-0000-4000-8000-000000000003', 'b4500000-0000-4000-8000-000000000004'];
    await sql`insert into public.route (id, operator_id, name) values (${route}, ${OP}, ${sql.json({ en: 'Route' })})`;
    await sql`insert into public.audience (id, operator_id, name) values (${audience}, ${OP}, ${sql.json({ en: 'Group' })})`;
    const add = async (title: string, over: Record<string, string | null> = {}): Promise<void> => {
      const p = { route_id: route, audience_id: null, trip_instance_id: null, category: 'cancellation', published: '-1 hour', expires: '1 hour', ...over };
      await sql`insert into public.post (operator_id, title, body, route_id, audience_id, trip_instance_id, category, published_at, expires_at)
        values (${OP}, ${sql.json({ en: title })}, ${sql.json({ en: 'Text' })}, ${p.route_id}, ${p.audience_id}, ${p.trip_instance_id}, ${p.category},
                now() + ${p.published}::interval, now() + ${p.expires}::interval)`;
    };
    const feeds = new PublishedFeeds({ store, log: silentLogger, now: () => new Date(), maxAgeS: 300, debounceMs: 10 });
    await feeds.refresh();
    try {
      assert.deepEqual(feeds.posts(OP), []);
      await add('group', { audience_id: audience });
      await add('no route', { route_id: null });
      await add('general', { category: 'general' });
      await add('event', { category: 'event' });
      await add('draft', { published: null });
      await add('over', { published: '-2 hours', expires: '-1 hour' });
      // A late message (server#426) says which trip it is about; the feed decides whether everyone may see that.
      await sql`insert into public.trip_instance (id, operator_id, route_id, kind, service_date, not_before, status) values (${trip}, ${OP}, ${route}, 'live', current_date, now(), 'planned')`;
      await add('one trip', { category: 'delay', trip_instance_id: trip });
      await add('later', { published: '30 minutes' });
      await add('no end', { category: 'delay', expires: null });
      await add('now');
      await add('old delay', { category: 'delay', published: '-25 hours', expires: null });
      const shown = async (titles: string[]): Promise<void> => {
        const end = Date.now() + 5_000;
        const now = (): string => feeds.posts(OP).map((p) => p.title.en).sort().join();
        while (now() !== titles.join() && Date.now() < end) await new Promise((r) => { setTimeout(r, 10); });
        assert.equal(now(), titles.join());
      };
      await shown(['later', 'no end', 'now', 'one trip']);
      assert.deepEqual(feeds.posts(OP).filter((p) => p.tripInstanceId !== null).map((p) => [p.title.en, p.tripInstanceId]), [['one trip', trip]]);
      // The end of the trip takes it away, and the database tells.
      await sql`update public.trip_instance set status = 'completed' where id = ${trip}`;
      await shown(['later', 'no end', 'now']);
      assert.ok(feeds.posts(OP).every((p) => p.publishedAt instanceof Date && p.routeId === route));
      // Taken back, one way each; the database tells, nothing is asked for here.
      await sql`update public.post set published_at = null, expires_at = null where operator_id = ${OP} and title ->> 'en' = 'later'`;
      await shown(['no end', 'now']);
      await sql`update public.post set audience_id = ${audience} where operator_id = ${OP} and title ->> 'en' = 'no end'`;
      await shown(['now']);
      await sql`update public.post set route_id = null where operator_id = ${OP} and title ->> 'en' = 'now'`;
      await shown([]);
      await sql`update public.post set route_id = ${route} where operator_id = ${OP} and title ->> 'en' = 'now'`;
      await shown(['now']);
      await sql`delete from public.post where operator_id = ${OP} and title ->> 'en' = 'now'`;
      await shown([]);
    } finally {
      await feeds.close();
    }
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
