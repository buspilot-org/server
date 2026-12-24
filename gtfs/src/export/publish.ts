/**
 * Keeps one stored GTFS-JP file per operator that publishes (server#44):
 * builds and checks it, replaces the stored one only with a good one, and
 * removes it when it must go (removeWithdrawn). When this runs is
 * publisher.ts's business.
 *
 * The file may have a public address, so a route that is no longer public has
 * to disappear from it within seconds and stay gone. Uploads and deletions
 * can take effect after we gave up on them, and other processes may be at
 * work, so each one first claims the feed's row (storage_claim,
 * storage_since):
 * - An upload needs an unclaimed row, and checks in the same statement that
 *   all its routes are public. It starts right then or not at all. Only the
 *   answer from the storage ends its claim; no answer leaves it.
 * - A removal takes over any claim, but only of a row that is still as it
 *   was when it was found (xmin, the row's version). The upload it interrupts
 *   finds its claim gone, does not count, and claims the row again, as its
 *   file may be there.
 * - A claim that is left (no answer, or the process ended) is settled after
 *   two minutes: by then nothing sent before can still arrive. Until then
 *   nothing new is uploaded, and what must go is deleted again at each look.
 */
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { Storage } from '../storage.ts';
import { checkKey, sha256Hex } from '../storage.ts';
import type { ToolConfig } from '../validate.ts';
import { exportOperator } from './export.ts';

export interface PublishDeps {
  sql: postgres.Sql;
  /** The private bucket. */
  storage: Storage;
  /** The feeds' own bucket, with the public address; null: they stay in the private one, under `exports/`. */
  feeds: Storage | null;
  tools: ToolConfig;
  log: Logger;
  now?: () => Date;
  /** Milliseconds that only go forward. */
  clock?: () => number;
}

/** `retry`: it was not stored for a reason that says nothing about the timetable. */
export type Outcome = 'published' | 'unchanged' | 'blocked' | 'off' | 'retry';

/** More than staff would work through; the rest shows up in the next build. */
const MAX_LISTED = 500;

const PRIVATE_PREFIX = 'exports/';

/** Shared caches must not keep a file that may have to go; a client asks each time whether its copy is current. */
const CACHE_CONTROL = 'private, no-cache';
const UPLOAD_TIMEOUT_MS = 30_000;
const DELETE_TIMEOUT_MS = 10_000;
/** Claim to upload. With the upload's own limit well under the two minutes after which a claim is settled. */
const CLAIM_FRESH_MS = 30_000;

const prefixOf = (deps: PublishDeps): string => (deps.feeds ? '' : PRIVATE_PREFIX);

export const exportKey = (deps: PublishDeps, feedCode: string): string => checkKey(`${prefixOf(deps)}${feedCode}/gtfs.zip`);

/** The bucket a stored file is in, also after the settings changed. */
function bucketOf(deps: PublishDeps, key: string): Storage {
  if (key.startsWith(PRIVATE_PREFIX)) return deps.storage;
  if (!deps.feeds) throw new Error('the file is in the feeds bucket, whose settings (GTFS_FEEDS_S3_*) are missing');
  return deps.feeds;
}

/** One of these routes is not public or was deleted. One that is only switched off is out of date, not private. */
const onePrivate = (sql: postgres.Sql, ids: postgres.PendingQuery<postgres.Row[]>): postgres.PendingQuery<postgres.Row[]> => sql`
  exists (select from unnest(${ids}) x(id)
            left join public.route r on r.id = x.id
            left join public.operator o on o.id = r.operator_id
           where coalesce(r.visibility, o.default_visibility) is distinct from 'public')`;

