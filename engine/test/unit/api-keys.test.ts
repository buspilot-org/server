/** The keys of the public API in memory (server#452): look-up, end, age of the list, reload, counted requests. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import type { ApiKey, ApiKeyRequests, ApiKeyStore, ApiNames } from '../../src/api/keys.ts';
import { ApiKeys } from '../../src/api/keys.ts';
import type { LogFields, Logger } from '../../src/log.ts';
import { FakeClock } from '../replay/harness.ts';
import { atEveryStep } from '../replay/steps.ts';

const text = (n: number): string => `bpk_0000000${String(n)}_${String(n).repeat(48)}`;
const row = (n: number, over: Partial<ApiKey> = {}): ApiKey => ({
  id: `key-${String(n)}`, operatorId: 'op', hash: createHash('sha256').update(text(n)).digest('hex'),
  permissions: ['trips:read'], allRoutes: true, routeIds: [], expiresAt: null, planAllows: true, ...over,
});

class MemoryStore implements ApiKeyStore {
  keys: ApiKey[] = [];
  fail = 0;
  names: ApiNames = { vehicles: new Map(), gtfsRoutes: new Map() };
  failNames = false;
  /** Holds a read of the names back until it resolves. */
  holdNames: Promise<void> | null = null;
  loads = 0;
  written: (readonly ApiKeyRequests[])[] = [];
  failWrites = false;
  failListen = false;
  /** Holds a read back until it resolves. */
  hold: Promise<void> | null = null;
  notify: () => void = () => undefined;
  unlistened = 0;
  async apiKeysInUse(): Promise<ApiKey[]> {
    this.loads++;
    const keys = [...this.keys];
    if (this.fail > 0) { this.fail--; throw new Error('down'); }
    await this.hold;
    return keys;
  }
  async apiNames(): Promise<ApiNames> {
    if (this.failNames) throw new Error('names down');
    const names = this.names;
    await this.holdNames;
    return names;
  }
  addApiKeyRequests(counts: readonly ApiKeyRequests[]): Promise<void> {
    if (this.failWrites) return Promise.reject(new Error('down'));
    this.written.push(counts);
    return Promise.resolve();
  }
  listenApiKeys(onChange: () => void): Promise<() => Promise<void>> {
    if (this.failListen) return Promise.reject(new Error('no LISTEN'));
    this.notify = onChange;
    return Promise.resolve(() => { this.unlistened++; return Promise.resolve(); });
  }
}

const START = new Date('2026-12-25T00:00:00Z');
const at = (s: number): Date => new Date(START.getTime() + s * 1000);

function setup(retryMs = 5): { store: MemoryStore; clock: FakeClock; keys: ApiKeys; logged: string[] } {
  const store = new MemoryStore();
  const clock = new FakeClock(START);
  const logged: string[] = [];
  const write = (msg: string, fields?: LogFields): void => { logged.push(JSON.stringify([msg, fields])); };
  const log: Logger = { debug: write, info: write, warn: write, error: write };
  return { store, clock, logged, keys: new ApiKeys({ store, log, now: () => clock.now(), maxAgeS: 300, debounceMs: 5, retryMs }) };
}

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(done(), 'did not happen in time');
}

