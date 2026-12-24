/**
 * Writes replayed drives for MobilityData's GTFS-Realtime validator
 * (server#45; run.sh): per drive a folder with the static file `gtfs.zip`,
 * as the gtfs service exports it, and in a folder each the realtime feeds
 * every 30 seconds, named by their time as the validator's batch mode reads it.
 *
 *   node test/validator/write-feeds.ts <folder>
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writeZip } from '../../../gtfs/src/export/write-zip.ts';
import { FEED_KINDS } from '../../src/gtfs-rt/build.ts';
import { OPERATOR, ROUTE, Track, type Scenario } from '../replay/harness.ts';
import { CODE, rtSetup } from '../replay/gtfs-rt.ts';
import { STOP_M, germanSchool, normalRun } from '../replay/routes.ts';

const out = process.argv[2];
if (out === undefined) throw new Error('usage: node test/validator/write-feeds.ts <folder>');

const TRIP = '00000000-0000-4000-8000-0000000007a1';
/** Also in check-results.ts. */
const CANCELLED = '00000000-0000-4000-8000-0000000007a2';
const DAY = '2026-11-27';
const EVERY_MS = 30_000;

/** Late, silent for five minutes on the way, then on to the end. */
function gap(s: Scenario): Track {
  const track = new Track(s.shape, new Date(s.tripStart(TRIP).getTime() + 240_000)).dwell(60).drive(STOP_M[2] - 5, 30).dwell(30).drive(1200, 30);
  const rest = new Track(s.shape, new Date(track.time.getTime() + 300_000), { startM: 1600 });
  track.fixes.push(...rest.drive(STOP_M[5] - 2, 30).dwell(60).goTo({ x: 800, y: 480 }, 15).fixes);
  return track;
}

const DRIVES: { name: string; start: string; serviceDate: string; track: (s: Scenario) => Track }[] = [
  { name: 'on-time', start: '07:30', serviceDate: DAY, track: (s) => normalRun(s, TRIP) },
  { name: 'past-midnight', start: '25:10', serviceDate: '2026-11-26', track: (s) => normalRun(s, TRIP) },
  { name: 'late-with-gap', start: '07:30', serviceDate: DAY, track: gap },
];

for (const d of DRIVES) {
  const t = await rtSetup(germanSchool([
    { id: TRIP, serviceDate: d.serviceDate, start: d.start },
    { id: CANCELLED, serviceDate: DAY, start: '09:00' },
  ]), '2026-11-26');
  const dir = join(out, d.name);
  // One folder per feed: the validator reads a folder as one feed over time.
  // `combined` is all three in one, for the rules that compare them.
  for (const kind of [...FEED_KINDS, 'combined']) await mkdir(join(dir, kind), { recursive: true });
  await writeFile(join(dir, 'gtfs.zip'), writeZip(t.built.files));
  t.s.store.instance(CANCELLED).status = 'cancelled';
  await t.s.reload();
  const post = { operatorId: OPERATOR, routeId: ROUTE, tripInstanceId: null, title: { ja: '一部運休', en: 'Some buses cancelled' }, body: { ja: '大雪のため' }, publishedAt: new Date('2026-11-26T00:00:00Z') };
  t.store.posts = [
    { ...post, id: 'post-1', category: 'cancellation', expiresAt: null },
    { ...post, id: 'post-2', category: 'delay', expiresAt: new Date('2026-11-28T00:00:00Z') },
    // A late message from the crew, about this trip only.
    { ...post, id: 'post-3', tripInstanceId: TRIP, category: 'delay', expiresAt: new Date('2026-11-28T00:00:00Z') },
  ];
  await t.feeds.reload();
  let last = Infinity;
  let positions = 0;
  let files = 0;
  let alerts = 0;
  for (const fix of d.track(t.s).fixes) {
    const before = t.s.store.instance(TRIP).status;
    // While the bus is silent the feeds go on.
    for (let at = last + EVERY_MS; at < fix.t.getTime(); at += EVERY_MS) await write(new Date(at));
    await t.s.feed([fix]);
    if (t.s.store.instance(TRIP).status !== before) await t.hub.reload();
    if (last === Infinity || t.s.clock.now().getTime() - last >= EVERY_MS) await write(t.s.clock.now());
  }
  if (positions === 0 || alerts === 0 || t.s.store.instance(TRIP).status !== 'completed') throw new Error(`${d.name}: the drive did not run`);
  process.stdout.write(`${d.name}: ${String(files)} files, ${String(positions)} with a position\n`);

  async function write(at: Date): Promise<void> {
    t.s.clock.set(at);
    last = at.getTime();
    const stamp = `${at.toISOString().slice(0, 19).replaceAll(':', '-')}Z`;
    const all: Uint8Array[] = [];
    for (const kind of FEED_KINDS) {
      const res = await t.get(`/v1/public/gtfs-rt/${CODE}/${kind}.pb`);
      if (res.status !== 200) throw new Error(`${d.name}: ${kind} answered ${String(res.status)}`);
      const pb = new Uint8Array(await res.arrayBuffer());
      all.push(pb);
      await writeFile(join(dir, kind, `${kind}-${stamp}.pb`), pb);
      files++;
      if (kind === 'vehicle-positions' && (await t.read(kind)).entity.length > 0) positions++;
      if (kind === 'alerts') alerts += (await t.read(kind)).entity.length;
    }
    // Protobuf messages one after the other read as one: the same header, all entities.
    await writeFile(join(dir, 'combined', `combined-${stamp}.pb`), Buffer.concat(all));
    files++;
  }
}
