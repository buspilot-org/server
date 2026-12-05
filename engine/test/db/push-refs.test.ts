/**
 * Refs in pushes (server#174): the engine loads the refs the database keeps
 * next to the ids (20270107100000_imported_refs.sql) with follows and
 * follow notices.
 *
 * Needs `supabase start` (or DATABASE_URL). Creates its own rows with IDs
 * e7400000-… and deletes them afterwards.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });

const OP = 'e7400000-0000-4000-8000-000000000001';
const SOURCE = 'e7410000-0000-4000-8000-000000000001';
const ROUTE = 'e7420000-0000-4000-8000-000000000001';
const STOP_A = 'e7430000-0000-4000-8000-000000000001';
const STOP_B = 'e7430000-0000-4000-8000-000000000002';
const PATTERN = 'e7440000-0000-4000-8000-000000000001';
const DEVICE = 'e7450000-0000-4000-8000-000000000001';
const SUB_A = 'e7460000-0000-4000-8000-000000000001';
const SUB_B = 'e7460000-0000-4000-8000-000000000002';
const KEY = '9000020282031-pushrefs';

async function cleanup(): Promise<void> {
  await sql`delete from public.follow_notice where operator_id = ${OP}`;
  await sql`delete from public.subscription where operator_id = ${OP}`;
  await sql`delete from public.gtfs_source where id = ${SOURCE}`;
  await sql`delete from public.operator where id = ${OP}`;
  await sql`delete from public.device where id = ${DEVICE}`;
  await sql`delete from auth.users where id = ${DEVICE}`;
}

describe('refs in pushes (server#174)', () => {
  before(async () => {
    await cleanup();
    await sql`insert into public.operator (id, slug, name, source, default_visibility)
              values (${OP}, ${`push-refs-${String(Date.now())}`}, '{"ja": "参照バス"}', 'import', 'public')`;
    await sql`insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key)
              values (${SOURCE}, 'pushrefs', 'bus', ${OP}, ${KEY})`;
    await sql`insert into public.route (id, operator_id, gtfs_id, name, visibility) values (${ROUTE}, ${OP}, 'R 1', '{"ja": "一号"}', 'public')`;
    await sql`insert into public.stop (id, operator_id, gtfs_id, name, location) values
              (${STOP_A}, ${OP}, 'A', '{"ja": "駅"}', 'SRID=4326;POINT(135.2 34.7)'),
              (${STOP_B}, ${OP}, 'B:1', '{"ja": "港"}', 'SRID=4326;POINT(135.201 34.7)')`;
    await sql`insert into public.trip_pattern (id, operator_id, route_id, name) values (${PATTERN}, ${OP}, ${ROUTE}, 'p')`;
    await sql`insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
              (${OP}, ${PATTERN}, 1, ${STOP_A}, 0, 0), (${OP}, ${PATTERN}, 2, ${STOP_B}, 600, 600)`;
    await sql`insert into auth.users (id, is_anonymous) values (${DEVICE}, true)`;
    await sql`insert into public.device (id, push_token) values (${DEVICE}, 'push-refs-token')`;
    await sql`insert into public.subscription (id, device_id, operator_id, scope, stop_id) values
              (${SUB_A}, ${DEVICE}, ${OP}, 'stop', ${STOP_A}), (${SUB_B}, ${DEVICE}, ${OP}, 'stop', ${STOP_B})`;
  });

  after(async () => {
    await cleanup();
    await sql.end();
    await store.close();
  });

  it('loads a follow of an imported stop with its feed key and stop ref', async () => {
    const set = await store.loadSubscriptions();
    const sub = set.subscriptions.find((s) => s.id === SUB_B);
    assert.ok(sub);
    assert.equal(sub.feedKey, KEY);
    assert.equal(sub.stopRef, `${KEY}:B%3A1`);
  });

  it('loads a notice with the refs written with it, also of a deleted stop', async () => {
    await sql`delete from public.pattern_stop where pattern_id = ${PATTERN} and stop_id = ${STOP_A}`;
    await sql`delete from public.stop where id = ${STOP_A}`;
    const notice = (await store.loadNotices()).find((n) => n.subscriptionId === SUB_A);
    assert.ok(notice, 'the follow of the deleted stop ended with a notice');
    const refs = notice.refs;
    assert.ok(refs);
    assert.deepEqual([refs.feedKey, refs.stopRef, refs.tripRef, refs.routeRefs], [KEY, `${KEY}:A`, null, []]);
    assert.equal(notice.nearbyStopId, STOP_B, 'the stop 100 m away is offered');
    assert.equal(refs.nearbyStopRef, `${KEY}:B%3A1`, 'by ref too');
  });
});
