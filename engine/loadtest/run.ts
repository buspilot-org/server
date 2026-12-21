/**
 * Load generator (server#210): seeded buses sending positions and seeded
 * riders as the rider app behaves (a topic stream, catalog deltas, a poll), against the
 * local stack. See loadtest/README.md for the setup and the scale steps.
 *
 *   node loadtest/run.ts --db postgresql://postgres:postgres@127.0.0.1:55322/postgres \
 *     --supabase http://127.0.0.1:55321 --engine http://127.0.0.1:8080 \
 *     --signing-keys /path/to/supabase-copy/supabase/signing_keys.json --riders 400 --stream-share 0.25 --duration 600
 *
 * Every URL must be on this computer unless its host is named with
 * --allow-host. The database is only read (the buses' trips, the number of
 * seeded riders, connection counts).
 */
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { parseArgs, promisify } from 'node:util';
import postgres from 'postgres';
import { assertHosts, assertTargets, hostOf, redact } from './guard.ts';
import { Metrics, table, type Summary } from './metrics.ts';
import { newChannelStats, type ChannelStats } from './channels.ts';
import { Rider, type StreamStats } from './riders.ts';
import { RiderTokens } from './tokens.ts';
import { discard, sleep, Slots } from './util.ts';
import { drive, loadBuses, type Bus } from './vehicles.ts';

/** The local stack's publishable key (the same on every local stack). */
const LOCAL_PUBLISHABLE_KEY = 'sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH';

interface Sample {
  at: string;
  engine: { streams: number | null; positionsProcessed: number | null; positionsFailed: number | null; status: string; centrifugo: Record<string, unknown> | null } | null;
  db: { connections: number; active: number; byApp: Record<string, number>; activeTrips: number } | null;
  container: { mem: string; cpu: string } | null;
  /** The Centrifugo container, with `--centrifugo-container`. */
  centrifugoContainer: { mem: string; cpu: string } | null;
  /** The engine's `live.centrifugo` from `/healthz`. */
  centrifugo: Record<string, unknown> | null;
  streams: StreamStats;
  channels: ChannelStats | null;
}

