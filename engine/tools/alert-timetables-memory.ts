/**
 * Memory of timetable alerts (server#211): loads the timetables of N
 * followed stops from a timetable file the way the alert dispatcher does
 * (timetables of the followed stops, indexed per operator, kept until the
 * next refresh) and prints peak RSS, the heap kept afterwards and the time.
 *
 * Each count runs in its own process, so the peaks don't add up. The stops
 * are spread evenly over the file (every k-th stop by file id), so the same
 * file and counts give the same stops.
 *
 *   node --expose-gc engine/tools/alert-timetables-memory.ts <timetables.sqlite> [counts, default 100,500,2000,10000]
 *
 * Reads the file only (read-only); needs no network.
 */
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { indexTimetable, type TimetableIndex } from '../src/alerts/timetable.ts';
import { stableRef } from '../src/ref.ts';
import { operatorTimetables } from '../src/timetables/alerts.ts';

const [file, arg, child] = process.argv.slice(2);
if (!file) {
  process.stderr.write('usage: node --expose-gc engine/tools/alert-timetables-memory.ts <timetables.sqlite> [counts]\n');
  process.exit(2);
}

const mb = (bytes: number): number => Math.round(bytes / 1e6);
const out = (line: string): void => { process.stdout.write(`${line}\n`); };

if (child === undefined) {
  const counts = (arg ?? '100,500,2000,10000').split(',').map(Number);
  if (counts.some((n) => !Number.isInteger(n) || n < 1)) {
    process.stderr.write('counts are whole numbers of 1 or more, comma-separated\n');
    process.exit(2);
  }
  out('stops | operators | patterns | trips | peak RSS MB | kept heap MB | ms');
  for (const n of counts) {
    const r = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), file, String(n), 'child'], { encoding: 'utf8' });
    if (r.status !== 0) {
      process.stderr.write(r.stderr);
      process.exit(1);
    }
    process.stdout.write(r.stdout);
  }
} else {
  const n = Number(arg);
  const db = new DatabaseSync(file, { readOnly: true });
  // Stops of imported operators, as a follow names them: Postgres id if the feed has rows, else ref.
  const all = db.prepare(`
    select s.pg_id, s.gtfs_id, f.key from stop s join feed f on f.id = s.feed
     where f.operator_pg_id is not null order by s.id`).all() as { pg_id: string | null; gtfs_id: string; key: string }[];
  const step = Math.max(1, Math.floor(all.length / n));
  const stops: string[] = [];
  for (let i = 0; i < all.length && stops.length < n; i += step) {
    const s = all[i];
    const id = s?.pg_id ?? stableRef(s?.key, s?.gtfs_id);
    if (id !== undefined) stops.push(id);
  }
  all.length = 0;
  globalThis.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;

  const t0 = performance.now();
  // As the dispatcher's refreshTimetables: index each operator's timetable as it comes, keep the indexes.
  const kept = new Map<string, TimetableIndex>();
  for (const t of operatorTimetables(db, stops)) kept.set(t.operatorId, indexTimetable(t));
  const ms = Math.round(performance.now() - t0);

  globalThis.gc?.();
  let patterns = 0;
  let trips = 0;
  for (const idx of kept.values()) {
    patterns += idx.patterns.size;
    trips += idx.tripPattern.size;
  }
  const peakRss = process.resourceUsage().maxRSS * 1024;
  const keptHeap = process.memoryUsage().heapUsed - heapBefore;
  out([stops.length, kept.size, patterns, trips, mb(peakRss), mb(keptHeap), ms].join(' | '));
}
