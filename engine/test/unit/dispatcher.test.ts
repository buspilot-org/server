import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AlertDispatcher, Limiter, defaultAlertConfig } from '../../src/alerts/dispatcher.ts';
import type { TripUpdate } from '../../src/alerts/types.ts';
import { buildCache, progressFromRow } from '../../src/core/cache.ts';
import type { StopState } from '../../src/core/types.ts';
import { silentLogger } from '../../src/log.ts';
import { FakeClock, FakeSender, Scenario, subscription } from '../replay/harness.ts';
import { exampleRoute } from '../replay/routes.ts';

const unavailable = { ok: false as const, code: 'UNAVAILABLE', retryable: true, invalidTarget: false };

/** A dispatcher whose retries wait until the test releases them. */
async function setup() {
  const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: '2026-11-24', start: '07:30' }]));
  const cache = buildCache(await s.store.loadSnapshot());
  const entry = cache.instances.get('T1');
  assert.ok(entry);
  const clock = new FakeClock(new Date('2026-11-24T07:35:00+09:00'));
  const sender = new FakeSender(clock);
  const releases: (() => void)[] = [];
  s.store.subscriptions = [subscription('A', 4)];
  const d = new AlertDispatcher({
    store: s.store, sender, clock, log: silentLogger, config: { ...defaultAlertConfig, staleAfterS: 120 },
    sleep: () => new Promise((resolve) => releases.push(resolve)),
  });
  await d.reloadSubscriptions();
  const update = (state: StopState, eta: Date | null): TripUpdate => {
    const progress = { ...progressFromRow(entry.row, entry.instance), status: 'active' as const };
    progress.stops = progress.stops.map((x) => (x.sequence === 4 ? { ...x, state } : x));
    return { instance: entry.instance, progress, etas: eta ? new Map([[4, eta]]) : new Map(), fixAt: clock.now() };
  };
  /** Lets the dispatcher reach its next wait. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { s, d, clock, sender, releases, update, settle };
}

describe('alert dispatcher: retries', () => {
  it('an approaching alert still failing when the bus arrives becomes "the bus is at your stop"', async () => {
    const { s, d, clock, sender, releases, update, settle } = await setup();
    sender.script = [unavailable];
    d.tripUpdated(update('upcoming', new Date(clock.now().getTime() + 240_000)));
    await settle();
    assert.equal(releases.length, 1, 'waiting to retry');
    d.tripUpdated(update('arrived', null));
    releases.shift()?.();
    await d.idle();
    assert.deepEqual(sender.kinds(), ['arrived@4']);
    assert.deepEqual(s.store.deliveries.map((x) => `${x.kind}:${x.result}`), ['approaching:sent']);
  });

  it('a retry after the bus left the stop is dropped (expired)', async () => {
    const { s, d, clock, sender, releases, update, settle } = await setup();
    sender.script = [unavailable];
    d.tripUpdated(update('upcoming', new Date(clock.now().getTime() + 240_000)));
    await settle();
    d.tripUpdated(update('departed', null));
    releases.shift()?.();
    await d.idle();
    assert.deepEqual(sender.kinds(), []);
    assert.deepEqual(s.store.deliveries.map((x) => x.result), ['expired']);
    assert.equal(d.metrics.alertsExpired, 1);
  });

  it('a retry after the subscription was muted is dropped', async () => {
    const { s, d, clock, sender, releases, update, settle } = await setup();
    sender.script = [unavailable];
    d.tripUpdated(update('upcoming', new Date(clock.now().getTime() + 240_000)));
    await settle();
    s.store.subscriptions = [subscription('A', 4, { mutedUntil: new Date(clock.now().getTime() + 3600_000) })];
    await d.reloadSubscriptions();
    releases.shift()?.();
    await d.idle();
    assert.deepEqual(sender.kinds(), []);
    assert.deepEqual(s.store.deliveries.map((x) => x.result), ['expired']);
  });

  it('a retry with a new push target (re-registered meanwhile) uses it', async () => {
    const { s, d, clock, sender, releases, update, settle } = await setup();
    sender.script = [unavailable];
    d.tripUpdated(update('upcoming', new Date(clock.now().getTime() + 240_000)));
    await settle();
    s.store.subscriptions = [subscription('A', 4, { pushToken: 'fid-new' })];
    await d.reloadSubscriptions();
    releases.shift()?.();
    await d.idle();
    assert.deepEqual(sender.sent.map((m) => m.target), ['fid-new']);
  });

  it('evaluating again while a claim is in flight does not claim twice', async () => {
    const { s, d, clock, sender, update } = await setup();
    const u = update('upcoming', new Date(clock.now().getTime() + 240_000));
    d.tripUpdated(u);
    d.tripUpdated(u);
    await d.idle();
    assert.equal(sender.attempts.length, 1);
    assert.equal(s.store.deliveries.length, 1);
  });
});

describe('alert dispatcher: runs of a trip instance (server#9)', () => {
  it('a new run is alerted again; a retry of the released run is dropped', async () => {
    const { s, d, clock, sender, releases, update, settle } = await setup();
    // Runs matter for live trips: a scheduled trip's alerts are also keyed by
    // trip and service date (one run). Its row as a live trip's, without a timetable trip.
    const row = s.store.rows.instances.find((x) => x.id === 'T1');
    assert.ok(row);
    row.tripId = null;
    sender.script = [unavailable];
    const eta = new Date(clock.now().getTime() + 240_000);
    d.tripUpdated(update('upcoming', eta));
    await settle();
    assert.equal(releases.length, 1, 'run 0 waiting to retry');
    // Released and started again: run 1.
    const again = update('upcoming', eta);
    d.tripUpdated({ ...again, progress: { ...again.progress, run: 1 } });
    d.tripUpdated({ ...again, progress: { ...again.progress, run: 1 } });
    await settle();
    releases.shift()?.();
    await d.idle();
    assert.deepEqual(sender.kinds(), ['approaching@4'], 'run 1 sent once; run 0 not after its release');
    assert.deepEqual(s.store.deliveries.map((x) => `${x.run ?? 0}:${x.kind}:${x.result}`), ['0:approaching:expired', '1:approaching:sent']);
  });
});

describe('send limiter', () => {
  it('never runs more than n tasks at once, in order', async () => {
    const limiter = new Limiter(2);
    let running = 0;
    let max = 0;
    const order: number[] = [];
    const task = (i: number) => limiter.run(async () => {
      running++;
      max = Math.max(max, running);
      order.push(i);
      await new Promise((r) => setImmediate(r));
      running--;
    });
    const all = Array.from({ length: 10 }, (_, i) => task(i));
    // A task started while the others finish must still wait its turn.
    await new Promise((r) => setImmediate(r));
    all.push(task(10));
    await Promise.all(all);
    assert.equal(max, 2);
    assert.deepEqual(order, Array.from({ length: 11 }, (_, i) => i));
  });
});

describe('alert dispatcher: what the change log watches (server#243)', () => {
  it('knows the devices with follows and the live trips followed', async () => {
    const { s, d } = await setup();
    const sub = s.store.subscriptions[0];
    assert.ok(sub);
    assert.equal(d.followedNow().devices.has(sub.deviceId), true);
    assert.equal(d.followedNow().devices.has('other'), false);
    assert.deepEqual([...d.followedNow().liveTrips], [], 'no live_trip follow');
    s.store.subscriptions = [...s.store.subscriptions, { ...sub, id: 'live-follow', scope: 'live_trip', tripInstanceId: 'LT1', stopSequence: 2 }];
    await d.reloadSubscriptions();
    assert.deepEqual([...d.followedNow().liveTrips], ['LT1']);
  });

  it('knows whether a device has another push target or language than loaded (server#502)', async () => {
    const { s, d } = await setup();
    const sub = s.store.subscriptions[0];
    assert.ok(sub);
    // As a rider who has not allowed notifications yet: the follow is not loaded, the device is known.
    s.store.subscriptions = [{ ...sub, pushToken: '' }];
    await d.reloadSubscriptions();
    assert.equal(d.metrics.subscriptions, 0);
    assert.equal(await d.targetsChanged([sub.deviceId]), false, 'only the app started');
    s.store.subscriptions = [{ ...sub, pushToken: 'allowed-now' }];
    assert.equal(await d.targetsChanged(['other']), false);
    assert.equal(await d.targetsChanged([sub.deviceId]), true);
    await d.reloadSubscriptions();
    assert.equal(d.metrics.subscriptions, 1);
    assert.equal(await d.targetsChanged([sub.deviceId]), false);
    s.store.subscriptions = [{ ...sub, pushToken: 'allowed-now', language: 'xx' }];
    assert.equal(await d.targetsChanged([sub.deviceId]), true, 'another language');
  });
});

describe('alert dispatcher: overlapping subscription reads (server#243, server#324)', () => {
  it('reads one at a time; a call during a read gets one more read after it', async () => {
    const { s, d } = await setup();
    const sub = s.store.subscriptions[0];
    assert.ok(sub);
    const real = s.store.loadSubscriptions.bind(s.store);
    let release!: () => void;
    const slow = new Promise<void>((r) => { release = r; });
    let n = 0;
    let running = 0;
    let most = 0;
    s.store.loadSubscriptions = async (opts) => {
      n++;
      running++;
      most = Math.max(most, running);
      const snapshot = await real(opts);
      if (n === 1) await slow;
      running--;
      return snapshot;
    };
    const older = d.reloadSubscriptions();
    // The follow is ended meanwhile: the first read may have missed that.
    s.store.subscriptions = [];
    const newer = d.reloadSubscriptions();
    release();
    await Promise.all([older, newer]);
    assert.equal(n, 2, 'one more read after the running one');
    assert.equal(most, 1, 'never two reads at once');
    assert.equal(d.metrics.subscriptions, 0, 'the read after the change counts');
  });
});