describe('keys of the public API in memory (server#452)', () => {
  it('finds a key by its whole text only', async () => {
    const { store, keys } = setup();
    store.keys = [row(1)];
    await keys.reload();
    assert.equal(keys.find(text(1))?.id, 'key-1');
    for (const wrong of [text(2), text(1).slice(0, -1), `${text(1)}1`, text(1).toUpperCase(), text(1).slice(0, 12), store.keys[0]?.hash ?? '', '', ' ']) {
      assert.equal(keys.find(wrong), undefined, wrong);
    }
  });

  it('compares the end with the clock each time, without a new read', async () => {
    const { store, clock, keys } = setup();
    store.keys = [row(1, { expiresAt: at(10) })];
    await keys.reload();
    clock.set(at(9.999));
    assert.ok(keys.find(text(1)));
    clock.set(at(10));
    assert.equal(keys.find(text(1)), undefined);
    assert.equal(store.loads, 1);
  });

  it('is not fresh before the first read, nor when the last good one is too old', async () => {
    const { store, clock, keys } = setup();
    assert.equal(keys.fresh, false);
    store.fail = 1;
    await assert.rejects(keys.reload());
    assert.equal(keys.loaded, false);
    await keys.reload();
    clock.set(at(300));
    assert.equal(keys.fresh, true);
    store.fail = 1;
    await assert.rejects(keys.reload());
    clock.set(at(301));
    assert.equal(keys.fresh, false, 'a failed read does not count');
    await keys.reload();
    assert.equal(keys.fresh, true);
  });

  it('the age counts from the start of the read', async () => {
    const { store, clock, keys } = setup();
    let release = (): void => undefined;
    store.hold = new Promise((r) => { release = r; });
    const reading = keys.reload();
    clock.set(at(301));
    release();
    await reading;
    assert.equal(keys.fresh, false);
  });

  it('a change is read soon; one that comes during a read is read after it', async () => {
    const { store, keys } = setup();
    store.keys = [row(1), row(2)];
    await keys.refresh();
    assert.equal(keys.listening, true);
    let release = (): void => undefined;
    store.hold = new Promise((r) => { release = r; });
    store.keys = [row(1)];
    store.notify();
    await until(() => store.loads === 2);
    store.keys = [];
    store.notify();
    await new Promise((r) => setTimeout(r, 20));
    release();
    await until(() => store.loads === 3 && keys.find(text(1)) === undefined);
    assert.equal(keys.find(text(2)), undefined);
    await keys.close();
  });

  it('a failed read after a change is tried again soon', async () => {
    const { store, keys, logged } = setup();
    store.keys = [row(1)];
    await keys.refresh();
    store.keys = [];
    store.fail = 2;
    store.notify();
    await until(() => keys.find(text(1)) === undefined);
    assert.equal(store.loads, 4);
    assert.equal(logged.length, 2);
    await keys.close();
  });

  it('a failed first or regular read is tried again soon, also without LISTEN', async () => {
    const { store, keys } = setup();
    store.keys = [row(1)];
    store.failListen = true;
    store.fail = 2;
    await assert.rejects(keys.refresh());
    assert.equal(keys.fresh, false);
    await until(() => keys.fresh);
    assert.equal(store.loads, 3);
    await keys.close();
  });

  it('a change does not wait for a retry that is planned for later', async () => {
    const { store, keys } = setup(60_000);
    store.keys = [row(1)];
    await keys.refresh();
    store.fail = 1;
    await assert.rejects(keys.refresh());
    store.keys = [];
    store.notify();
    await until(() => keys.find(text(1)) === undefined);
    await keys.close();
  });

  it('reads the names after the keys (server#453); when that fails, a key that was ended is gone all the same and the last names stay', async () => {
    const { store, keys, logged } = setup(60_000);
    store.keys = [row(1), row(2)];
    const names = store.names = { vehicles: new Map([['bus', { id: 'api-bus', name: 'Bus 1' }]]), gtfsRoutes: new Map([['r', 'R1']]) };
    assert.equal(keys.names.vehicles.size, 0);
    await keys.refresh();
    await until(() => keys.names === names);
    store.keys = [row(2)];
    store.names = { vehicles: new Map(), gtfsRoutes: new Map() };
    store.failNames = true;
    await keys.refresh();
    await until(() => logged.some((l) => l.includes('names down')));
    assert.equal(keys.find(text(1)), undefined);
    assert.equal(keys.find(text(2))?.id, 'key-2');
    assert.equal(keys.names, names);
    store.failNames = false;
    store.notify();
    await until(() => keys.names === store.names);
    await keys.close();
  });

  it('a read of the names that hangs: keys are still read, an ended one is refused, and the newest names come once it is over', async () => {
    const { store, clock, keys } = setup();
    store.keys = [row(1), row(2)];
    let release: () => void = () => undefined;
    store.holdNames = new Promise((r) => { release = r; });
    await keys.refresh();
    store.keys = [row(2)];
    store.notify();
    await until(() => keys.find(text(1)) === undefined);
    clock.set(at(299));
    await keys.refresh();
    clock.set(at(598));
    assert.ok(keys.fresh);
    assert.equal(keys.names.vehicles.size, 0);
    store.names = { vehicles: new Map([['bus', { id: 'api-bus', name: 'Bus 1' }]]), gtfsRoutes: new Map() };
    release();
    await until(() => keys.names === store.names);
    await keys.close();
  });

  it('without LISTEN it still reads, and tries LISTEN again with the next refresh', async () => {
    const { store, keys } = setup();
    store.keys = [row(1)];
    store.failListen = true;
    await keys.refresh();
    assert.ok(keys.find(text(1)));
    assert.equal(keys.listening, false);
    store.failListen = false;
    await keys.refresh();
    assert.equal(keys.listening, true);
    await keys.close();
    assert.equal(store.unlistened, 1);
    const { loads } = store;
    store.notify();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.loads, loads, 'closed: no more reads');
  });

  it('writes the counted requests together, keeps them when the write fails, and never logs a key', async () => {
    const { store, keys, logged } = setup();
    const [a, b] = [row(1), row(2)];
    await keys.flush();
    assert.deepEqual(store.written, []);
    keys.count(a); keys.count(a); keys.count(b);
    store.failWrites = true;
    await keys.flush();
    keys.count(b);
    store.failWrites = false;
    await Promise.all([keys.flush(), keys.flush()]);
    assert.deepEqual(store.written, [[{ key: 'key-1', requests: 2 }, { key: 'key-2', requests: 2 }]]);
    assert.ok(logged.length > 0 && !logged.join().includes('bpk_'));
  });
});

describe('a reload of the keys that is asked for during another', () => {
  it('is never lost, at whatever moment it comes', async () => {
    const { store, keys } = setup();
    await atEveryStep({
      start: () => keys.reload(),
      ask: async (steps) => {
        const n = steps % 2 + 1;
        store.keys = [row(n)];
        await keys.reload();
        assert.ok(keys.find(text(n)), `after ${String(steps)} steps`);
      },
    });
  });
});
