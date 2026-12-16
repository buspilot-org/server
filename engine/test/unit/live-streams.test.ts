/** SSE stream lifecycle with a fake stream (no HTTP): slow clients are dropped. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { SSEStreamingApi } from 'hono/streaming';
import type { LiveHub } from '../../src/live/hub.ts';
import { defaultStreamLimits, runStream, StreamRegistry } from '../../src/live/streams.ts';
import { silentLogger } from '../../src/log.ts';

/** A stream whose client never reads: every write stays pending. */
function stalledStream(): SSEStreamingApi & { writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    aborted: false,
    write: (text: string) => {
      writes.push(text);
      return new Promise(() => undefined);
    },
    onAbort: () => undefined,
  } as unknown as SSEStreamingApi & { writes: string[] };
}

const hub = { onChange: () => () => undefined } as unknown as LiveHub;

describe('live streams', () => {
  it('drops a client that does not read (socket destroyed, slot freed)', async () => {
    const registry = new StreamRegistry({ ...defaultStreamLimits, writeTimeoutS: 1 });
    const slot = registry.reserve('user', '203.0.113.7');
    assert.ok(slot);
    assert.equal(registry.size, 1);
    let dropped = 0;
    const stream = stalledStream();
    await runStream(stream, {
      event: 'route', build: () => ({ view: {} }), relevant: () => false, expiresAt: Date.now() + 3600_000, drop: () => { dropped++; },
    }, { view: { a: 1 } }, hub, slot, registry.limits, silentLogger);
    assert.equal(dropped, 1);
    assert.equal(registry.size, 0);
    assert.deepEqual(stream.writes, ['retry: 5000\n\n'], 'nothing more is written to a stalled client');
    // The per-IP count was released too.
    for (let i = 0; i < defaultStreamLimits.maxPerIp; i++) assert.ok(registry.reserve(`u${String(i)}`, '203.0.113.7'));
  });

  it('at the per-user limit, pings the user\'s streams and takes the slot of one the client closed (server#292)', async () => {
    const registry = new StreamRegistry({ ...defaultStreamLimits, probeWaitMs: 200 });
    /** A connected stream; `dead`: the client has gone, noticed at the next write (as behind a proxy). */
    const open = (dead: boolean) => {
      const slot = registry.reserve('user');
      assert.ok(slot);
      let onAbort = (): void => undefined;
      let writes = 0;
      const stream = {
        get aborted() { return false; },
        write: () => {
          writes++;
          // retry: and the first message went out while the client was there.
          if (dead && writes > 2) onAbort();
          return Promise.resolve();
        },
        onAbort: (f: () => void) => { onAbort = f; },
      } as unknown as SSEStreamingApi;
      void runStream(stream, {
        event: 'route', build: () => ({ view: {} }), relevant: () => false, expiresAt: Date.now() + 3600_000, drop: () => undefined,
      }, { view: { a: 1 } }, hub, slot, registry.limits, silentLogger);
    };
    for (let i = 0; i < defaultStreamLimits.maxPerUser; i++) open(i === 1);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(registry.reserve('user'), null, 'the plain reserve still refuses');
    const t0 = Date.now();
    const slot = await registry.reserveProbing('user');
    assert.ok(slot, 'the dead stream was noticed and its slot taken');
    assert.ok(Date.now() - t0 < 150, 'without waiting the whole probe time');
    // The new stream runs in that slot.
    slot.release();
    open(false);
    await new Promise((r) => setTimeout(r, 10));
    // All four live now: once that probe is over, the next one waits a whole probe time and is refused.
    await new Promise((r) => setTimeout(r, 250));
    const t1 = Date.now();
    assert.equal(await registry.reserveProbing('user'), null);
    assert.ok(Date.now() - t1 >= 190);
    // Another user is not held up.
    assert.ok(await registry.reserveProbing('other'));
    await registry.closeAll(100);
  });

  it('concurrent requests at the limit share one probe; only setup slots: refused at once', async () => {
    const registry = new StreamRegistry({ ...defaultStreamLimits, probeWaitMs: 200 });
    let pings = 0;
    const ends: (() => void)[] = [];
    for (let i = 0; i < defaultStreamLimits.maxPerUser; i++) {
      const slot = registry.reserve('user');
      assert.ok(slot);
      let resolve!: () => void;
      const done = new Promise<void>((r) => { resolve = r; });
      slot.register({ end: () => undefined, ping: () => { pings++; }, done });
      ends.push(() => { slot.release(); resolve(); });
    }
    const t0 = Date.now();
    const waiting = [registry.reserveProbing('user'), registry.reserveProbing('user'), registry.reserveProbing('user')];
    assert.equal(pings, defaultStreamLimits.maxPerUser, 'pinged once, not once per request');
    // Two streams turn out dead, one after the other.
    ends[0]?.();
    await new Promise((r) => setTimeout(r, 20));
    ends[1]?.();
    const got = await Promise.all(waiting);
    assert.equal(got.filter(Boolean).length, 2, 'both freed slots are taken');
    assert.ok(Date.now() - t0 >= 190, 'the third waited the probe time');
    assert.deepEqual(registry.metrics.refused, { user: 1, ip: 0, total: 0 }, 'one answer counted as refused');

    // Slots still being set up are no dead streams: no wait.
    const fresh = new StreamRegistry({ ...defaultStreamLimits, probeWaitMs: 5000 });
    for (let i = 0; i < defaultStreamLimits.maxPerUser; i++) assert.ok(fresh.reserve('u2'));
    const t1 = Date.now();
    assert.equal(await fresh.reserveProbing('u2'), null);
    assert.ok(Date.now() - t1 < 100);
  });

  it('soft limits: above the warn level only logged; refusals counted by limit and logged once per report (server#294)', () => {
    const lines: { msg: string; fields: Record<string, unknown> }[] = [];
    const log = { ...silentLogger, warn: (msg: string, fields?: Record<string, unknown>) => { lines.push({ msg, fields: fields ?? {} }); } };
    const registry = new StreamRegistry({ ...defaultStreamLimits, warnPerUser: 2, maxPerUser: 3, maxPerIp: 4, maxTotal: 5 }, log, 3600_000);
    registry.report();
    assert.equal(lines.length, 0, 'nothing to report');
    for (let i = 0; i < 3; i++) assert.ok(registry.reserve('a', '203.0.113.7'), 'up to the hard limit');
    assert.equal(registry.reserve('a', '203.0.113.7'), null, 'refused per user');
    assert.ok(registry.reserve('b', '203.0.113.7'));
    assert.equal(registry.reserve('c', '203.0.113.7'), null, 'refused per IP');
    assert.ok(registry.reserve('d', '198.51.100.1'));
    assert.equal(registry.reserve('e', '198.51.100.2'), null, 'refused in all');
    assert.deepEqual(registry.metrics.refused, { user: 1, ip: 1, total: 1 });
    assert.equal(registry.metrics.opened, 5);
    registry.report();
    assert.equal(lines.length, 1);
    assert.deepEqual(lines[0]?.fields, { refusedPerUser: 1, refusedPerIp: 1, refusedTotal: 1, overWarnPerUser: 1, peak: 5, maxTotal: 5 });
    assert.ok(!JSON.stringify(lines).includes('203.0.113.7'), 'no IPs or user ids in the log');
    // Still near the total: reported again, counts start over.
    registry.report();
    assert.deepEqual(lines[1]?.fields, { refusedPerUser: 0, refusedPerIp: 0, refusedTotal: 0, overWarnPerUser: 0, peak: 5, maxTotal: 5 });
  });

  it('at shutdown, a client that does not take the end message is dropped', async () => {
    const registry = new StreamRegistry(defaultStreamLimits);
    const slot = registry.reserve('user');
    assert.ok(slot);
    let dropped = 0;
    let wrote = 0;
    const stream = {
      aborted: false,
      // The first writes go through; then the client stops reading.
      write: () => (++wrote <= 2 ? Promise.resolve() : new Promise(() => undefined)),
      onAbort: () => undefined,
    } as unknown as SSEStreamingApi;
    const running = runStream(stream, {
      event: 'route', build: () => ({ view: {} }), relevant: () => false, expiresAt: Date.now() + 3600_000, drop: () => { dropped++; },
    }, { view: { a: 1 } }, hub, slot, registry.limits, silentLogger);
    await new Promise((r) => setTimeout(r, 10));
    await registry.closeAll(3000);
    await running;
    assert.equal(dropped, 1);
    assert.equal(registry.size, 0);
  });
});

