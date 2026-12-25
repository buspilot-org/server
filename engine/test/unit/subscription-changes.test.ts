/** Alert subscriptions follow the change log (server#243): which changes reload, debounced. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SubscriptionChanges } from '../../src/alerts/subscription-changes.ts';
import { silentLogger } from '../../src/log.ts';
import type { RowChange } from '../../src/store/replication.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup(opts: { reload?: () => Promise<void>; targetsChanged?: (ids: readonly string[]) => Promise<boolean>; retryMs?: number[] } = {}) {
  let reloads = 0;
  let notices = 0;
  const changes = new SubscriptionChanges({
    reload: opts.reload ?? (() => { reloads++; return Promise.resolve(); }),
    followed: () => ({ devices: new Set(['dev-follows']), liveTrips: new Set(['trip-followed']) }),
    sendNotices: () => { notices++; },
    log: silentLogger,
    debounceMs: 20,
    targetsChanged: opts.targetsChanged ?? (() => Promise.resolve(false)),
    retryMs: opts.retryMs ?? [1000],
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
    t.changes.apply([{ op: 'delete', table: 'audience_route', row: { audience_id: 'a', route_id: 'r' } }]);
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
    t.changes.apply([upd('trip_instance_stop', { trip_instance_id: 'trip-followed', stop_sequence: 2 })]);
    await wait(50);
    assert.equal(t.reloads(), 1, 'the planned stops of a followed live trip');
    t.changes.close();
  });

  it('a device change reloads only with another push target or language (server#502)', async () => {
    const asked: (readonly string[])[] = [];
    let other = false;
    const t = setup({ targetsChanged: (ids) => { asked.push(ids); return Promise.resolve(other); } });
    t.changes.apply([upd('device', { id: 'dev-follows' }), upd('device', { id: 'dev-other' })]);
    t.changes.apply([upd('device', { id: 'dev-follows' })]);
    await wait(80);
    assert.deepEqual(asked, [['dev-follows']], 'looked up once, only devices with follows');
    assert.equal(t.reloads(), 0, 'an app start');
    other = true;
    t.changes.apply([upd('device', { id: 'dev-follows' })]);
    await wait(80);
    assert.equal(t.reloads(), 1, 'a phone that allowed notifications');
    t.changes.close();
  });

  it('a device change during a read is looked up too, and a failed lookup reads all follows', async () => {
    let asked = 0;
    const t = setup({ targetsChanged: () => { asked++; return Promise.reject(new Error('down')); } });
    t.changes.apply([upd('subscription', { id: 's' }), upd('device', { id: 'dev-follows' })]);
    await wait(100);
    assert.equal(asked, 1);
    assert.equal(t.reloads(), 2);
    t.changes.close();
    t.changes.apply([upd('device', { id: 'dev-follows' })]);
    await wait(50);
    assert.equal(asked, 1, 'nothing after close');
  });

  it('a push target that comes while the first follow of a device is read is not missed (server#502)', async () => {
    const devices = new Set<string>();
    const asked: (readonly string[])[] = [];
    let release = (): void => undefined;
    let reads = 0;
    const changes = new SubscriptionChanges({
      reload: () => { reads++; return reads > 1 ? Promise.resolve() : new Promise((r) => { release = () => { devices.add('new'); r(); }; }); },
      followed: () => ({ devices, liveTrips: new Set() }),
      targetsChanged: (ids) => { asked.push(ids); return Promise.resolve(true); },
      sendNotices: () => undefined, log: silentLogger, debounceMs: 20,
    });
    changes.apply([upd('subscription', { id: 's1', device_id: 'new' })]);
    await wait(40);
    changes.apply([upd('device', { id: 'new' }), upd('device', { id: 'follows-nothing' })]);
    release();
    await wait(80);
    assert.deepEqual(asked, [['new']]);
    assert.equal(reads, 2);
    changes.apply([upd('device', { id: 'follows-nothing' })]);
    await wait(40);
    assert.equal(asked.length, 1);
    changes.close();
  });

  it('a failed read is tried again after the backoff', async () => {
    let calls = 0;
    const t = setup({ retryMs: [40], reload: () => { calls++; return calls === 1 ? Promise.reject(new Error('down')) : Promise.resolve(); } });
    t.changes.request();
    await wait(35);
    assert.equal(calls, 1);
    await wait(80);
    assert.equal(calls, 2, 'tried again');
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
