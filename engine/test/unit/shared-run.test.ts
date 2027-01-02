import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { sharedRun } from '../../src/shared-run.ts';
import { atEveryStep } from '../replay/steps.ts';

describe('work that concurrent callers share', () => {
  it('runs once at a time, and once more for all calls during a run', async () => {
    let runs = 0, open = 0;
    const run = sharedRun(async () => {
      runs++;
      assert.equal(++open, 1);
      await new Promise((r) => setTimeout(r, 5));
      open--;
    });
    await Promise.all([run(), run(), run()]);
    assert.equal(runs, 2);
    await run();
    assert.equal(runs, 3);
  });

  it('never loses a call, at whatever moment of a run it comes', async () => {
    let now = 0, read = -1;
    const run = sharedRun(async () => { const seen = now; await Promise.resolve(); read = seen; });
    await atEveryStep({
      start: run,
      ask: async (steps) => {
        now = steps + 1;
        await run();
        assert.equal(read, steps + 1);
      },
    });
  });

  it('works again after a failure, also one before anything was waited for', async () => {
    let fail: 'late' | 'at once' | null = 'late', done = 0;
    const run = sharedRun(() => {
      if (fail === 'at once') throw new Error('at once');
      if (fail === 'late') return Promise.reject(new Error('late'));
      done++;
      return Promise.resolve();
    });
    await assert.rejects(run(), /late/);
    fail = 'at once';
    await assert.rejects(run(), /at once/);
    fail = null;
    await run();
    assert.equal(done, 1);
  });
});
