/**
 * Alert persistence against the local Supabase database (`npx supabase db
 * reset` first): which follows the engine may alert (access as RLS decides
 * it for riders), how they resolve for a trip (a loop: one target per pass),
 * exactly-once claims in `alert_delivery` with two engine processes
 * evaluating the same trip at the same time, and follow notices pushed once.
 *
 * Uses the seed's morning loop on 2027-03-03 and its own anonymous devices;
 * removes everything it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AlertDispatcher, defaultAlertConfig } from '../../src/alerts/dispatcher.ts';
import { indexFollows, targetsOf } from '../../src/alerts/follows.ts';
import type { TripUpdate } from '../../src/alerts/types.ts';
import { buildCache, progressFromRow } from '../../src/core/cache.ts';
import { silentLogger } from '../../src/log.ts';
import { PgStore } from '../../src/store/pg.ts';
import { FakeClock, FakeSender } from '../replay/harness.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const DATE = '2027-03-03';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const ROUTE = 'd0000000-0000-4000-8000-000000000101';
const STOP_MOTOMACHI = 'd0000000-0000-4000-8000-000000000204';
const STOP_KITANO = 'd0000000-0000-4000-8000-000000000202';
const AUDIENCE = 'd0000000-0000-4000-8000-000000000601';
const TRIP_0730 = 'd0000000-0000-4000-8000-000000000801';
const NOW = new Date('2027-03-02T22:40:00Z'); // 07:40 JST

/** Rider devices: a member, a member without push token, a revoked member, no membership. */
const DEV = {
  member: 'a1e70000-0000-4000-8000-000000000001',
  noToken: 'a1e70000-0000-4000-8000-000000000002',
  revoked: 'a1e70000-0000-4000-8000-000000000003',
  outsider: 'a1e70000-0000-4000-8000-000000000004',
} as const;
const SUB = {
  member: 'a1e70000-0000-4000-8000-0000000000a1',
  memberLoop: 'a1e70000-0000-4000-8000-0000000000a2',
  noToken: 'a1e70000-0000-4000-8000-0000000000a3',
  revoked: 'a1e70000-0000-4000-8000-0000000000a4',
  outsider: 'a1e70000-0000-4000-8000-0000000000a5',
} as const;

const store = new PgStore(DATABASE_URL, { max: 3 });
const store2 = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;
let tripInstanceId = '';

async function cleanup(): Promise<void> {
  // Kept positions and archived tracks of the test dates (2027), from any DB test.
  await sql`delete from public.recent_position where fix_time >= '2027-01-01'`;
  await sql`delete from public.trip_track where service_date >= '2027-01-01'`;
  await sql`delete from public.trip_instance where service_date = ${DATE}`;
  await sql`delete from auth.users where id = any(${Object.values(DEV)}::uuid[])`;
}

