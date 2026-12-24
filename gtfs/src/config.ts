/**
 * Configuration of the gtfs service, from the environment. Secrets (database
 * password, bucket keys) come only from the environment, never from files in
 * the repository.
 */
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isFeedKey } from './feedkey.ts';
import type { LogLevel } from './log.ts';
import { addSecrets } from './log.ts';
import type { S3Config } from './storage.ts';
import type { ToolConfig } from './validate.ts';

export interface SourceList {
  provider: 'gtfs-data.jp';
  prefectures: number[];
  exclude: { organization_id: string; feed_id: string; reason: string }[];
  /** Feed keys set by hand where the feed's agency ids don't give one (server#171). */
  feed_keys: { organization_id: string; feed_id: string; feed_key: string; reason: string }[];
  /** Feeds of the Public Transportation Open Data Center imported on purpose (server#161). */
  odpt: OdptFeed[];
}

/**
 * One ODPT dataset we import. Only feeds listed here are fetched: many ODPT
 * datasets are copies of gtfs-data.jp feeds under another name, or have
 * licences we can't use, so each one is a decision (with its reason).
 */
export interface OdptFeed {
  /** The catalogue's dataset name (ckan.odpt.org/dataset/<dataset>); also our feed id. */
  dataset: string;
  /** The publisher's folder on the file server, e.g. AomoriCity; our organisation id. */
  organization_id: string;
  organization_name: string;
  feed_name: string;
  pref_id: number;
  licence: 'CC BY 4.0' | 'CC0 1.0' | 'ODPT Basic License';
  /**
   * The file on api-public.odpt.org (no key needed). With `dated`, the path
   * without the date (files are `<path>?date=YYYYMMDD`, one per resource in
   * the catalogue); without, the one fixed file.
   */
  path: string;
  dated: boolean;
  /** Set where the feed's agency ids don't give a feed key (as feed_keys). */
  feed_key?: string;
  reason: string;
}

/**
 * Who gets a feed's timetable in bulk (server#217, `gtfs_source.access`).
 * open: anyone, in the public area files. restricted: only signed-in app
 * clients.
 */
export type FeedAccess = 'open' | 'restricted';

/**
 * The licences of ODPT feeds we can use, and the access each allows. The
 * Basic License lets us show the data in our app, not hand it out for reuse.
 */
export const ODPT_LICENCES: Record<OdptFeed['licence'], { url: string; access: FeedAccess }> = {
  'CC BY 4.0': { url: 'https://creativecommons.org/licenses/by/4.0/deed.ja', access: 'open' },
  'CC0 1.0': { url: 'https://creativecommons.org/publicdomain/zero/1.0/deed.ja', access: 'open' },
  'ODPT Basic License': { url: 'https://developer.odpt.org/terms/data_basic_license.html', access: 'restricted' },
};

/** The feed key sources.json sets for a feed, if any (gtfs-data.jp's and ODPT's ids don't overlap). */
export function mappedFeedKey(sources: SourceList, organizationId: string, feedId: string): string | undefined {
  return sources.feed_keys.find((k) => k.organization_id === organizationId && k.feed_id === feedId)?.feed_key
    ?? sources.odpt.find((f) => f.organization_id === organizationId && f.dataset === feedId)?.feed_key;
}

export interface Config {
  databaseUrl: string;
  logLevel: LogLevel;
  storage: { kind: 's3'; s3: S3Config } | { kind: 'fs'; dir: string };
  /** The bucket with a public address for the operators' own feeds (server#44); null: they stay in `storage`. */
  feeds: S3Config | null;
  tools: ToolConfig;
  sources: SourceList;
  /** Hour of the daily check, Japan time (0–23). */
  dailyHourJst: number;
  /** Build the operators' own feeds for publishing (server#44). Off: files that must go are still removed. */
  publish: boolean;
  /** Wait after the last change before a feed is built. */
  publishDelayMs: number;
  /** Pause between two requests to the repository (ms). */
  pauseMs: number;
  /** Repository API root (default: gtfs-data.jp; tests only). */
  apiBase: string | undefined;
  /** Where timetable files are built (GTFS_WORK_DIR, default the system's temp folder): needs room for every feed's file and the merged one. */
  workDir: string;
}

