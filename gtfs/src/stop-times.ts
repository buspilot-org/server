/**
 * stop_times.txt, the biggest file of a feed, read without row objects
 * (server#218).
 */
import { CsvError, eachCsvRow } from './csv.ts';

/** "8:05:00" or "25:10:00" → seconds; null if not a time. */
export function parseTime(s: string): number | null {
  const m = /^(\d{1,2}):([0-5]\d):([0-5]\d)$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** One stop time of a trip, as read: times in seconds, null when empty, NaN when unreadable. */
export interface StopTime { seq: number; stop: string; arr: number | null; dep: number | null }

const NO_TIME = -1;
const BAD_TIME = -2;

/**
 * stop_times.txt read row by row into typed arrays, a few bytes a row:
 * a big feed has over a million rows, and as row objects they need more
 * memory than the service has (server#218). `of` gives a trip's stop times
 * in file order.
 */
export function readStopTimes(text: string | undefined, findings: { add(code: string, id?: string): void }, fatal: { add(code: string, id?: string): void }): { of(tripId: string): StopTime[] } {
  const none = { of: (): StopTime[] => [] };
  if (text === undefined) {
    fatal.add('missing-file', 'stop_times.txt');
    return none;
  }
  // At most one row a line; a line ends with LF, CRLF or a lone CR, as in csv.ts.
  let lines = 1;
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) lines++;
  for (let i = text.indexOf('\r'); i !== -1; i = text.indexOf('\r', i + 1)) if (text.charCodeAt(i + 1) !== 10) lines++;
  const tripOf = new Int32Array(lines);
  const seqs = new Float64Array(lines);
  const stopOf = new Int32Array(lines);
  const arrs = new Int32Array(lines);
  const deps = new Int32Array(lines);
  const tripIndex = new Map<string, number>();
  const stopIndex = new Map<string, number>();
  const stopIds: string[] = [];
  let n = 0;
  // Empty: allowed (filled in later). Present but unreadable: dropped with its trip.
  const time = (v: string | undefined): number => (v === undefined || v === '' ? NO_TIME : (parseTime(v) ?? BAD_TIME));
  try {
    const t = eachCsvRow(text, {}, (r) => {
      if (n >= lines) throw new Error('stop_times.txt has more rows than lines');
      const trip = r.trip_id ?? '';
      let ti = tripIndex.get(trip);
      if (ti === undefined) { ti = tripIndex.size; tripIndex.set(trip, ti); }
      const stop = r.stop_id ?? '';
      let si = stopIndex.get(stop);
      if (si === undefined) { si = stopIds.length; stopIndex.set(stop, si); stopIds.push(stop); }
      tripOf[n] = ti;
      seqs[n] = r.stop_sequence === undefined || r.stop_sequence === '' ? Number.NaN : Number(r.stop_sequence);
      stopOf[n] = si;
      arrs[n] = time(r.arrival_time);
      deps[n] = time(r.departure_time);
      n++;
    });
    for (const note of t.notes) findings.add(`csv-${note}`, 'stop_times.txt');
  } catch (err) {
    if (!(err instanceof CsvError)) throw err;
    fatal.add('unreadable-file', `stop_times.txt: ${err.message}`);
    return none;
  }
  // Rows grouped by trip, in file order within a trip (a counting sort).
  const start = new Int32Array(tripIndex.size + 1);
  for (let i = 0; i < n; i++) {
    const k = (tripOf[i] ?? 0) + 1;
    start[k] = (start[k] ?? 0) + 1;
  }
  for (let k = 0; k < tripIndex.size; k++) start[k + 1] = (start[k + 1] ?? 0) + (start[k] ?? 0);
  const order = new Int32Array(n);
  const fill = start.slice(0, tripIndex.size);
  for (let i = 0; i < n; i++) {
    const k = tripOf[i] ?? 0;
    order[fill[k] ?? 0] = i;
    fill[k] = (fill[k] ?? 0) + 1;
  }
  const value = (v: number): number | null => (v === NO_TIME ? null : v === BAD_TIME ? Number.NaN : v);
  return {
    of(tripId: string): StopTime[] {
      const k = tripIndex.get(tripId);
      if (k === undefined) return [];
      const out: StopTime[] = [];
      for (let j = start[k] ?? 0; j < (start[k + 1] ?? 0); j++) {
        const i = order[j] ?? 0;
        out.push({ seq: seqs[i] ?? Number.NaN, stop: stopIds[stopOf[i] ?? 0] ?? '', arr: value(arrs[i] ?? NO_TIME), dep: value(deps[i] ?? NO_TIME) });
      }
      return out;
    },
  };
}