describe('alerts against the seeded database', () => {
  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id, is_anonymous) select unnest(${Object.values(DEV)}::uuid[]), true`;
    await sql`
      insert into public.device (id, push_token, platform, language) values
        (${DEV.member}, 'fid-member', 'android', 'en-US'),
        (${DEV.noToken}, null, 'android', 'ja'),
        (${DEV.revoked}, 'fid-revoked', 'android', 'ja'),
        (${DEV.outsider}, 'fid-outsider', 'android', 'ja')`;
    await sql`
      insert into public.membership (operator_id, device_id, audience_id, revoked_at) values
        (${OPERATOR}, ${DEV.member}, ${AUDIENCE}, null),
        (${OPERATOR}, ${DEV.noToken}, ${AUDIENCE}, null),
        (${OPERATOR}, ${DEV.revoked}, ${AUDIENCE}, now())`;
    // A routes follow and its routes in one transaction (checked at commit).
    await sql.begin(async (tx) => {
      await tx`
      insert into public.subscription (id, operator_id, device_id, scope, stop_id, trigger, trigger_value) values
        (${SUB.member}, ${OPERATOR}, ${DEV.member}, 'stop', ${STOP_MOTOMACHI}, 'minutes', 5),
        (${SUB.memberLoop}, ${OPERATOR}, ${DEV.member}, 'routes', ${STOP_KITANO}, 'stops', 1),
        (${SUB.noToken}, ${OPERATOR}, ${DEV.noToken}, 'stop', ${STOP_MOTOMACHI}, 'minutes', 5),
        (${SUB.revoked}, ${OPERATOR}, ${DEV.revoked}, 'stop', ${STOP_MOTOMACHI}, 'minutes', 5),
        (${SUB.outsider}, ${OPERATOR}, ${DEV.outsider}, 'stop', ${STOP_MOTOMACHI}, 'minutes', 5)`;
      await tx`
      insert into public.subscription_route (operator_id, subscription_id, route_id)
      values (${OPERATOR}, ${SUB.memberLoop}, ${ROUTE})`;
    });
    const [row] = await sql<{ id: string }[]>`
      insert into public.trip_instance (operator_id, service_date, kind, trip_id, status)
      values (${OPERATOR}, ${DATE}, 'scheduled', ${TRIP_0730}, 'active')
      returning id`;
    assert.ok(row);
    tripInstanceId = row.id;
  });

  after(async () => {
    await cleanup();
    await store.close();
    await store2.close();
  });

  it('loads only follows of devices with a push target that may see a route', async () => {
    const set = await store.loadSubscriptions();
    const subs = set.subscriptions.filter((s) => Object.values(SUB).includes(s.id as never));
    assert.deepEqual(subs.map((s) => s.id).sort(), [SUB.member, SUB.memberLoop].sort());
    const s = subs.find((x) => x.id === SUB.member);
    assert.ok(s);
    assert.equal(s.scope, 'stop');
    assert.equal(s.pushToken, 'fid-member');
    assert.equal(s.language, 'en-US');
    assert.equal(s.timezone, 'Asia/Tokyo');
    assert.deepEqual([...s.routeIds], [ROUTE], 'scope stop: the routes the device can see');
    assert.equal(s.stopName.en, 'Motomachi');
    const loop = subs.find((x) => x.id === SUB.memberLoop);
    assert.ok(loop);
    assert.equal(loop.scope, 'routes');
    assert.deepEqual([...loop.routeIds], [ROUTE], 'scope routes: the chosen route');
    const route = set.routes.find((r) => r.id === ROUTE);
    assert.ok(route);
    assert.equal(route.shortName, 'A');

    // Dry run (server#15): also devices without a push target, with '' as their target; route access still applies.
    const dry = (await store.loadSubscriptions({ withoutPushTarget: true })).subscriptions.filter((x) => Object.values(SUB).includes(x.id as never));
    assert.deepEqual(dry.map((x) => x.id).sort(), [SUB.member, SUB.memberLoop, SUB.noToken].sort());
    assert.equal(dry.find((x) => x.id === SUB.noToken)?.pushToken, '');
    assert.equal(route.name.ja, '朝便A');

    // The route made public: everyone with a push target.
    await sql`update public.route set visibility = 'public' where id = ${ROUTE}`;
    try {
      const pub = (await store.loadSubscriptions()).subscriptions.filter((x) => Object.values(SUB).includes(x.id as never));
      assert.deepEqual(pub.map((x) => x.id).sort(), [SUB.member, SUB.memberLoop, SUB.revoked, SUB.outsider].sort());
    } finally {
      await sql`update public.route set visibility = null where id = ${ROUTE}`;
    }
  });

  it('a device with a follow has a target that changes with its push target and language only (server#502)', async () => {
    const id = DEV.noToken;
    const loaded = async () => (await store.loadSubscriptions()).followingDevices?.find((d) => d.deviceId === id)?.target;
    const now = async () => (await store.loadDeviceTargets([id]))[0]?.target;
    const first = await loaded();
    assert.ok(first, 'also without a push target');
    await sql`update public.device set last_seen_at = now() + interval '1 minute' where id = ${id}`;
    assert.equal(await now(), first, 'an app start');
    await sql`update public.device set push_token = 'fid-new' where id = ${id}`;
    const allowed = await now();
    assert.notEqual(allowed, first);
    assert.equal(await loaded(), allowed);
    await sql`update public.device set language = 'en' where id = ${id}`;
    assert.notEqual(await now(), allowed);
    await sql`update public.device set push_token = null, language = 'ja' where id = ${id}`;
    assert.equal(await now(), first);
    assert.deepEqual(await store.loadDeviceTargets([]), []);
  });

  it('scope audience: the audience\'s live trips while the device is a member (server#122)', async () => {
    const team = { member: 'a1e70000-0000-4000-8000-0000000000b1', revoked: 'a1e70000-0000-4000-8000-0000000000b2' };
    const [live] = await sql<{ id: string }[]>`
      insert into public.trip_instance (operator_id, service_date, kind, status)
      values (${OPERATOR}, ${DATE}, 'live', 'planned')
      returning id`;
    assert.ok(live);
    await sql`
      insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id)
      values (${OPERATOR}, ${live.id}, 1, ${STOP_MOTOMACHI})`;
    await sql`
      insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id)
      values (${OPERATOR}, ${live.id}, ${AUDIENCE})`;
    await sql`
      insert into public.subscription (id, operator_id, device_id, scope, stop_id, audience_id) values
        (${team.member}, ${OPERATOR}, ${DEV.member}, 'audience', ${STOP_MOTOMACHI}, ${AUDIENCE}),
        (${team.revoked}, ${OPERATOR}, ${DEV.revoked}, 'audience', ${STOP_MOTOMACHI}, ${AUDIENCE})`;
    try {
      const subs = (await store.loadSubscriptions()).subscriptions.filter((x) => x.id === team.member || x.id === team.revoked);
      assert.deepEqual(subs.map((x) => x.id), [team.member], 'not for a revoked membership');
      const [sub] = subs;
      assert.ok(sub);
      assert.equal(sub.scope, 'audience');
      assert.equal(sub.audienceId, AUDIENCE);
      assert.deepEqual([...sub.liveTripIds], [live.id]);
      assert.deepEqual([...sub.routeIds], []);
      assert.equal(sub.stopName.en, 'Motomachi');
    } finally {
      await sql`delete from public.subscription where id in (${team.member}, ${team.revoked})`;
      await sql`delete from public.trip_instance where id = ${live.id}`;
    }
  });

  it('resolves follows for a trip: the loop stop gives one target per pass', async () => {
    const cache = buildCache(await store.loadSnapshot(NOW));
    const entry = cache.instances.get(tripInstanceId);
    assert.ok(entry, 'trip instance in the cache');
    const subs = (await store.loadSubscriptions()).subscriptions.filter((s) => Object.values(SUB).includes(s.id as never));
    const targets = targetsOf(indexFollows(subs), entry.instance).map((t) => `${t.sub.id === SUB.member ? 'member' : 'loop'}@${t.sequence}`);
    assert.deepEqual(targets.sort(), ['loop@2', 'loop@5', 'member@4']);
  });

  it('a claim succeeds exactly once, even from two connections at the same time', async () => {
    const claim = { operatorId: OPERATOR, subscriptionId: SUB.member, tripInstanceId, stopSequence: 4, kind: 'passed' as const };
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? store : store2).claimDelivery(claim)));
    const ids = results.filter((r) => r !== null);
    assert.equal(ids.length, 1);
    const [row] = await sql<{ result: string; sent_at: Date | null }[]>`select result, sent_at from public.alert_delivery where id = ${ids[0] ?? ''}`;
    assert.deepEqual(row, { result: 'pending', sent_at: null });

    await store.finishDelivery(ids[0] ?? '', NOW, 'sent');
    const [done] = await sql<{ result: string; sent_at: Date | null }[]>`select result, sent_at from public.alert_delivery where id = ${ids[0] ?? ''}`;
    assert.deepEqual(done, { result: 'sent', sent_at: NOW });
  });

  it('two engines evaluating the same trip at the same time send each alert once', async () => {
    const clock = new FakeClock(NOW);
    const cache = buildCache(await store.loadSnapshot(NOW));
    const entry = cache.instances.get(tripInstanceId);
    assert.ok(entry, 'trip instance in the cache');
    const progress = { ...progressFromRow(entry.row, entry.instance), status: 'active' as const };
    const update: TripUpdate = { instance: entry.instance, progress, etas: new Map([[4, new Date(NOW.getTime() + 240_000)]]), fixAt: NOW };
    const engines = [store, store2].map((st) => {
      const sender = new FakeSender(clock);
      const d = new AlertDispatcher({ store: st, sender, clock, log: silentLogger, config: { ...defaultAlertConfig, staleAfterS: 120 } });
      return { d, sender };
    });
    await Promise.all(engines.map((e) => e.d.reloadSubscriptions()));
    for (let i = 0; i < 3; i++) for (const e of engines) e.d.tripUpdated(update);
    await Promise.all(engines.map((e) => e.d.idle()));

    const sent = engines.flatMap((e) => e.sender.sent).filter((m) => m.payload.data.trip_instance_id === tripInstanceId);
    assert.equal(sent.length, 1);
    const [first] = sent;
    assert.ok(first);
    assert.equal(first.target, 'fid-member');
    assert.match(first.payload.notification.body, /^The bus arrives at Motomachi in about 4 min\.$/);
    const rows = await sql<{ subscription_id: string; kind: string; result: string }[]>`
      select subscription_id, kind::text as kind, result from public.alert_delivery
       where trip_instance_id = ${tripInstanceId} and kind = 'approaching'`;
    assert.deepEqual([...rows], [{ subscription_id: SUB.member, kind: 'approaching', result: 'sent' }]);
  });

  it('a claim for a deleted subscription is skipped; an invalid token is cleared only if unchanged', async () => {
    await sql`delete from public.subscription where id = ${SUB.outsider}`;
    assert.equal(await store.claimDelivery({ operatorId: OPERATOR, subscriptionId: SUB.outsider, tripInstanceId, stopSequence: 4, kind: 'approaching' }), null);

    await store.clearPushToken(DEV.revoked, 'some-older-token');
    const [kept] = await sql<{ push_token: string | null }[]>`select push_token from public.device where id = ${DEV.revoked}`;
    assert.equal(kept?.push_token, 'fid-revoked');
    await store.clearPushToken(DEV.revoked, 'fid-revoked');
    const [cleared] = await sql<{ push_token: string | null }[]>`select push_token from public.device where id = ${DEV.revoked}`;
    assert.equal(cleared?.push_token, null);
  });

  it('a follow notice is pushed once, also by two engines at the same time', async () => {
    const [n] = await sql<{ id: string }[]>`
      insert into public.follow_notice (device_id, operator_id, subscription_id, kind, reason, scope, stop_id, stop_name)
      values (${DEV.member}, ${OPERATOR}, gen_random_uuid(), 'ended', 'stop_removed', 'stop', gen_random_uuid(),
              '{"en": "Old stop", "ja": "旧停留所"}')
      returning id`;
    assert.ok(n);
    const loaded = (await store.loadNotices()).filter((x) => x.id === n.id);
    assert.equal(loaded.length, 1);
    const clock = new FakeClock(NOW);
    const senders = [new FakeSender(clock), new FakeSender(clock)];
    const engines = [store, store2].map((st, i) => new AlertDispatcher({
      store: st, sender: senders[i] ?? new FakeSender(clock), clock, log: silentLogger, config: { ...defaultAlertConfig, staleAfterS: 120 },
    }));
    await Promise.all(engines.map((d) => d.reloadSubscriptions()));
    await Promise.all(engines.map((d) => d.idle()));
    const sent = senders.flatMap((x) => x.sent).filter((m) => m.payload.data.notice_id === n.id);
    const [msg] = sent;
    assert.ok(msg);
    assert.equal(sent.length, 1);
    assert.equal(msg.payload.data.type, 'follow_notice');
    assert.equal(msg.payload.notification.body, 'You no longer get alerts for Old stop. This stop was removed. Open the app to see more.');
    const [row] = await sql<{ pushed: boolean }[]>`select pushed_at is not null as pushed from public.follow_notice where id = ${n.id}`;
    assert.equal(row?.pushed, true);
    assert.equal(await store.claimNotice(n.id), false, 'claimed already');
  });

  it('a notice of a follow that moved is loaded with the trip that takes over (server#487)', async () => {
    const [n] = await sql<{ id: string; new_subscription_id: string; new_trip_id: string }[]>`
      insert into public.follow_notice (device_id, operator_id, subscription_id, kind, reason, scope, stop_id, stop_name, trip_id, trip_stop_time,
                                        new_subscription_id, new_trip_id, new_trip_stop_time)
      values (${DEV.member}, ${OPERATOR}, gen_random_uuid(), 'moved', 'trip_removed', 'trip', gen_random_uuid(), '{"en": "Stop"}', gen_random_uuid(), 27120,
              gen_random_uuid(), gen_random_uuid(), 27300)
      returning id, new_subscription_id, new_trip_id`;
    assert.ok(n);
    const loaded = (await store.loadNotices()).find((x) => x.id === n.id);
    assert.equal(loaded?.kind, 'moved');
    assert.deepEqual(loaded.moved, { subscriptionId: n.new_subscription_id, tripId: n.new_trip_id, oldStopTime: 27120, newStopTime: 27300 });
    await store.claimNotice(n.id);
  });
});