export function parseSources(json: string): SourceList {
  const data = JSON.parse(json) as Omit<Partial<SourceList>, 'prefectures' | 'odpt'> & { prefectures?: unknown; odpt?: unknown };
  if (data.provider !== 'gtfs-data.jp') throw new Error('sources: unknown provider');
  // "all": every prefecture, 1 (Hokkaido) to 47 (Okinawa) (server#160).
  let prefectures: unknown[];
  if (data.prefectures === 'all') prefectures = Array.from({ length: 47 }, (_, i) => i + 1);
  else if (data.prefectures === undefined) prefectures = [];
  else if (Array.isArray(data.prefectures)) prefectures = data.prefectures;
  else throw new Error('sources: prefectures must be "all" or JIS codes 1–47');
  if (!prefectures.every((p): p is number => Number.isInteger(p) && (p as number) >= 1 && (p as number) <= 47)) {
    throw new Error('sources: prefectures must be "all" or JIS codes 1–47');
  }
  if (new Set(prefectures).size !== prefectures.length) throw new Error('sources: a prefecture is listed twice');
  const exclude = Array.isArray(data.exclude) ? data.exclude : [];
  for (const e of exclude) {
    if (typeof e.organization_id !== 'string' || typeof e.feed_id !== 'string' || typeof e.reason !== 'string' || e.reason === '') {
      throw new Error('sources: exclude entries need organization_id, feed_id and reason');
    }
  }
  const feedKeys = Array.isArray(data.feed_keys) ? data.feed_keys : [];
  const seen = new Set<string>();
  const feeds = new Set<string>();
  for (const k of feedKeys) {
    if (typeof k.organization_id !== 'string' || typeof k.feed_id !== 'string' || typeof k.reason !== 'string' || k.reason === '' || typeof k.feed_key !== 'string') {
      throw new Error('sources: feed_keys entries need organization_id, feed_id, feed_key and reason');
    }
    if (!isFeedKey(k.feed_key)) throw new Error(`sources: ${k.organization_id}/${k.feed_id}: feed_key must be <corporate number>-<name> (lowercase a-z, 0-9, . _ ~ -)`);
    if (seen.has(k.feed_key)) throw new Error(`sources: feed_key ${k.feed_key} is used twice`);
    if (feeds.has(`${k.organization_id}/${k.feed_id}`)) throw new Error(`sources: ${k.organization_id}/${k.feed_id} has two feed_keys`);
    seen.add(k.feed_key);
    feeds.add(`${k.organization_id}/${k.feed_id}`);
  }
  return { provider: 'gtfs-data.jp', prefectures, exclude, feed_keys: feedKeys, odpt: parseOdpt(data.odpt, seen) };
}

// Letters, digits, _ . - (not only dots: they become parts of storage keys).
const ODPT_ID = /^(?!\.+$)[A-Za-z0-9_.-]{1,100}$/;
// A path on the file server: folders and a .zip name; no query, no "..".
const ODPT_PATH = /^(?:[A-Za-z0-9_.~-]+\/)+[A-Za-z0-9_.~-]+\.zip$/;

