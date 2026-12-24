import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { Outcome } from '../../src/export/publish.ts';
import { Publisher } from '../../src/export/publisher.ts';
import { silentLogger } from '../../src/log.ts';

const A = 'fd000000-0000-4000-8000-00000000000a';
const B = 'fd000000-0000-4000-8000-00000000000b';
const MIN = 60_000;

describe('Publisher', () => {
  let done: string[];
  let outcome: (id: string) => Outcome;
  let privateRoute: boolean;
  let listenFails: number;
  let change: (payload: string) => void;
  let connect: () => void;
  let publisher: Publisher;

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout'] });
    done = [];
    outcome = () => 'published';
    privateRoute = false;
    listenFails = 0;
    publisher = new Publisher({
      listen: (onChange, onConnect) => {
        if (listenFails-- > 0) return Promise.reject(new Error('no database'));
        change = onChange;
        connect = onConnect;
        onConnect();
        return Promise.resolve(() => { done.push('unlisten'); return Promise.resolve(); });
      },
      operators: () => Promise.resolve([A, B]),
      withdrawEnded: () => { done.push('withdraw'); return Promise.resolve(); },
      showsPrivateRoute: () => Promise.resolve(privateRoute),
      publish: (id) => {
        done.push(id.slice(-1));
        return new Promise((resolve) => { resolve(outcome(id)); });
      },
    }, { delayMs: 5 * MIN, retryMs: 30 * MIN, untilDaily: () => 24 * 60 * MIN }, silentLogger);
  });
  afterEach(async () => {
    await publisher.stop();
    mock.timers.reset();
  });
  const took = async (): Promise<string[]> => { await publisher.idle(); return done.splice(0); };
  const after = async (min: number): Promise<string[]> => { mock.timers.tick(min * MIN); return took(); };

  it('builds everything at the start and once a day', async () => {
    await publisher.start();
    assert.deepEqual(await took(), ['withdraw', 'a', 'b']);
    assert.deepEqual(await after(24 * 60 - 1), []);
    assert.deepEqual(await after(1), ['withdraw', 'a', 'b']);
    assert.deepEqual(await after(24 * 60), ['withdraw', 'a', 'b']);
  });

  it('builds one operator five minutes after its last change', async () => {
    await publisher.start();
    await took();
    change(A);
    assert.deepEqual(await took(), ['withdraw']);
    await after(4);
    change(A);
    change(A);
    await took();
    assert.deepEqual(await after(4), []);
    assert.deepEqual(await after(1), ['a']);
    assert.deepEqual(await after(60), []);
  });

  it('does not wait when a route is no longer public', async () => {
    await publisher.start();
    await took();
    privateRoute = true;
    change(B);
    assert.deepEqual(await took(), ['withdraw', 'b']);
  });

  it('builds every feed after a change for all or a lost connection, and ignores anything else', async () => {
    await publisher.start();
    await took();
    change('');
    connect();
    change('nonsense');
    assert.deepEqual(await took(), []);
    assert.deepEqual(await after(5), ['withdraw', 'a', 'b']);
  });

  it('tries again when our checks fail or a build throws, not when the timetable has errors', async () => {
    outcome = (id) => (id === A ? 'retry' : 'blocked');
    await publisher.start();
    assert.deepEqual(await took(), ['withdraw', 'a', 'b']);
    outcome = () => { throw new Error('storage down'); };
    assert.deepEqual(await after(30), ['a']);
    outcome = () => 'published';
    assert.deepEqual(await after(30), ['a']);
    assert.deepEqual(await after(60), []);
  });

  it('a failed build does not stop the next one, and all() says so', async () => {
    outcome = (id) => { if (id === A) throw new Error('storage down'); return 'published'; };
    assert.equal(await publisher.all(), false);
    assert.deepEqual(await took(), ['withdraw', 'a', 'b']);
  });

  it('listens again when the database is not there at the start', async () => {
    listenFails = 1;
    await publisher.start();
    assert.deepEqual(await took(), []);
    mock.timers.tick(MIN);
    await new Promise((r) => { setImmediate(r); });
    assert.deepEqual(await took(), ['withdraw', 'a', 'b']);
  });

  it('starts nothing after stop', async () => {
    await publisher.start();
    await took();
    change(A);
    await publisher.stop();
    done.length = 0;
    change(B);
    assert.deepEqual(await after(24 * 60), []);
  });
});
