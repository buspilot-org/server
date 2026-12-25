/**
 * Paused follows between the database and the engine (server#260): one push
 * per device and operator, claimed once, and the live directory's paused
 * follows, which change `me.follows`. Needs `supabase start` (or
 * DATABASE_URL). Creates its own operator and device and removes them.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { loadDeviceFollows, loadLiveSnapshot } from '../../src/store/live.ts';
import { PgStore } from '../../src/store/pg.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const id = (n: string): string => `e2600000-0000-4000-8000-0000000000${n}`;
const OP = id('01');
const DEVICE = id('a0');

const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = store.sql;
const mine = async (): Promise<Awaited<ReturnType<PgStore['loadPausePushes']>>> => (await store.loadPausePushes()).filter((p) => p.operatorId === OP);

async function cleanup(): Promise<void> {
  await sql`delete from public.operator where id = ${OP}`;
  await sql`delete from auth.users where id = ${DEVICE}`;
}

describe('paused follows', () => {
  before(async () => {
    await cleanup();
    // Where it is about noon now: the push is claimed in the daytime only.
    const east = 12 - new Date().getUTCHours();
    const timezone = `Etc/GMT${east > 0 ? '-' : '+'}${Math.abs(east)}`;
    await sql`insert into public.operator (id, slug, name, timezone) values (${OP}, 'pause-push', ${sql.json({ ja: '園', en: 'School' })}, ${timezone})`;
    for (const [stop, name] of [['21', 'S1'], ['22', 'S2']] as const) {
      await sql`insert into public.stop (id, operator_id, name, location) values (${id(stop)}, ${OP}, ${sql.json({ en: name })}, 'SRID=4326;POINT(135.19 34.69)')`;
    }
    await sql`insert into auth.users (id) values (${DEVICE})`;
    await sql`insert into public.device (id, push_token, language) values (${DEVICE}, 'fid-pause', 'ja')`;
    await sql`insert into public.subscription (id, operator_id, device_id, scope, stop_id)
              values (${id('a1')}, ${OP}, ${DEVICE}, 'stop', ${id('21')}), (${id('a2')}, ${OP}, ${DEVICE}, 'stop', ${id('22')})`;
  });
  beforeEach(async () => {
    await sql`update public.subscription set live_paused_at = null, pause_push_requested_at = null where operator_id = ${OP}`;
    await sql`delete from private.pause_told where operator_id = ${OP}`;
  });
  after(async () => {
    await cleanup();
    await store.close();
  });

  it('one push for all follows, claimed once', async () => {
    assert.deepEqual(await mine(), []);
    await sql`update public.subscription set live_paused_at = now(), pause_push_requested_at = now() where operator_id = ${OP}`;
    assert.deepEqual(await mine(), [{
      deviceId: DEVICE, operatorId: OP, operatorName: { ja: '園', en: 'School' }, stopName: null, pushToken: 'fid-pause', language: 'ja',
    }]);
    const claims = await Promise.all([store.claimPausePush(DEVICE, OP), store.claimPausePush(DEVICE, OP)]);
    const got = claims.filter((c) => c !== null);
    assert.equal(got.length, 1, 'one of two engines');
    assert.ok(got[0] !== undefined && got[0] > 7 * 3600 && got[0] <= 9 * 3600, `seconds until 21:00: ${got[0]}`);
    assert.deepEqual(await mine(), []);
    const [row] = await sql<{ told: number }[]>`select count(*)::int as told from private.pause_told where operator_id = ${OP} and device_id = ${DEVICE}`;
    assert.equal(row?.told, 1);
  });

  it('names the stop when there is only one; no push for an old request or once the routes run again', async () => {
    await sql`update public.subscription set live_paused_at = now(), pause_push_requested_at = now() where id = ${id('a1')}`;
    assert.deepEqual((await mine()).map((p) => p.stopName), [{ en: 'S1' }]);
    await sql`update public.subscription set pause_push_requested_at = now() - interval '31 minutes' where id = ${id('a1')}`;
    assert.deepEqual(await mine(), []);
    assert.equal(await store.claimPausePush(DEVICE, OP), null);
    await sql`update public.subscription set live_paused_at = null, pause_push_requested_at = now() where id = ${id('a1')}`;
    assert.deepEqual(await mine(), []);
    assert.equal(await store.claimPausePush(DEVICE, OP), null);
  });

  it('the live directory knows the paused follows, whole and per device', async () => {
    await sql`update public.subscription set live_paused_at = now() where id = ${id('a1')}`;
    const paused = [{ deviceId: DEVICE, id: id('a1') }];
    assert.deepEqual((await loadLiveSnapshot(sql, ['follows'])).pausedFollows?.filter((p) => p.deviceId === DEVICE), paused);
    assert.deepEqual((await loadDeviceFollows(sql, [DEVICE])).pausedFollows, paused);
  });
});
