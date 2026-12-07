/** Waits `ms`, or less when `signal` aborts; leaves no listener behind. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Discards a response body; never throws (the stream may be errored already). */
export async function discard(res: Response | null): Promise<void> {
  try {
    await res?.body?.cancel();
  } catch {
    // Nothing to do.
  }
}