describe('per-IP keys', () => {
  it('counts IPv6 per /64 and IPv4 per address', async () => {
    const { ipKey } = await import('../../src/live/streams.ts');
    assert.equal(ipKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
    assert.equal(ipKey('2001:DB8:1:2:bbbb:cccc:dddd:eeee'), '2001:db8:1:2::/64');
    assert.equal(ipKey('2001:db8::1'), '2001:db8:0:0::/64');
    assert.equal(ipKey('203.0.113.7'), '203.0.113.7');
  });
});

describe('route streams send changed trips only (server#224)', () => {
  /** A reading client, a hub whose changes the test fires, and the content build() returns. */
  function setup() {
    const writes: string[] = [];
    let listener: ((c: unknown) => void) | null = null;
    const changeHub = {
      onChange: (fn: (c: unknown) => void) => { listener = fn; return () => { listener = null; }; },
    } as unknown as LiveHub;
    let abort: (() => void) | null = null;
    const stream = {
      aborted: false,
      write: (text: string) => { writes.push(text); return Promise.resolve(); },
      onAbort: (fn: () => void) => { abort = fn; },
    } as unknown as SSEStreamingApi;
    const state = { content: {} as object };
    const registry = new StreamRegistry({ ...defaultStreamLimits, minIntervalMs: 0 });
    const slot = registry.reserve('user');
    assert.ok(slot);
    const messages = (): Record<string, unknown>[] => writes
      .filter((w) => w.startsWith('event: route'))
      .map((w) => JSON.parse(w.slice(w.indexOf('data: ') + 6)) as Record<string, unknown>);
    const fire = async (content: object): Promise<void> => {
      state.content = content;
      listener?.({});
      await new Promise((r) => setTimeout(r, 5));
    };
    const start = (first: object): Promise<void> => {
      state.content = first;
      return runStream(stream, {
        event: 'route', tripsOnly: true, build: () => ({ view: state.content }), relevant: () => true,
        expiresAt: Date.now() + 3600_000, drop: () => undefined,
      }, { view: first }, changeHub, slot, registry.limits, silentLogger);
    };
    return { messages, fire, start, stop: () => { abort?.(); } };
  }

  const view = (at: string, access: string, trips: object[]) => ({ v: 1, generatedAt: at, route: { id: 'r' }, access, trips });
  const trip = (id: string, eta: string) => ({ id, stops: [{ sequence: 1, eta }] });

  it('first the whole view, then only changed and removed trips, nothing when only the time changed', async () => {
    const t = setup();
    const running = t.start(view('t0', 'map', [trip('a', '10:00'), trip('b', '11:00'), trip('c', '12:00')]));
    await new Promise((r) => setTimeout(r, 5));
    await t.fire(view('t1', 'map', [trip('a', '10:00'), trip('b', '11:00'), trip('c', '12:00')]));
    await t.fire(view('t2', 'map', [trip('a', '10:00'), trip('b', '11:02'), trip('c', '12:00')]));
    await t.fire(view('t3', 'map', [trip('a', '10:00'), trip('b', '11:02'), trip('d', '13:00')]));
    t.stop();
    await running;
    const m = t.messages();
    assert.equal(m.length, 3, 'an unchanged view (only generatedAt) sends nothing');
    const [m0, m1, m2] = m as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
    assert.deepEqual((m0.trips as { id: string }[]).map((x) => x.id), ['a', 'b', 'c']);
    assert.equal(m0.partial, undefined);
    assert.equal(m1.partial, true);
    assert.deepEqual(m1.trips, [trip('b', '11:02')]);
    assert.equal(m1.removed, undefined);
    assert.equal(m1.generatedAt, 't2');
    assert.deepEqual(m1.route, { id: 'r' }, 'the route part comes with every message');
    assert.deepEqual(m2.trips, [trip('d', '13:00')]);
    assert.deepEqual(m2.removed, ['c']);
  });

  it('a trip that leaves the view and comes back is sent again', async () => {
    const t = setup();
    const running = t.start(view('t0', 'map', [trip('a', '10:00'), trip('b', '11:00')]));
    await new Promise((r) => setTimeout(r, 5));
    await t.fire(view('t1', 'map', [trip('a', '10:00')]));
    await t.fire(view('t2', 'map', [trip('a', '10:00'), trip('b', '11:00')]));
    t.stop();
    await running;
    const m = t.messages();
    assert.equal(m.length, 3);
    const [, m1, m2] = m as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
    assert.deepEqual(m1.trips, []);
    assert.deepEqual(m1.removed, ['b']);
    assert.deepEqual(m2.trips, [trip('b', '11:00')]);
    assert.equal(m2.removed, undefined);
  });

  it('sends the whole view again when the route part changes (e.g. access)', async () => {
    const t = setup();
    const running = t.start(view('t0', 'map', [trip('a', '10:00'), trip('b', '11:00')]));
    await new Promise((r) => setTimeout(r, 5));
    await t.fire(view('t1', 'arrival_times', [trip('a', '10:00'), trip('b', '11:00')]));
    t.stop();
    await running;
    const m = t.messages();
    assert.equal(m.length, 2);
    const m1 = m[1] as Record<string, unknown>;
    assert.equal(m1.partial, undefined);
    assert.equal(m1.access, 'arrival_times');
    assert.deepEqual((m1.trips as { id: string }[]).map((x) => x.id), ['a', 'b']);
  });
});