function num(v: string | undefined, name: string, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} must be a number from ${min} to ${max}`);
  return n;
}

async function sampleEngine(engineUrl: string): Promise<Sample['engine']> {
  try {
    const res = await fetch(`${engineUrl}/healthz`, { signal: AbortSignal.timeout(5000) });
    const h = await res.json() as { status?: string; metrics?: { positionsProcessed?: number; positionsFailed?: number }; live?: { streams?: number; centrifugo?: Record<string, unknown> | null } | null };
    return {
      status: h.status ?? String(res.status),
      centrifugo: h.live?.centrifugo ?? null,
      streams: h.live?.streams ?? null,
      positionsProcessed: h.metrics?.positionsProcessed ?? null,
      positionsFailed: h.metrics?.positionsFailed ?? null,
    };
  } catch {
    return null;
  }
}

async function sampleDb(sql: postgres.Sql): Promise<Sample['db']> {
  try {
    const rows = await sql<{ app: string; n: number; active: number }[]>`
      select coalesce(nullif(application_name, ''), backend_type) as app, count(*)::int as n,
             count(*) filter (where state = 'active')::int as active
        from pg_stat_activity where datname = current_database() group by 1`;
    const [trips] = await sql<{ n: number }[]>`
      select count(*)::int as n from public.trip_instance ti join public.operator o on o.id = ti.operator_id
       where o.slug like 'lt-op-%' and ti.status = 'active'`;
    const byApp: Record<string, number> = {};
    let connections = 0;
    let active = 0;
    for (const r of rows) {
      byApp[r.app] = r.n;
      connections += r.n;
      active += r.active;
    }
    return { connections, active, byApp, activeTrips: trips?.n ?? 0 };
  } catch {
    return null;
  }
}

async function sampleContainer(name: string | undefined): Promise<Sample['container']> {
  if (name === undefined) return null;
  try {
    const { stdout } = await promisify(execFile)('docker', ['stats', '--no-stream', '--format', '{{.MemUsage}}|{{.CPUPerc}}', name], { timeout: 10_000 });
    const [mem = '', cpu = ''] = stdout.trim().split('|');
    return { mem, cpu };
  } catch {
    return null;
  }
}

/** Read now, not as narrowed earlier. */
const isAborted = (signal: AbortSignal): boolean => signal.aborted;

async function install(engineUrl: string, metrics: Metrics, signal: AbortSignal): Promise<void> {
  const res = await metrics.time('engine GET /v1/public/areas', () =>
    fetch(`${engineUrl}/v1/public/areas`, { headers: { 'Accept-Encoding': 'gzip' }, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }), signal);
  if (res === null || res.status !== 200) {
    await discard(res);
    return;
  }
  const catalogue = await res.json().catch(() => null) as { areas?: { url?: unknown }[] } | null;
  for (const a of catalogue?.areas ?? []) {
    if (typeof a.url !== 'string' || signal.aborted) continue;
    // Relative to the engine (docs/area-files.md); never another host.
    const url = new URL(a.url, `${engineUrl}/`);
    if (hostOf(url.toString()) !== hostOf(engineUrl)) continue;
    // Timed to the end of the body: the file is what costs.
    const t0 = performance.now();
    try {
      const file = await fetch(url, { headers: { 'Accept-Encoding': 'gzip' }, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
      await file.arrayBuffer();
      metrics.record('engine GET area file', file.status, performance.now() - t0);
    } catch {
      if (!isAborted(signal)) metrics.record('engine GET area file', 'error', performance.now() - t0);
    }
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      db: { type: 'string' },
      supabase: { type: 'string' },
      engine: { type: 'string' },
      'signing-keys': { type: 'string' },
      'publishable-key': { type: 'string', default: LOCAL_PUBLISHABLE_KEY },
      vehicles: { type: 'string' },
      riders: { type: 'string', default: '400' },
      'stream-share': { type: 'string', default: '0.25' },
      'installs-per-minute': { type: 'string', default: '0' },
      'position-every': { type: 'string', default: '10' },
      refresh: { type: 'string', default: '30' },
      ramp: { type: 'string', default: '60' },
      duration: { type: 'string', default: '600' },
      'report-every': { type: 'string', default: '30' },
      'max-requests': { type: 'string', default: '256' },
      'engine-container': { type: 'string' },
      channels: { type: 'boolean', default: false },
      'centrifugo-container': { type: 'string' },
      out: { type: 'string' },
      'allow-host': { type: 'string', multiple: true, default: [] },
    },
  });
  if (!values.db || !values.supabase || !values.engine) {
    throw new Error('Give --db, --supabase and --engine, and --signing-keys for riders (see loadtest/README.md).');
  }
  assertTargets({ '--db': values.db, '--supabase': values.supabase, '--engine': values.engine }, values['allow-host']);
  const ridersWanted = num(values.riders, '--riders', 0, 1_000_000);
  const streamShare = num(values['stream-share'], '--stream-share', 0, 1);
  const installsPerMinute = num(values['installs-per-minute'], '--installs-per-minute', 0, 6000);
  const everyS = num(values['position-every'], '--position-every', 1, 600);
  const refreshS = num(values.refresh, '--refresh', 1, 3600);
  const rampS = num(values.ramp, '--ramp', 0, 3600);
  const durationS = num(values.duration, '--duration', 10, 7 * 86400);
  const reportS = num(values['report-every'], '--report-every', 5, 3600);
  const maxRequests = num(values['max-requests'], '--max-requests', 1, 10_000);
  const slots = new Slots(maxRequests);
  // The buses get their own places: behind a long rider queue their positions would be late or missing.
  const busSlots = new Slots(32);
  const vehiclesWanted = values.vehicles === undefined ? Infinity : num(values.vehicles, '--vehicles', 0, 100_000);
  const engineUrl = values.engine.replace(/\/+$/, '');
  const supabaseUrl = values.supabase.replace(/\/+$/, '');

  const sql = postgres(values.db, { max: 2, onnotice: () => undefined, connection: { application_name: 'buspilot-loadtest' } });
  // What the client will really connect to (it connects at the first query).
  assertHosts('--db', sql.options.host, values['allow-host'], values.db);
  const plan = await loadBuses(sql);
  const buses: Bus[] = [...plan.keys()].sort().slice(0, vehiclesWanted).map((deviceId) => ({ deviceId, trips: plan.get(deviceId) ?? [] }));
  const [seeded] = await sql<{ n: number }[]>`select count(*)::int as n from auth.users where raw_app_meta_data ->> 'loadtest' = 'true'`;
  const ridersOpen = Math.min(ridersWanted, seeded?.n ?? 0);
  if (ridersOpen < ridersWanted) process.stdout.write(`Only ${seeded?.n ?? 0} seeded riders; running ${ridersOpen}.\n`);
  const streaming = Math.floor(ridersOpen * streamShare);

  const metrics = new Metrics();
  const stop = new AbortController();
  const stopRun = (): void => {
    stop.abort();
  };
  process.once('SIGINT', stopRun);
  process.once('SIGTERM', stopRun);
  const timer = setTimeout(stopRun, durationS * 1000);

  if (ridersOpen > 0 && values['signing-keys'] === undefined) throw new Error('Riders need --signing-keys (the local stack\'s signing_keys.json).');
  const tokens = ridersOpen > 0 && values['signing-keys'] !== undefined ? RiderTokens.fromFile(values['signing-keys'], supabaseUrl) : null;
  const stats: StreamStats = { open: 0, events: 0, bytes: 0, ended: 0 };
  // Riders with a stream also hold route channels (rider app 1.0.3), when the engine offers them.
  const channelStats = values.channels ? newChannelStats() : null;
  process.stdout.write(
    `${new Date().toISOString()} ${buses.length} buses every ${everyS} s, ${ridersOpen} riders every ${refreshS} s ` +
    `(${streaming} with a stream${channelStats ? ' and route channels' : ''}), ${installsPerMinute} installs/min, ramp ${rampS} s, ${durationS} s; ` +
    `engine ${redact(engineUrl)}, Supabase ${redact(supabaseUrl)}.\n`,
  );

  const stopped = (): boolean => stop.signal.aborted;
  const tasks: Promise<void>[] = [];
  for (const bus of buses) {
    tasks.push(drive(bus, { engineUrl, everyS, metrics, slots: busSlots, signal: stop.signal, delayS: Math.random() * Math.min(everyS, rampS || everyS) }));
  }
  // The buses' trips again every 30 minutes (a run past midnight needs the next day's).
  tasks.push((async () => {
    while (!stopped()) {
      await sleep(30 * 60_000, stop.signal);
      if (stopped()) break;
      try {
        const fresh = await loadBuses(sql);
        for (const bus of buses) bus.trips = fresh.get(bus.deviceId) ?? bus.trips;
      } catch (e) {
        process.stdout.write(`Reloading the buses' trips failed, keeping the last ones: ${(e as Error).message}\n`);
      }
    }
  })());
  const ctx = tokens === null ? null : { supabaseUrl, engineUrl, publishableKey: values['publishable-key'], tokens, metrics, slots, signal: stop.signal, refreshS, channelStats, allowHosts: values['allow-host'] };
  for (let n = 1; ctx !== null && n <= ridersOpen; n++) {
    const rider = new Rider(n, ctx);
    const delay = Math.random() * rampS;
    tasks.push(rider.home(n, delay));
    // The stream starts after the first catalog load, which finds the routes and operators.
    if (n <= streaming) tasks.push(rider.stream(delay + 2, stats));
  }
  if (installsPerMinute > 0) {
    tasks.push((async () => {
      const inFlight = new Set<Promise<void>>();
      while (!stopped()) {
        const p = install(engineUrl, metrics, stop.signal).finally(() => inFlight.delete(p));
        inFlight.add(p);
        await sleep(60_000 / installsPerMinute, stop.signal);
      }
      await Promise.all(inFlight);
    })());
  }

  const samples: Sample[] = [];
  const windows: { at: string; rows: Summary[] }[] = [];
  const report = async (): Promise<void> => {
    const [engine, db, container, centrifugoContainer] = await Promise.all([
      sampleEngine(engineUrl), sampleDb(sql), sampleContainer(values['engine-container']), sampleContainer(values['centrifugo-container']),
    ]);
    const { centrifugo = null } = engine ?? {};
    const s: Sample = { at: new Date().toISOString(), engine, db, container, centrifugoContainer, centrifugo, streams: { ...stats }, channels: channelStats ? { ...channelStats } : null };
    samples.push(s);
    const rows = metrics.window();
    windows.push({ at: s.at, rows });
    process.stdout.write(`\n${s.at}  engine ${engine?.status ?? 'unreachable'}, streams ${engine?.streams ?? '?'} (ours ${stats.open}, events ${stats.events}, ended ${stats.ended})` +
      `, positions ${engine?.positionsProcessed ?? '?'}, active trips ${db?.activeTrips ?? '?'}, db connections ${db?.connections ?? '?'} (active ${db?.active ?? '?'})` +
      (container ? `, engine container ${container.mem} ${container.cpu}` : '') +
      (channelStats ? `, channels: connected ${channelStats.connected}, subscribed ${channelStats.subscribed}, publications ${channelStats.publications}` +
        ` (unsubscribed ${channelStats.unsubscribed}, disconnects ${channelStats.disconnects})` +
        (centrifugo ? `, engine published ${String(centrifugo.publishes)} (${String(centrifugo.publishedBytes)} B) on ${String(centrifugo.channels)} channels to ${String(centrifugo.holders)} holders` : '') : '') +
      (centrifugoContainer ? `, centrifugo container ${centrifugoContainer.mem} ${centrifugoContainer.cpu}` : '') +
      `, client queue ${slots.waiting} (longest wait ${Math.round(slots.takeMaxWait())} ms)\n${table(rows)}\n`);
  };
  const reporter = (async () => {
    while (!stopped()) {
      await sleep(reportS * 1000, stop.signal);
      if (!stopped()) await report();
    }
  })();

  // One failed task must not cost the report.
  for (const r of await Promise.allSettled([...tasks, reporter])) {
    if (r.status === 'rejected') process.stdout.write(`A task failed: ${(r.reason as Error).message}\n`);
  }
  clearTimeout(timer);
  await report();
  const total = metrics.total();
  process.stdout.write(`\nWhole run:\n${table(total)}\n`);
  if (values.out) {
    writeFileSync(values.out, JSON.stringify({
      settings: { buses: buses.length, riders: ridersOpen, streaming, channels: channelStats !== null, installsPerMinute, everyS, refreshS, rampS, durationS, maxRequests },
      total, windows, samples,
    }, null, 1));
    process.stdout.write(`Report written to ${values.out}.\n`);
  }
  await sql.end();
}

if (import.meta.main) {
  main().catch((e: unknown) => {
    process.stderr.write(`${(e as Error).message}\n`);
    process.exit(1);
  });
}
