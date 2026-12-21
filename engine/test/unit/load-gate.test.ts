/** One large load at a time (server#324). */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LoadGate } from '../../src/core/load-gate.ts';

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('load gate', () => {
  it('runs loads one at a time, in order, and goes on after a failure', async () => {
    const gate = new LoadGate();
    const seen: string[] = [];
    let running = 0;
    let most = 0;
    const load = (name: string, fail = false) => gate.run(async () => {
      running++;
      most = Math.max(most, running);
      seen.push(`${name} start`);
      await tick();
      seen.push(`${name} end`);
      running--;
      if (fail) throw new Error(name);
      return name;
    });
    const results = await Promise.allSettled([load('a'), load('b', true), load('c')]);
    assert.equal(most, 1);
    assert.deepEqual(seen, ['a start', 'a end', 'b start', 'b end', 'c start', 'c end']);
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  });

  it('runs a load started inside another one at once (no waiting for itself)', async () => {
    const gate = new LoadGate();
    const inner = await gate.run(async () => {
      await tick();
      return gate.run(() => Promise.resolve('inner'));
    });
    assert.equal(inner, 'inner');
  });

  it('a timer started during a load waits its turn once that load has ended', async () => {
    const gate = new LoadGate();
    let later!: Promise<string>;
    let release!: () => void;
    const blocker = new Promise<void>((r) => { release = r; });
    await gate.run(() => {
      later = new Promise((resolve) => {
        setTimeout(() => { resolve(gate.run(() => Promise.resolve('later'))); }, 5);
      });
      return Promise.resolve();
    });
    // Another load holds the gate when the timer fires.
    const holding = gate.run(() => blocker);
    let done = false;
    void later.then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(done, false, 'waits for the load holding the gate');
    release();
    await holding;
    assert.equal(await later, 'later');
  });
});
