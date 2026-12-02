/**
 * Rider retention against the local Supabase database (`npx supabase db
 * reset` first, server#99): the engine's store calls for delivered alerts
 * (activity) and the warning before the 90-day purge, including an exact
 * last_seen_at with microseconds (the claim compares it). Removes everything
 * it created.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { ActivityRecorder } from '../../src/alerts/activity.ts';
import { silentLogger } from '../../src/log.ts';
import { PgStore } from '../../src/store/pg.ts';
import { FakeClock } from '../replay/harness.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const OPERATOR = 'd0000000-0000-4000-8000-000000000001';
const AUDIENCE = 'd0000000-0000-4000-8000-000000000601';
const DEV = {
  unused: 'a1e80000-0000-4000-8000-000000000001',
  alerted: 'a1e80000-0000-4000-8000-000000000002',
} as const;

const store = new PgStore(DATABASE_URL, { max: 2 });
const sql = store.sql;

async function cleanup(): Promise<void> {
  await sql`delete from auth.users where id = any(${Object.values(DEV)}::uuid[])`;
}

describe('rider retention against the seeded database', () => {
  before(async () => {
    await cleanup();
    await sql`insert into auth.users (id, is_anonymous) select unnest(${Object.values(DEV)}::uuid[]), true`;
    // Microseconds on purpose: a JavaScript Date would lose them.
    await sql`
      insert into public.device (id, push_token, language, last_seen_at) values
        (${DEV.unused}, 'fid-unused', 'en', now() - interval '85 days 123 microseconds'),
        (${DEV.alerted}, 'fid-alerted', 'ja', now() - interval '85 days 456 microseconds')`;
    await sql`
      insert into public.membership (operator_id, device_id, audience_id)
      select ${OPERATOR}, unnest(${Object.values(DEV)}::uuid[]), ${AUDIENCE}`;
  });
  after(async () => {
    await cleanup();
    await store.close();
  });

  it('a delivered alert keeps the device out of the warning; the unused one is warned once', async () => {
    const clock = new FakeClock(new Date());
    const activity = new ActivityRecorder({ store, clock, log: silentLogger });
    activity.record(DEV.alerted);
    await activity.flush();
    assert.equal(activity.metrics.devicesTouched, 1);

    // 10:00 JST today, so the daytime rule does not depend on when the test runs.
    const day = new Date(`${new Date().toISOString().slice(0, 10)}T01:00:00Z`);
    const due = (await store.loadRetentionWarnings(500, day)).filter((w) => Object.values<string>(DEV).includes(w.deviceId));
    assert.deepEqual(due.map((w) => w.deviceId), [DEV.unused]);
    const [w] = due;
    assert.ok(w);
    assert.equal(w.timezone, 'Asia/Tokyo');
    assert.equal(w.removalAt.getUTCHours(), 18);

    const mark = await store.claimRetentionWarning(w.deviceId, w.lastSeenKey);
    assert.notEqual(mark, null, 'the exact last_seen_at matches (microseconds kept)');
    assert.equal(await store.claimRetentionWarning(w.deviceId, w.lastSeenKey), null, 'once');
    await store.releaseRetentionWarning(w.deviceId, mark ?? '');
    const [row] = await sql<{ warned: Date | null }[]>`select retention_warned_at as warned from public.device where id = ${DEV.unused}`;
    assert.equal(row?.warned, null, 'released with the claim\'s mark');
  });
});
