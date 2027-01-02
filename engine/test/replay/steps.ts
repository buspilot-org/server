/**
 * For work that concurrent callers share and that looks once more when it
 * was asked for meanwhile: asks again after 0, 1, 2 … steps (microtasks) of
 * a run. The moment just after the run's last look is easily missed.
 */
import assert from 'node:assert/strict';

const STEPS = 100;

export async function atEveryStep(o: { start(): Promise<void>; ask(steps: number): Promise<void> }): Promise<void> {
  let reachedEnd = false;
  for (let steps = 0; steps < STEPS; steps++) {
    let ended = false;
    void o.start().then(() => { ended = true; });
    for (let i = 0; i < steps; i++) await Promise.resolve();
    reachedEnd = ended;
    await o.ask(steps);
  }
  assert.ok(reachedEnd, 'the steps reach the end of the run');
}
