/**
 * Work that concurrent callers share: one run at a time, and a call during a
 * run makes it work once more, because it may have read the database before
 * the change that the call is about. A run that fails ends for all its
 * callers; the next call starts a new one.
 */
export function sharedRun(work: () => Promise<void>): () => Promise<void> {
  let asked = 0;
  /** The running run, or the last one. */
  let run: Promise<void> | null = null;
  let running = false;
  const start = async (): Promise<void> => {
    running = true;
    try {
      let seen: number;
      do {
        seen = asked;
        await work();
      } while (asked !== seen);
    } finally {
      // In the same step as the last look at `asked`: a call right after it must start a new run, not join this one.
      running = false;
    }
  };
  return () => {
    asked++;
    if (!running || run === null) run = start();
    return run;
  };
}
