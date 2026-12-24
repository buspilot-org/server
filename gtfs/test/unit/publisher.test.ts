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
  let gone: string[];
  let removalFails: boolean;
  let hang: number;
  let listenFails: number;
  let change: (payload: string) => void;
  let connect: () => void;
  let publisher: Publisher;
  let looks: number;
  let lookHangs = false;
  let unbuilt: string[] = [];
  let building = true;

  const setUp = (): void => {
    looks = 0;
    done = [];
    outcome = () => 'published';
    gone = [];
    removalFails = false;
    hang = 0;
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
      unbuilt: () => Promise.resolve(unbuilt),
      removeWithdrawn: () => {
        looks++;
        if (lookHangs) return new Promise(() => undefined);
        const rebuild = gone;
        gone = [];
        if (rebuild.length > 0) done.push('removed');
        const answer = { rebuild, failed: removalFails };
        return hang === 0 ? Promise.resolve(answer) : new Promise((resolve) => { setTimeout(() => { resolve(answer); }, hang * MIN); });
      },
      publish: (id) => {
        done.push(id.slice(-1));
        return new Promise((resolve) => { resolve(outcome(id)); });
      },
    }, { delayMs: 5 * MIN, maxDelayMs: 30 * MIN, retryMs: 10 * MIN, lookMs: MIN, lookTimeoutMs: 0.75 * MIN, untilDaily: () => 24 * 60 * MIN }, silentLogger, building);
  };
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    building = true;
    lookHangs = false;
    unbuilt = [];
    setUp();
  });
  afterEach(async () => {
    await publisher.stop();
    mock.timers.reset();
  });
  const took = async (): Promise<string[]> => { await publisher.idle(); return done.splice(0); };
  const after = async (min: number): Promise<string[]> => { mock.timers.tick(min * MIN); return took(); };

  it('builds everything at the start and once a day', async () => {
    await publisher.start();
    assert.deepEqual(await took(), ['a', 'b']);
    assert.deepEqual(await after(24 * 60 - 1), []);
    assert.deepEqual(await after(1), ['a', 'b']);
    assert.deepEqual(await after(24 * 60), ['a', 'b']);
  });

  it('builds one operator five minutes after its last change', async () => {
    await publisher.start();
    await took();
    change(A);
    await after(4);
    change(A);
    change(A);
    await took();
    assert.deepEqual(await after(4), []);
    assert.deepEqual(await after(1), ['a']);
    assert.deepEqual(await after(60), []);
  });

  it('does not wait with a file that must go, each time', async () => {
    await publisher.start();
    await took();
    for (let i = 0; i < 2; i++) {
      gone = [B];
      change(B);
      assert.deepEqual(await took(), ['removed', 'b']);
    }
  });

  it('nor behind the feeds that are still to be built', async () => {
    let once = true;
    outcome = (id) => { if (id === A && once) { gone = [A]; once = false; } return 'published'; };
    await publisher.start();
    assert.deepEqual(await took(), ['a', 'removed', 'b', 'a']);
  });

  it('tries a failed removal again', async () => {
    await publisher.start();
    await took();
    removalFails = true;
    change(A);
    await took();
    removalFails = false;
    gone = [B];
    assert.deepEqual(await after(1), ['removed', 'b']);
  });

  it('looks every minute, also when no notification arrives', async () => {
    await publisher.start();
    await took();
    gone = [B];
    assert.deepEqual(await after(1), ['removed', 'b']);
    looks = 0;
    for (let i = 0; i < 10; i++) await after(1);
    assert.equal(looks, 10);
  });

  it('removes while a build is running', async () => {
    let finish = (): void => undefined;
    await publisher.start();
    await took();
    outcome = () => 'published';
    const steps = (publisher as unknown as { steps: { publish: (id: string) => Promise<Outcome> } }).steps;
    const publish = steps.publish;
    steps.publish = (id) => new Promise((resolve) => { done.push(id.slice(-1)); finish = () => { resolve('published'); }; });
    mock.timers.tick(MIN);
    change(A);
    mock.timers.tick(5 * MIN);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.deepEqual(done.splice(0), ['a']);
    gone = [B];
    change(B);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.deepEqual(done.splice(0), ['removed']);
    steps.publish = publish;
    finish();
    assert.deepEqual(await took(), ['b']);
  });

  it('a removed feed is built also when the look that removed it gave no answer', async () => {
    await publisher.start();
    await took();
    lookHangs = true;
    mock.timers.tick(MIN);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    lookHangs = false;
    unbuilt = [B];
    mock.timers.tick(0.75 * MIN);
    await after(1);
    unbuilt = [];
    assert.deepEqual(await after(1), ['b']);
  });

  it('a build that keeps failing is not tried at every look', async () => {
    await publisher.start();
    await took();
    outcome = () => 'retry';
    unbuilt = [B];
    const built: string[] = [];
    for (let i = 0; i < 25; i++) built.push(...await after(1));
    assert.equal(built.length, 3, 'at first, then every 10 minutes');
  });

  it('switched off, it still removes but builds nothing', async () => {
    building = false;
    setUp();
    gone = [A];
    await publisher.start();
    assert.deepEqual(await took(), ['removed']);
    gone = [A];
    change(A);
    assert.deepEqual(await took(), ['removed']);
    assert.deepEqual(await after(24 * 60), []);
  });

  it('does not pile up work while a removal hangs', async () => {
    await publisher.start();
    await took();
    removalFails = true;
    // Each removal takes longer than the wait for the next try.
    hang = 12;
    change(A);
    let builds = 0;
    for (let min = 0; min < 600; min += 2) {
      mock.timers.tick(2 * MIN);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      builds += done.splice(0).filter((x) => x === 'a' || x === 'b').length;
    }
    hang = 0;
    removalFails = false;
    mock.timers.tick(12 * MIN);
    assert.ok(builds <= 1, String(builds));
    assert.ok((await took()).length <= 1);
  });

  it('builds a removed file once in a round, also with --once', async () => {
    await publisher.start();
    await took();
    gone = [A];
    assert.equal(await publisher.all(), true);
    assert.deepEqual(await took(), ['removed', 'a', 'b']);
    gone = [B];
    change(A);
    await took();
    gone = [A];
    assert.deepEqual(await after(5), ['removed', 'a']);
  });

  it('does not wait for ever while someone keeps editing', async () => {
    await publisher.start();
    await took();
    const built: number[] = [];
    for (let min = 0; min < 60; min++) {
      if ((await took()).length > 0) built.push(min);
      change(A);
      mock.timers.tick(MIN);
    }
    assert.deepEqual(built, [30]);
  });

  it('builds every feed after a change for all or a lost connection, and ignores anything else', async () => {
    await publisher.start();
    await took();
    change('nonsense');
    change('');
    assert.deepEqual(await took(), []);
    assert.deepEqual(await after(5), ['a', 'b']);
    connect();
    assert.deepEqual(await after(5), ['a', 'b']);
    gone = [B];
    connect();
    assert.deepEqual(await took(), ['removed', 'b'], 'what must go was missed too');
  });

  it('tries again when our checks fail or a build throws, not when the timetable has errors', async () => {
    outcome = (id) => (id === A ? 'retry' : 'blocked');
    await publisher.start();
    assert.deepEqual(await took(), ['a', 'b']);
    outcome = () => { throw new Error('storage down'); };
    assert.deepEqual(await after(10), ['a']);
    change(A);
    assert.deepEqual(await after(5), ['a'], 'a change is not held back by the retry');
    change(A);
    outcome = () => 'published';
    assert.deepEqual(await after(5), ['a']);
    assert.deepEqual(await after(60), []);
  });

  it('a failed build does not stop the next one, and all() says so', async () => {
    outcome = (id) => { if (id === A) throw new Error('storage down'); return 'published'; };
    assert.equal(await publisher.all(), false);
    assert.deepEqual(await took(), ['a', 'b']);
    outcome = () => 'published';
    removalFails = true;
    assert.equal(await publisher.all(), false);
    removalFails = false;
    assert.equal(await publisher.all(), true);
  });

  it('listens again when the database is not there at the start', async () => {
    listenFails = 1;
    await publisher.start();
    assert.deepEqual(await took(), []);
    mock.timers.tick(MIN);
    await new Promise((r) => { setImmediate(r); });
    assert.deepEqual(await took(), ['a', 'b']);
  });

  it('a retry does not hold back a change made during the build', async () => {
    await publisher.start();
    await took();
    outcome = () => { change(A); return 'retry'; };
    change(A);
    assert.deepEqual(await after(5), ['a']);
    outcome = () => 'published';
    assert.deepEqual(await after(5), ['a']);
  });

  it('stop waits for the step that is running', async () => {
    let finish = (): void => undefined;
    let finished = false;
    outcome = () => 'published';
    const slow = new Publisher({
      listen: (_c, onConnect) => { onConnect(); return Promise.resolve(() => Promise.resolve()); },
      operators: () => Promise.resolve([A]),
      unbuilt: () => Promise.resolve([]), removeWithdrawn: () => Promise.resolve({ rebuild: [], failed: false }),
      publish: () => new Promise((resolve) => { finish = () => { finished = true; resolve('published'); }; }),
    }, { delayMs: 1, maxDelayMs: 1, retryMs: 1, lookMs: MIN, lookTimeoutMs: MIN, untilDaily: () => 24 * 60 * MIN }, silentLogger);
    await slow.start();
    await new Promise((r) => { setImmediate(r); });
    const stopped = slow.stop().then(() => finished);
    setImmediate(() => { finish(); });
    assert.equal(await stopped, true);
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