/** Operators that publish now. */
export async function publishingOperators(sql: postgres.Sql): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    select operator_id as id from public.gtfs_publication where private.gtfs_publishing_on(operator_id) order by operator_id`;
  return rows.map((r) => r.id);
}

interface Withdrawn {
  code: string;
  key: string | null;
  operator: string | null;
  /** The operator publishes. */
  on: boolean;
  /** Publishing is off, the file may show a route that is not public, or it is in the other bucket. */
  gone: boolean;
  /** When the row's last upload or unanswered deletion started. */
  since: Date | null;
  /** Something may still be on its way to the storage. */
  open: boolean;
  /** The row's version. */
  row: string;
}

/**
 * Removes the stored files that must not be there: of operators that no
 * longer publish or no longer exist, and files with a route that is no longer
 * public or was deleted. Also files in the bucket the feeds are no longer
 * stored in, and it settles claims that were left. Returns the
 * operators whose file has to be built again; the feeds don't wait for each
 * other. `failed`: look again soon.
 */
export async function removeWithdrawn(deps: PublishDeps): Promise<{ rebuild: string[]; failed: boolean }> {
  const { sql, log } = deps;
  const rows = await sql<Withdrawn[]>`
    select q.*, (not q.on or q.private or q.moved) as gone from (
      select f.feed_code as code, f.storage_key as key, f.operator_id as operator, f.storage_claim as claim, f.xmin::text as row,
             case when isfinite(f.storage_since) then f.storage_since end as since,
             coalesce(f.storage_since > now() - interval '2 minutes', false) as open,
             exists (select from public.gtfs_publication g where g.feed_code = f.feed_code and private.gtfs_publishing_on(g.operator_id)) as on,
             f.storage_key is not null and ${onePrivate(sql, sql`f.route_ids`)} as private,
             coalesce(f.storage_key <> ${prefixOf(deps)} || f.feed_code || '/gtfs.zip', false) as moved
        from public.gtfs_feed f
    ) q where not q.on or q.private or q.moved or (q.claim is not null and not q.open)`;
  const rebuild: string[] = [];
  let failed = false;
  await Promise.all(rows.map(async (row) => {
    try {
      if (!row.gone) {
        // The old file, the new one or none is there, and all may be seen: stored anew by the next build. Nobody knows whose ids it has.
        const settled = await sql`update public.gtfs_feed set status = 'pending', storage_claim = null, storage_since = null, content_hash = null, realtime = null where feed_code = ${row.code} and xmin::text = ${row.row}`;
        if (settled.count > 0 && row.operator !== null) rebuild.push(row.operator);
      } else if (await remove(deps, row) && row.on && row.operator !== null) {
        rebuild.push(row.operator);
      }
    } catch (err) {
      failed = true;
      log.error('removing a feed failed', { feed: row.code, error: errorMessage(err) });
    }
  }));
  return { rebuild, failed };
}

/** Deletes one file; false while something sent before may still arrive: then it is deleted again. */
async function remove(deps: PublishDeps, { code, key, on, since, open, row }: Withdrawn): Promise<boolean> {
  const { sql, log } = deps;
  const mine = randomUUID();
  // From now on, as the deletion could also take effect later, on a file stored after it.
  const taken = await sql`
    update public.gtfs_feed set storage_claim = ${mine}, storage_since = now(), content_hash = null
     where feed_code = ${code} and xmin::text = ${row}`;
  // Changed since we looked: the publisher looks again after each upload and every minute.
  if (taken.count === 0) return false;
  if (key !== null) await bucketOf(deps, key).delete(key, DELETE_TIMEOUT_MS);
  if (!on && !open) {
    await sql`delete from public.gtfs_feed where feed_code = ${code} and storage_claim = ${mine}`;
  } else {
    await sql`
      update public.gtfs_feed set status = 'pending', version = null, published_at = null, licence = null, starts_on = null,
             ends_on = null, size_bytes = null, sha256 = null, realtime = null
             ${open ? sql`, storage_since = ${since}` : sql`, storage_key = null, route_ids = '{}', storage_claim = null, storage_since = null`}
       where feed_code = ${code} and storage_claim = ${mine}`;
  }
  log.info(on ? 'feed removed: a route in it is no longer public, or the bucket changed' : 'feed withdrawn', { feed: code, again: open });
  return !open;
}

/**
 * Operators that publish and wait for a build. The publisher knows them too,
 * unless it lost count: a look without an answer, or a process that ended.
 */
export async function unbuiltOperators(sql: postgres.Sql): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    select f.operator_id as id from public.gtfs_feed f
     where f.storage_claim is null and f.content_hash is null and f.status in ('pending', 'ok')
       and private.gtfs_publishing_on(f.operator_id)`;
  return rows.map((r) => r.id);
}