function parseOdpt(raw: unknown, feedKeys: Set<string>): OdptFeed[] {
  if (raw === undefined) return [];
  const list: unknown = typeof raw === 'object' && raw !== null && 'feeds' in raw ? raw.feeds : undefined;
  if (!Array.isArray(list)) throw new Error('sources: odpt.feeds must be a list');
  const datasets = new Set<string>();
  return list.map((f: Partial<OdptFeed>) => {
    const name = String(f.dataset);
    if (typeof f.dataset !== 'string' || !ODPT_ID.test(f.dataset)) throw new Error(`sources: odpt ${name}: dataset must be a catalogue dataset name`);
    if (typeof f.organization_id !== 'string' || !ODPT_ID.test(f.organization_id)) throw new Error(`sources: odpt ${name}: bad organization_id`);
    for (const k of ['organization_name', 'feed_name', 'reason'] as const) {
      if (typeof f[k] !== 'string' || f[k] === '') throw new Error(`sources: odpt ${name}: ${k} is required`);
    }
    if (!Number.isInteger(f.pref_id) || (f.pref_id as number) < 1 || (f.pref_id as number) > 47) throw new Error(`sources: odpt ${name}: pref_id must be a JIS code 1–47`);
    if (typeof f.licence !== 'string' || !Object.hasOwn(ODPT_LICENCES, f.licence)) throw new Error(`sources: odpt ${name}: licence must be one of ${Object.keys(ODPT_LICENCES).join(', ')} (other licences need a decision first)`);
    if (typeof f.path !== 'string' || !ODPT_PATH.test(f.path) || f.path.split('/').some((p) => p === '..' || p === '.')) throw new Error(`sources: odpt ${name}: path must be a .zip path on the file server`);
    if (typeof f.dated !== 'boolean') throw new Error(`sources: odpt ${name}: dated must be true or false`);
    if (f.feed_key !== undefined) {
      if (!isFeedKey(f.feed_key)) throw new Error(`sources: odpt ${name}: feed_key must be <corporate number>-<name> (lowercase a-z, 0-9, . _ ~ -)`);
      if (feedKeys.has(f.feed_key)) throw new Error(`sources: feed_key ${f.feed_key} is used twice`);
      feedKeys.add(f.feed_key);
    }
    if (datasets.has(f.dataset)) throw new Error(`sources: odpt ${name} is listed twice`);
    datasets.add(f.dataset);
    return f as OdptFeed;
  });
}

