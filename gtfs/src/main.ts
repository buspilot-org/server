/**
 * Buspilot gtfs service.
 *
 *   node src/main.ts run                        daily check at GTFS_DAILY_HOUR_JST, and build the
 *                                               operators' own feeds on change, until stopped
 *   node src/main.ts publish [--once]           only the operators' own feeds; --once: all of
 *                                               them now, then exit
 *   node src/main.ts check [--pref 28] [--feed <organization_id>/<feed_id>]
 *                                               one check now (gtfs-data.jp, then
 *                                               the ODPT feeds), then exit
 *   node src/main.ts apply --feed <organization_id>/<feed_id>
 *                                               settle a feed now and build the
 *                                               timetable files
 *
 * Configuration: environment variables (src/config.ts, README.md).
 */
import { parseArgs } from 'node:util';
import { runCheck } from './check.ts';
import type { Config } from './config.ts';
import { loadConfig, mappedFeedKey } from './config.ts';
import { PgSourceStore } from './db.ts';
import postgres from 'postgres';
import { Publisher } from './export/publisher.ts';
import { publishOperator, publishingOperators, removeWithdrawn, unbuiltOperators } from './export/publish.ts';
import { PgImporter } from './importer.ts';
import type { HeldLock } from './lock.ts';
import { ImportLock } from './lock.ts';
import { GtfsDataJp } from './gtfsdatajp.ts';
import { OdptClient, runOdptCheck } from './odpt.ts';
import { buildTimetables } from './timetables.ts';
import type { Logger } from './log.ts';
import { createLogger, errorMessage } from './log.ts';
import { alone } from './validate.ts';
import type { Storage } from './storage.ts';
import { FsStorage, S3Storage } from './storage.ts';

function storageFor(config: Config): Storage {
  return config.storage.kind === 's3' ? new S3Storage(config.storage.s3) : new FsStorage(config.storage.dir);
}

/**
 * busy: another import has the lock, or the database could not be asked for
 * it, so nothing was done; lost: the lock went away during the work.
 */
export type Outcome = 'ok' | 'failed' | 'busy' | 'lost';

/**
 * Runs `work` as the only import, across machines (lock.ts). If another one is
 * running, nothing is done and nothing changed.
 */
export async function asOnlyImport(databaseUrl: string, log: Logger, work: (lock: HeldLock) => Promise<boolean>, lockName?: string): Promise<Outcome> {
  let lock: ImportLock | null = null;
  try {
    lock = await ImportLock.take(databaseUrl, log, lockName === undefined ? {} : { name: lockName });
    if (!lock) {
      log.warn('another import is running: nothing done, nothing changed');
      return 'busy';
    }
    const ok = await work(lock);
    // Whatever the work says: without the lock to the end, it may be incomplete or mixed with another run's.
    return (await stillHeld(lock)) ? (ok ? 'ok' : 'failed') : 'lost';
  } catch (err) {
    log.error('import failed', { error: errorMessage(err) });
    // After a database restart the work often fails before anyone has asked for the lock.
    if (!lock) return 'busy';
    return (await stillHeld(lock)) ? 'failed' : 'lost';
  } finally {
    await lock?.release();
  }
}

function stillHeld(lock: HeldLock): Promise<boolean> {
  return lock.confirm().then(() => true, () => false);
}

async function checkOnce(config: Config, log: Logger, only?: { prefId?: number; feed?: string }): Promise<Outcome> {
  return asOnlyImport(config.databaseUrl, log, (lock) => check(config, log, lock, only));
}

async function check(config: Config, log: Logger, lock: HeldLock, only?: { prefId?: number; feed?: string }): Promise<boolean> {
  const store = new PgSourceStore(config.databaseUrl);
  const storage = storageFor(config);
  try {
    const base = {
      store,
      storage,
      tools: config.tools,
      log,
      importer: new PgImporter(store.sql, storage, log, (o, f) => mappedFeedKey(config.sources, o, f)),
      lock,
    };
    const summary = await runCheck({
      ...base,
      repo: new GtfsDataJp({ pauseMs: config.pauseMs, ...(config.apiBase ? { apiBase: config.apiBase } : {}) }),
    }, config.sources, only);
    // The second source, after the first (server#161).
    await runOdptCheck({ ...base, odpt: new OdptClient({ pauseMs: config.pauseMs }) }, config.sources.odpt, summary, only);
    log.info('check done', { ...summary, gone: summary.gone.length });
    const timetables = await timetablesOnce(config, store, storage, log, lock);
    return summary.failed === 0 && timetables;
  } finally {
    await store.close();
  }
}

/** Timetable files after a run (server#172); false if a feed's file failed or the build did. */
async function timetablesOnce(config: Config, store: PgSourceStore, storage: Storage, log: Logger, lock: HeldLock): Promise<boolean> {
  try {
    const t = await alone(() => buildTimetables({ sql: store.sql, storage, log, workDir: config.workDir, lock }));
    log.info('timetable files done', { ...t });
    return t.feedFilesFailed === 0;
  } catch (err) {
    log.error('timetable files failed', { error: errorMessage(err) });
    return false;
  }
}

/** Milliseconds until the next hh:00 in Japan time (UTC+9, no daylight saving). */
export function msUntilHourJst(hour: number, now: Date = new Date()): number {
  const jst = new Date(now.getTime() + 9 * 3600_000);
  const next = new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate(), hour) - 9 * 3600_000);
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

/** After a check that could not start, or lost its lock on the way. */
export const BUSY_RETRY_MS = 10 * 60_000;

/** A check that lost its lock asked the feed repositories already: only this many more tries, then the next day. */
export const LOST_RETRIES = 3;

