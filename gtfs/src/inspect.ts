/**
 * Reads a new feed file the way the import will (guards, period, model,
 * policy) and keeps only the summary the version row needs.
 *
 * The daily check reads each new file in a worker with its own heap limit
 * (server#218): a file too big to read fails as that feed's version, and the
 * run goes on with the other feeds. The model itself stays in the worker, so
 * it is gone before the validators start.
 *
 * Only this first read is limited: the importer and the timetable build read
 * a received file again on the main thread, so the limit stays well below
 * the service's own heap.
 */
import { Worker } from 'node:worker_threads';
import { FeedError, openFeed } from './feed.ts';
import { buildModel } from './model.ts';
import type { ModelFinding } from './model.ts';
import { feedPeriod } from './period.ts';
import type { FeedPeriod } from './period.ts';
import { decide } from './policy.ts';
import type { Decision } from './policy.ts';

export type Inspection =
  /** The zip failed a guard (feed.ts): not kept. */
  | { kind: 'unreadable'; code: string; message: string }
  /** Reading it needed more memory than the limit. */
  | { kind: 'too-big'; maxHeapMb: number }
  | {
    kind: 'read';
    period: FeedPeriod;
    notes: string[];
    decision: Decision;
    findings: ModelFinding[];
    counts: { tripsInFeed: number; stopsInFeed: number; trips: number; stops: number; routes: number; patterns: number };
  };

/**
 * Heap for reading one file, in MB. The largest feed measured, Toei Bus
 * (1.1 million stop times), read within 192 MB before stop headsigns were kept; the service's own heap
 * limit is about 1 GB, in a 2 GB container that also runs the validators.
 */
export const readHeapMb = 640;

export function inspectZip(zip: Buffer): Inspection {
  let feed;
  try {
    feed = openFeed(zip);
  } catch (err) {
    if (!(err instanceof FeedError)) throw err;
    return { kind: 'unreadable', code: err.code, message: err.message };
  }
  const period = feedPeriod(feed);
  const notes = period.unreadable ? [...feed.notes, 'period-unreadable'] : feed.notes;
  // The import policy, already now: a broken next timetable shows days ahead.
  const model = buildModel(feed);
  return {
    kind: 'read',
    period: { startsOn: period.startsOn, endsOn: period.endsOn, feedVersion: period.feedVersion },
    notes,
    decision: decide(model),
    findings: model.findings,
    counts: { ...model.counts, trips: model.trips.length, stops: model.stops.length, routes: model.routes.length, patterns: model.patterns.length },
  };
}

/** inspectZip in a worker whose heap is limited to `maxHeapMb`. */
export function inspectZipInWorker(zip: Buffer, maxHeapMb = readHeapMb): Promise<Inspection> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./inspect-worker.ts', import.meta.url), {
      workerData: zip,
      resourceLimits: { maxOldGenerationSizeMb: maxHeapMb },
    });
    let settled = false;
    worker.once('message', (result: Inspection) => {
      settled = true;
      resolve(result);
    });
    worker.once('error', (err: Error & { code?: string }) => {
      settled = true;
      if (err.code === 'ERR_WORKER_OUT_OF_MEMORY') resolve({ kind: 'too-big', maxHeapMb });
      else reject(err);
    });
    worker.once('exit', (code) => {
      if (!settled) reject(new Error(`feed reader stopped (exit code ${String(code)})`));
    });
  });
}