function int(env: NodeJS.ProcessEnv, name: string, def: number, min: number, max: number): number {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${String(min)} to ${String(max)}`);
  return n;
}

/**
 * Checks DATABASE_URL the way the Postgres driver (postgres.js) reads it and
 * returns the password (decoded and as written), so it can be hidden in logs.
 * The driver ends the host part at the first `/` or `?`. A `/` or `?` in the
 * password that isn't percent-encoded therefore cuts it: the user and the
 * start of the password become the host name and port, and appear in
 * connection errors (server#107). Such a URL is refused here, with a message
 * that never contains the value. A URL that works with the driver passes.
 */
export function checkDatabaseUrl(value: string): string[] {
  const hint = 'DATABASE_URL must be a postgres:// URL; percent-encode special characters in the user and password (for example / as %2F, ? as %3F, @ as %40, # as %23, % as %25)';
  const m = /^(postgres|postgresql):\/\//.exec(value);
  if (!m) throw new Error(hint);
  const rest = value.slice(m[0].length);
  const end = rest.search(/[/?]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf('@');
  // An "@" only after the host part: the user info was cut off.
  if (at === -1 && rest.includes('@')) throw new Error(hint);
  const userinfo = at === -1 ? '' : authority.slice(0, at);
  const colon = userinfo.indexOf(':');
  const password = colon === -1 ? '' : userinfo.slice(colon + 1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(password);
  } catch {
    throw new Error(hint);
  }
  return [password, decoded].filter((p) => p !== '');
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, sourcesPath = new URL('../sources.json', import.meta.url)): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');
  addSecrets(...checkDatabaseUrl(databaseUrl));
  const level = (env.LOG_LEVEL ?? 'info') as LogLevel;
  if (!['debug', 'info', 'warn', 'error'].includes(level)) throw new Error('LOG_LEVEL must be debug, info, warn or error');

  let storage: Config['storage'];
  const kind = env.GTFS_STORAGE ?? 's3';
  if (kind === 's3') {
    const endpoint = env.GTFS_S3_ENDPOINT;
    const bucket = env.GTFS_S3_BUCKET;
    const accessKeyId = env.GTFS_S3_ACCESS_KEY_ID;
    const secretAccessKey = env.GTFS_S3_SECRET_ACCESS_KEY;
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new Error('GTFS_STORAGE=s3 needs GTFS_S3_ENDPOINT, GTFS_S3_BUCKET, GTFS_S3_ACCESS_KEY_ID and GTFS_S3_SECRET_ACCESS_KEY');
    }
    addSecrets(accessKeyId, secretAccessKey);
    storage = { kind: 's3', s3: { endpoint, bucket, accessKeyId, secretAccessKey, region: env.GTFS_S3_REGION ?? 'auto' } };
  } else if (kind === 'fs') {
    const dir = env.GTFS_STORAGE_DIR;
    if (!dir) throw new Error('GTFS_STORAGE=fs needs GTFS_STORAGE_DIR');
    storage = { kind: 'fs', dir };
  } else {
    throw new Error('GTFS_STORAGE must be s3 or fs');
  }

  // All or nothing: a half-set bucket must not quietly keep the feeds private.
  let feeds: Config['feeds'] = null;
  if (env.GTFS_FEEDS_S3_BUCKET || env.GTFS_FEEDS_S3_ACCESS_KEY_ID || env.GTFS_FEEDS_S3_SECRET_ACCESS_KEY || env.GTFS_FEEDS_S3_ENDPOINT) {
    const endpoint = env.GTFS_FEEDS_S3_ENDPOINT || env.GTFS_S3_ENDPOINT;
    const bucket = env.GTFS_FEEDS_S3_BUCKET;
    const accessKeyId = env.GTFS_FEEDS_S3_ACCESS_KEY_ID;
    const secretAccessKey = env.GTFS_FEEDS_S3_SECRET_ACCESS_KEY;
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
      throw new Error('The feeds bucket needs GTFS_FEEDS_S3_BUCKET, GTFS_FEEDS_S3_ACCESS_KEY_ID, GTFS_FEEDS_S3_SECRET_ACCESS_KEY and an endpoint (GTFS_FEEDS_S3_ENDPOINT or GTFS_S3_ENDPOINT)');
    }
    // It is public; the other one holds files that must not be.
    if (bucket === env.GTFS_S3_BUCKET) throw new Error('GTFS_FEEDS_S3_BUCKET must be another bucket than GTFS_S3_BUCKET');
    addSecrets(accessKeyId, secretAccessKey);
    feeds = { endpoint, bucket, accessKeyId, secretAccessKey, region: env.GTFS_FEEDS_S3_REGION || env.GTFS_S3_REGION || 'auto' };
  }

  const publish = env.GTFS_PUBLISH || 'on';
  if (publish !== 'on' && publish !== 'off') throw new Error('GTFS_PUBLISH must be on or off');

  return {
    databaseUrl,
    logLevel: level,
    storage,
    feeds,
    tools: {
      gtfsJpKit: env.GTFS_JP_KIT === 'off' ? null : (env.GTFS_JP_KIT ?? 'gtfs-jp'),
      mobilityDataJar: env.MOBILITYDATA_JAR === 'off' ? null : (env.MOBILITYDATA_JAR ?? '/opt/gtfs-validator/gtfs-validator-cli.jar'),
      java: env.JAVA ?? 'java',
      timeoutMs: int(env, 'GTFS_TOOL_TIMEOUT_S', 300, 10, 3600) * 1000,
      memoryMb: int(env, 'GTFS_TOOL_MEMORY_MB', 1536, 256, 16384),
    },
    sources: parseSources(readFileSync(sourcesPath, 'utf8')),
    dailyHourJst: int(env, 'GTFS_DAILY_HOUR_JST', 4, 0, 23),
    publish: publish === 'on',
    publishDelayMs: int(env, 'GTFS_PUBLISH_DELAY_S', 300, 5, 3600) * 1000,
    pauseMs: int(env, 'GTFS_REQUEST_PAUSE_MS', 2000, 500, 60000),
    apiBase: env.GTFS_DATA_JP_API || undefined,
    workDir: env.GTFS_WORK_DIR || tmpdir(),
  };
}
