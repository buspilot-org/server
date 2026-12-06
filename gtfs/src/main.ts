/**
 * Buspilot gtfs service.
 *
 *   node src/main.ts run                        daily check at GTFS_DAILY_HOUR_JST, until stopped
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
import { PgImporter } from './importer.ts';
import { GtfsDataJp } from './gtfsdatajp.ts';
import { OdptClient, runOdptCheck } from './odpt.ts';
import { buildTimetables } from './timetables.ts';
import type { Logger } from './log.ts';
import { createLogger, errorMessage } from './log.ts';
import type { Storage } from './storage.ts';
import { FsStorage, S3Storage } from './storage.ts';

function storageFor(config: Config): Storage {
  return config.storage.kind === 's3' ? new S3Storage(config.storage.s3) : new FsStorage(config.storage.dir);
}

async function checkOnce(config: Config, log: Logger, only?: { prefId?: number; feed?: string }): Promise<boolean> {
  const store = new PgSourceStore(config.databaseUrl);
  const storage = storageFor(config);
  try {
    const base = {
      store,
      storage,
      tools: config.tools,
      log,
      importer: new PgImporter(store.sql, storage, log, (o, f) => mappedFeedKey(config.sources, o, f)),
    };
    const summary = await runCheck({
      ...base,
      repo: new GtfsDataJp({ pauseMs: config.pauseMs, ...(config.apiBase ? { apiBase: config.apiBase } : {}) }),
    }, config.sources, only);
    // The second source, after the first (server#161).
    await runOdptCheck({ ...base, odpt: new OdptClient({ pauseMs: config.pauseMs }) }, config.sources.odpt, summary, only);
    log.info('check done', { ...summary, gone: summary.gone.length });
    const timetables = await timetablesOnce(config, store, storage, log);
    return summary.failed === 0 && timetables;
  } catch (err) {
    log.error('check failed', { error: errorMessage(err) });
    return false;
  } finally {
    await store.close();
  }
}

/** Timetable files after a run (server#172); false if a feed's file failed or the build did. */
async function timetablesOnce(config: Config, store: PgSourceStore, storage: Storage, log: Logger): Promise<boolean> {
  try {
    const t = await buildTimetables({ sql: store.sql, storage, log, workDir: config.workDir });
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

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { pref: { type: 'string' }, feed: { type: 'string' } },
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
    process.exitCode = (await checkOnce(config, log, only)) ? 0 : 1;
    return;
  }
  if (command === 'apply') {
    const [org, feed] = (values.feed ?? '').split('/');
    if (!org || !feed) throw new Error('apply needs --feed <organization_id>/<feed_id>');
    const store = new PgSourceStore(config.databaseUrl);
    try {
      const rows = await store.sql<{ id: string }[]>`
        select id from public.gtfs_source where organization_id = ${org} and feed_id = ${feed}`;
      const [src] = rows;
      if (!src) throw new Error(`no feed ${org}/${feed}`);
      if (rows.length > 1) throw new Error(`${org}/${feed} is a feed of more than one source`);
      const storage = storageFor(config);
      await new PgImporter(store.sql, storage, log, (o, f) => mappedFeedKey(config.sources, o, f)).settle(src.id, null);
      if (!(await timetablesOnce(config, store, storage, log))) process.exitCode = 1;
    } finally {
      await store.close();
    }
    return;
  }
  if (command !== 'run') throw new Error(`unknown command ${command}`);

  let timer: NodeJS.Timeout | undefined;
  let stopping = false;
  const schedule = (): void => {
    const ms = msUntilHourJst(config.dailyHourJst);
    log.info('next check', { in_minutes: Math.round(ms / 60000) });
    timer = setTimeout(() => {
      void checkOnce(config, log).finally(() => { if (!stopping) schedule(); });
    }, ms);
  };
  // A check in progress is not interrupted: Compose waits 15 s, then kills the
  // process; the next run starts over (every step is idempotent).
  const stop = (): void => {
    stopping = true;
    if (timer) clearTimeout(timer);
    log.info('stopping');
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  log.info('gtfs service started', { daily_hour_jst: config.dailyHourJst, prefectures: config.sources.prefectures.join(','), odpt_feeds: config.sources.odpt.length });
  schedule();
}

if (import.meta.main) {
  main().catch((err: unknown) => {
    process.stderr.write(`${errorMessage(err)}\n`);
    process.exitCode = 1;
  });
}
