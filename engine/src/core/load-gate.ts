import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * One large load at a time (server#324): the trip engine's cache, the alert
 * follows, the live API's parts and the change log's snapshot each build a
 * new copy next to the one in use. Run at the same time, at startup or when
 * one change asks for several, their copies added up to a peak of several
 * times the memory at rest. Loads wait for each other in order; a load that
 * runs inside another one's turn (nested) runs at once, so it never waits for
 * itself.
 *
 * Inside a load, never await another load's promise that was started
 * outside it (e.g. a reload already queued): that one waits for this turn to
 * end, and this turn waits for it.
 */
export class LoadGate {
  #tail: Promise<void> = Promise.resolve();
  /** The turn a load runs in; work it starts (timers too) inherits it, but only counts as inside while that load runs. */
  readonly #turn = new AsyncLocalStorage<{ running: boolean }>();

  run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#turn.getStore()?.running) return fn();
    const before = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => { release = resolve; });
    const turn = { running: true };
    return before.then(() => this.#turn.run(turn, fn)).finally(() => {
      turn.running = false;
      release();
    });
  }
}

/** Runs a load directly: no gate configured (tests, tools). */
export const NO_GATE: Pick<LoadGate, 'run'> = { run: (fn) => fn() };