/** Another import in the way must not cost the day's check. `lost`: how many checks in a row lost their lock. */
export function msUntilNextCheck(outcome: Outcome, lost: number, dailyHourJst: number, now: Date = new Date()): number {
  const soon = outcome === 'busy' || (outcome === 'lost' && lost <= LOST_RETRIES);
  return soon ? BUSY_RETRY_MS : msUntilHourJst(dailyHourJst, now);
}

/** The feeds move on to a new day before the first buses, away from the daily check. */
const PUBLISH_HOUR_JST = 2;

/** `building` false (GTFS_PUBLISH=off): only removes what must go. */
function publisherFor(config: Config, log: Logger, building = true): { publisher: Publisher; close: () => Promise<void> } {
  const sql = postgres(config.databaseUrl, {
    // A build, and removals beside it.
    max: 4,
    idle_timeout: 90,
    onnotice: () => undefined,
    connection: { application_name: 'buspilot-gtfs-publish', TimeZone: 'UTC' },
  });
  const deps = {
    sql, storage: storageFor(config), feeds: config.feeds ? new S3Storage(config.feeds) : null, tools: config.tools, log,
  };
  const publisher = new Publisher({
    listen: async (onChange, onConnect) => {
      const req = await sql.listen('buspilot_gtfs', onChange, onConnect);
      return () => req.unlisten();
    },
    operators: () => publishingOperators(sql),
    removeWithdrawn: () => removeWithdrawn(deps),
    unbuilt: () => unbuiltOperators(sql),
    publish: (id) => publishOperator(deps, id),
  }, {
    delayMs: config.publishDelayMs, maxDelayMs: 6 * config.publishDelayMs, retryMs: 10 * 60_000,
    lookMs: 60_000, lookTimeoutMs: 45_000, untilDaily: () => msUntilHourJst(PUBLISH_HOUR_JST),
  }, log, building);
  return { publisher, close: () => sql.end({ timeout: 5 }) };
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { pref: { type: 'string' }, feed: { type: 'string' }, once: { type: 'boolean' } },
  });
  const command = positionals[0] ?? 'run';
  const config = loadConfig();
  const log = createLogger(config.logLevel);

  if (command === 'check') {
    const only: { prefId?: number; feed?: string } = {};
    if (values.pref !== undefined) {
      const pref = Number(values.pref);
      if (!Number.isInteger(pref) || pref < 1 || pref > 47) throw new Error('--pref must be a prefecture code from 1 to 47');
      only.prefId = pref;
    }
    if (values.feed !== undefined) only.feed = values.feed;
    process.exitCode = (await checkOnce(config, log, only)) === 'ok' ? 0 : 1;
    return;
  }
  if (command === 'apply') {
    const [org, feed] = (values.feed ?? '').split('/');
    if (!org || !feed) throw new Error('apply needs --feed <organization_id>/<feed_id>');
    const outcome = await asOnlyImport(config.databaseUrl, log, async (lock) => {
      const store = new PgSourceStore(config.databaseUrl);
      try {
        const rows = await store.sql<{ id: string }[]>`
          select id from public.gtfs_source where organization_id = ${org} and feed_id = ${feed}`;
        const [src] = rows;
        if (!src) throw new Error(`no feed ${org}/${feed}`);
        if (rows.length > 1) throw new Error(`${org}/${feed} is a feed of more than one source`);
        const storage = storageFor(config);
        await new PgImporter(store.sql, storage, log, (o, f) => mappedFeedKey(config.sources, o, f)).settle(src.id, null);
        return await timetablesOnce(config, store, storage, log, lock);
      } finally {
        await store.close();
      }
    });
    if (outcome !== 'ok') process.exitCode = 1;
    return;
  }
  if (command === 'publish' && values.once) {
    const { publisher, close } = publisherFor(config, log);
    try {
      if (!(await publisher.all())) process.exitCode = 1;
    } finally {
      await publisher.stop();
      await close();
    }
    return;
  }
  if (command !== 'run' && command !== 'publish') throw new Error(`unknown command ${command}`);

  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  let lost = 0;
  const schedule = (ms = msUntilHourJst(config.dailyHourJst)): void => {
    log.info('next check', { in_minutes: Math.round(ms / 60000) });
    timer = setTimeout(() => {
      void checkOnce(config, log).then((outcome) => {
        // Not being able to start in between doesn't start the count anew.
        if (outcome === 'lost') lost++;
        const next = msUntilNextCheck(outcome, lost, config.dailyHourJst);
        if (next !== BUSY_RETRY_MS) lost = 0;
        if (!stopping) schedule(next);
      });
    }, ms);
  };
  // A check in progress is not interrupted: Compose waits 15 s, then kills the
  // process; the next run starts over (every step is idempotent).
  const building = command === 'publish' || config.publish;
  const publishing = publisherFor(config, log, building);
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    if (timer) clearTimeout(timer);
    log.info('stopping');
    void publishing.publisher.stop().finally(publishing.close);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  log.info(building ? 'building the operators\' own feeds' : 'only removing the operators\' own feeds', {
    delay_s: config.publishDelayMs / 1000, public_bucket: config.feeds !== null,
  });
  // Not waited for: the import must not depend on it, nor a stop meanwhile.
  void publishing.publisher.start();
  if (command === 'publish') return;
  log.info('gtfs service started', { daily_hour_jst: config.dailyHourJst, prefectures: config.sources.prefectures.join(','), odpt_feeds: config.sources.odpt.length });
  schedule();
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    process.stderr.write(`${errorMessage(err)}\n`);
    process.exitCode = 1;
  });
}