/** Builds and stores one operator's file. removeWithdrawn() goes first (publisher.ts). */
export async function publishOperator(deps: PublishDeps, operatorId: string): Promise<Outcome> {
  const { sql, tools, log } = deps;
  const [state] = await sql<{ code: string; on: boolean; status: string | null; hash: string | null; key: string | null; busy: boolean }[]>`
    select g.feed_code as code, private.gtfs_publishing_on(g.operator_id) as on, f.status, f.content_hash as hash, f.storage_key as key,
           f.storage_claim is not null as busy
      from public.gtfs_publication g
      left join public.gtfs_feed f on f.feed_code = g.feed_code
     where g.operator_id = ${operatorId}`;
  if (!state?.on) return 'off';
  const { code } = state;
  const key = exportKey(deps, code);
  if (state.busy || (state.key !== null && state.key !== key)) {
    log.info('feed waits: an earlier upload or removal is not settled', { feed: code });
    return 'retry';
  }
  const result = await exportOperator(sql, operatorId, tools, deps.now?.() ?? new Date(), state.status === 'ok' ? state.hash : null);
  if (!result) return 'off';

  const realtime = sql.json(result.realtime);
  if (result.unchanged) {
    await sql`update public.gtfs_feed set checked_at = now(), licence = ${result.licence} where feed_code = ${code}`;
    // Still the same file (another process may have stored one since), so this build's index is its index too.
    await sql`update public.gtfs_feed set realtime = ${realtime} where feed_code = ${code} and content_hash = ${result.contentHash} and realtime is distinct from ${realtime}`;
    log.debug('feed unchanged', { feed: code });
    return 'unchanged';
  }

  const errorsFirst = <T extends { severity: string }>(list: T[]): T[] =>
    [...list.filter((x) => x.severity === 'error'), ...list.filter((x) => x.severity !== 'error')].slice(0, MAX_LISTED);
  const report = { problems: sql.json(errorsFirst(result.problems)), findings: sql.json(errorsFirst(result.findings)) };

  if (!result.ok) {
    // The last good file stays.
    const failed = result.tools.filter((t) => t.status !== 'ok');
    const status = failed.length > 0 ? 'error' : 'blocked';
    await sql`
      insert into public.gtfs_feed (feed_code, operator_id, status, problems, findings)
      values (${code}, ${operatorId}, ${status}, ${report.problems}, ${report.findings})
      on conflict (feed_code) do update set status = excluded.status, checked_at = now(), problems = excluded.problems, findings = excluded.findings`;
    if (status === 'error') log.warn('feed not checked', { feed: code, tools: failed.map((t) => `${t.tool}: ${t.error ?? t.status}`).join('; ') });
    else log.info('feed blocked', { feed: code, errors: [...new Set([...result.problems, ...result.findings].filter((x) => x.severity === 'error').map((x) => x.code))].join(',') });
    return status === 'error' ? 'retry' : 'blocked';
  }

  const sha256 = sha256Hex(result.zip);
  const mine = randomUUID();
  // The row first, so that a stored file is always known. Until the upload is
  // confirmed either file may be there: the routes of both, and no hash.
  await sql`insert into public.gtfs_feed (feed_code, operator_id) values (${code}, ${operatorId}) on conflict (feed_code) do nothing`;
  const clock = deps.clock ?? (() => performance.now());
  const before = clock();
  const claimed = await sql`
    update public.gtfs_feed f
       set storage_claim = ${mine}, storage_since = now(), storage_key = ${key}, content_hash = null, route_ids = f.route_ids || ${result.routeIds}::uuid[]
     where f.feed_code = ${code} and f.storage_claim is null
       and private.gtfs_publishing_on(${operatorId})
       and not ${onePrivate(sql, sql`${result.routeIds}::uuid[]`)}`;
  if (claimed.count === 0) {
    log.info('feed not stored: something changed while it was built', { feed: code });
    return 'retry';
  }
  if (clock() - before > CLAIM_FRESH_MS) {
    // The check above is too old. Nothing was sent, so the next look settles it.
    await sql`update public.gtfs_feed set storage_since = '-infinity' where feed_code = ${code} and storage_claim = ${mine}`;
    log.warn('feed not stored: the database answered too slowly', { feed: code });
    return 'retry';
  }
  /**
   * After a removal took over: our file may be there, or still arrive. The row
   * says so again, and never waits less than it did (a deletion may be under way).
   */
  const reclaim = (since: 'now' | '-infinity'): Promise<unknown> => sql`
    insert into public.gtfs_feed as f (feed_code, operator_id, storage_key, route_ids, storage_claim, storage_since)
    values (${code}, (select id from public.operator where id = ${operatorId}), ${key}, ${result.routeIds}::uuid[], ${mine}, ${since}::text::timestamptz)
    on conflict (feed_code) do update
      set storage_key = excluded.storage_key, route_ids = f.route_ids || excluded.route_ids, content_hash = null,
          storage_claim = excluded.storage_claim, storage_since = greatest(f.storage_since, excluded.storage_since)
      where f.storage_claim is distinct from excluded.storage_claim`;
  try {
    await bucketOf(deps, key).put(key, result.zip, sha256, { cacheControl: CACHE_CONTROL, timeoutMs: UPLOAD_TIMEOUT_MS });
  } catch (err) {
    await reclaim('now');
    throw err;
  }
  const confirmed = await sql`
    update public.gtfs_feed
       set status = 'ok', checked_at = now(), problems = ${report.problems}, findings = ${report.findings},
           version = ${result.version}, published_at = now(), licence = ${result.licence}, starts_on = ${result.from}, ends_on = ${result.to},
           size_bytes = ${result.zip.length}, sha256 = ${sha256}, content_hash = ${result.contentHash}, route_ids = ${result.routeIds}::uuid[],
           realtime = ${realtime}, storage_claim = null, storage_since = null
     where feed_code = ${code} and storage_claim = ${mine}`;
  if (confirmed.count === 0) {
    await reclaim('-infinity');
    log.info('feed not published: it was withdrawn during the upload', { feed: code });
    return 'retry';
  }
  log.info('feed built', { feed: code, version: result.version, bytes: result.zip.length, routes: result.routeIds.length });
  return 'published';
}
