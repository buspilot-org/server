/** Alert subscriptions follow the change log (server#243): which changes reload, debounced. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SubscriptionChanges } from '../../src/alerts/subscription-changes.ts';
import { silentLogger } from '../../src/log.ts';
import type { RowChange } from '../../src/store/replication.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(opts: { reload?: () => Promise<void> } = {}) {
  let reloads = 0;
  let notices = 0;
  const changes = new SubscriptionChanges({
    reload: opts.reload ?? (() => { reloads++; return Promise.resolve(); }),
    followed: () => ({ devices: new Set(['dev-follows']), liveTrips: new Set(['trip-followed']) }),
    sendNotices: () => { notices++; },
    log: silentLogger,
    debounceMs: 20,
  });
  return { changes, reloads: () => reloads, notices: () => notices };
}

const upd = (table: string, row: Record<string, unknown>): RowChange => ({ op: 'update', table, row });

describe('subscription changes', () => {
  it('reloads once for a burst of relevant changes', async () => {
    const t = setup();
    t.changes.apply([upd('subscription', { id: 's1', device_id: 'd1' }), upd('membership', { id: 'm1', device_id: 'd2' })]);
    t.changes.apply([upd('subscription_route', { subscription_id: 's1', route_id: 'r1' })]);
    t.changes.apply([{ op: 'insert', table: 'trip_instance_audience', row: { trip_instance_id: 't', audience_id: 'a' } }]);
    assert.equal(t.reloads(), 0, 'debounced');
    await wait(50);
    assert.equal(t.reloads(), 1);
    t.changes.close();
  });

  it('skips devices without follows, stops of live trips nobody follows, and unrelated tables', async () => {
    const t = setup();
    t.changes.apply([
      upd('device', { id: 'dev-other' }),
      upd('trip_instance_stop', { trip_instance_id: 'trip-other', stop_sequence: 1 }),
      upd('trip_instance', { id: 'trip-followed' }),
      upd('stop_event', { trip_instance_id: 'trip-followed', stop_sequence: 1 }),
      upd('staff_role', { operator_id: 'o', user_id: 'u' }),
    ]);
    await wait(50);
    assert.equal(t.reloads(), 0);
    t.changes.apply([upd('device', { id: 'dev-follows' })]);
    await wait(50);
    assert.equal(t.reloads(), 1, 'a device with follows');
    t.changes.apply([upd('trip_instance_stop', { trip_instance_id: 'trip-followed', stop_sequence: 2 })]);
    await wait(50);
    assert.equal(t.reloads(), 2, 'the planned stops of a followed live trip');
    t.changes.close();
  });

  it('pushes new follow notices at once, without a reload', async () => {
    const t = setup();
    t.changes.apply([{ op: 'insert', table: 'follow_notice', row: { id: 'n1' } }, upd('follow_notice', { id: 'n1' })]);
    assert.equal(t.notices(), 1);
    await wait(50);
    assert.equal(t.reloads(), 0);
    t.changes.close();
  });

  it('a request during a reload runs one more after it; a failure is logged, not thrown', async () => {
    let calls = 0;
    let release!: () => void;
    const t = setup({
      reload: () => {
        calls++;
        if (calls === 1) return new Promise<void>((r) => { release = r; });
        if (calls === 2) return Promise.reject(new Error('database down'));
        return Promise.resolve();
      },
    });
    t.changes.request();
    await wait(40);
    assert.equal(calls, 1);
    t.changes.request();
    t.changes.request();
    await wait(40);
    assert.equal(calls, 1, 'waits for the running reload');
    release();
    await wait(60);
    assert.equal(calls, 2, 'one more after it');
    assert.equal(t.changes.metrics.failures, 1);
    t.changes.close();
    t.changes.request();
    await wait(40);
    assert.equal(calls, 2, 'nothing after close');
  });
});
