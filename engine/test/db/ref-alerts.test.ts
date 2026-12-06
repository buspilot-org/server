/**
 * Follows by ref (server#174 step 3c): the engine loads the follows of an
 * imported feed without rows by their refs, and claims a timetable pass by
 * trip ref, once (20270112100000_ref_alerts.sql).
 *
 * Needs `supabase start` (or DATABASE_URL). Creates its own rows with IDs
 * e7500000-… and deletes them afterwards.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });

const OP = 'e7500000-0000-4000-8000-000000000001';
const SOURCE = 'e7510000-0000-4000-8000-000000000001';
const DEVICE = 'e7550000-0000-4000-8000-000000000001';
const SUB_STOP = 'e7560000-0000-4000-8000-000000000001';
const SUB_ROUTES = 'e7560000-0000-4000-8000-000000000002';
const SUB_TRIP = 'e7560000-0000-4000-8000-000000000003';
const KEY = '9000020282031-refalerts';

async function cleanup(): Promise<void> {
  await sql`delete from public.subscription where operator_id = ${OP}`;
  await sql`delete from public.gtfs_source where id = ${SOURCE}`;
  await sql`delete from public.operator where id = ${OP}`;
  await sql`delete from public.operator_slug_history where slug like 'ref-alerts-%'`;
  await sql`delete from public.device where id = ${DEVICE}`;
  await sql`delete from auth.users where id = ${DEVICE}`;
}

describe('follows by ref (server#174 step 3c)', () => {
  before(async () => {
    await cleanup();
    // An imported operator without rows, as after server#175.
    await sql`insert into public.operator (id, slug, name, source, default_visibility)
              values (${OP}, ${`ref-alerts-${String(Date.now())}`}, '{"ja": "参照バス"}', 'import', 'public')`;
    await sql`insert into public.gtfs_source (id, organization_id, feed_id, operator_id, feed_key)
              values (${SOURCE}, 'refalerts', 'bus', ${OP}, ${KEY})`;
    await sql`insert into auth.users (id, is_anonymous) values (${DEVICE}, true)`;
    await sql`insert into public.device (id, push_token) values (${DEVICE}, 'ref-alerts-token')`;
    await sql`insert into public.subscription (id, device_id, operator_id, scope, feed_key, stop_ref, trip_ref) values
              (${SUB_STOP}, ${DEVICE}, ${OP}, 'stop', ${KEY}, ${`${KEY}:A`}, null),
              (${SUB_TRIP}, ${DEVICE}, ${OP}, 'trip', ${KEY}, ${`${KEY}:B%3A1`}, ${`${KEY}:T1`})`;
    // A follow of chosen routes needs its routes in the same transaction.
    await sql.begin(async (tx) => {
      await tx`insert into public.subscription (id, device_id, operator_id, scope, feed_key, stop_ref)
               values (${SUB_ROUTES}, ${DEVICE}, ${OP}, 'routes', ${KEY}, ${`${KEY}:A`})`;
      await tx`insert into public.subscription_route (operator_id, subscription_id, route_ref) values (${OP}, ${SUB_ROUTES}, ${`${KEY}:R%201`})`;
    });
  });

  after(async () => {
    await cleanup();
    await sql.end();
    await store.close();
  });

  it('loads follows by ref with their refs as ids', async () => {
    const subs = new Map((await store.loadSubscriptions()).subscriptions.map((s) => [s.id, s]));
    const stop = subs.get(SUB_STOP);
    assert.ok(stop);
    assert.deepEqual([stop.stopId, stop.tripId, [...stop.routeIds], stop.byRef, stop.allRoutes, stop.feedKey, stop.stopRef],
      [`${KEY}:A`, null, [], true, true, KEY, `${KEY}:A`]);
    const routes = subs.get(SUB_ROUTES);
    assert.ok(routes);
    assert.deepEqual([[...routes.routeIds], routes.allRoutes], [[`${KEY}:R%201`], undefined], 'scope routes: the chosen routes');
    const trip = subs.get(SUB_TRIP);
    assert.ok(trip);
    assert.deepEqual([trip.stopId, trip.tripId, trip.allRoutes], [`${KEY}:B%3A1`, `${KEY}:T1`, true]);
  });

  it('leaves them out while the operator is not public', async () => {
    await sql`update public.operator set default_visibility = 'invited_eta' where id = ${OP}`;
    try {
      const ids = (await store.loadSubscriptions()).subscriptions.map((s) => s.id);
      assert.ok(!ids.includes(SUB_STOP));
    } finally {
      await sql`update public.operator set default_visibility = 'public' where id = ${OP}`;
    }
  });

  it('claims a timetable pass by trip ref once', async () => {
    const claim = () => store.claimDelivery({
      operatorId: OP, subscriptionId: SUB_STOP, tripInstanceId: null, run: 0,
      timetable: { tripId: `${KEY}:T1`, serviceDate: '2027-01-04', tripRef: `${KEY}:T1` }, stopSequence: 2, kind: 'approaching',
    });
    const id = await claim();
    assert.ok(id);
    const [row] = await sql<{ trip_id: string | null; trip_ref: string | null }[]>`select trip_id, trip_ref from public.alert_delivery where id = ${id}`;
    assert.deepEqual({ ...row }, { trip_id: null, trip_ref: `${KEY}:T1` });
    assert.equal(await claim(), null, 'not claimed twice');
  });
});
