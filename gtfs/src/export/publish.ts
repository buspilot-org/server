/**
 * Keeps one stored GTFS-JP file per operator that publishes (server#44):
 * builds and checks it, replaces the stored one only with a good one, and
 * removes it when publishing is switched off or the operator is deleted.
 * When this runs is publisher.ts's business.
 *
 * The files are in the service's private bucket under exports/; they get a
 * public address in a later step.
 */
import type postgres from 'postgres';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { Storage } from '../storage.ts';
import { checkKey, sha256Hex } from '../storage.ts';
import type { ToolConfig } from '../validate.ts';
import { exportOperator } from './export.ts';

export interface PublishDeps {
  sql: postgres.Sql;
  storage: Storage;
  tools: ToolConfig;
  log: Logger;
  now?: () => Date;
}

/** `retry`: our checks could not run, which says nothing about the timetable. */
export type Outcome = 'published' | 'unchanged' | 'blocked' | 'off' | 'retry';

/** More than staff would work through; the rest shows up in the next build. */
const MAX_LISTED = 500;

export const exportKey = (feedCode: string): string => checkKey(`exports/${feedCode}/gtfs.zip`);

/** Operators that publish now. */
export async function publishingOperators(sql: postgres.Sql): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    select operator_id as id from public.gtfs_publication where private.gtfs_publishing_on(operator_id) order by operator_id`;
  return rows.map((r) => r.id);
}

/**
 * Removes the stored files that must not be there: of operators that no
 * longer publish or no longer exist, and files with a route that is no longer
 * public or was deleted (a route that is only switched off is out of date,
 * not private). Returns the operators whose file has to be built again; one
 * failure does not hold up the others.
 */
export async function removeWithdrawn({ sql, storage, log }: PublishDeps): Promise<{ rebuild: string[]; failed: boolean }> {
  const rows = await sql<{ code: string; key: string | null; operator: string | null; on: boolean }[]>`
    select * from (
      select f.feed_code as code, f.storage_key as key, f.operator_id as operator,
             exists (select from public.gtfs_publication g where g.feed_code = f.feed_code and private.gtfs_publishing_on(g.operator_id)) as on,
             f.storage_key is not null and exists (
               select from unnest(f.route_ids) x(id)
                 left join public.route r on r.id = x.id
                 left join public.operator o on o.id = r.operator_id
                where coalesce(r.visibility, o.default_visibility) is distinct from 'public') as private
        from public.gtfs_feed f
    ) q where not q.on or q.private`;
  const rebuild: string[] = [];
  let failed = false;
  for (const { code, key, operator, on } of rows) {
    try {
      if (key !== null) {
        // First forget what the file holds: if this stops half-way, the next build stores it anew.
        await sql`update public.gtfs_feed set content_hash = null where feed_code = ${code}`;
        await storage.delete(key);
      }
      if (on) {
        await sql`
          update public.gtfs_feed set status = 'pending', storage_key = null, version = null, published_at = null, licence = null, starts_on = null,
                 ends_on = null, size_bytes = null, sha256 = null, route_ids = '{}'
           where feed_code = ${code}`;
        if (operator !== null) rebuild.push(operator);
      } else {
        await sql`delete from public.gtfs_feed where feed_code = ${code}`;
      }
      log.info(on ? 'feed removed: it has a route that is no longer public' : 'feed withdrawn', { feed: code });
    } catch (err) {
      failed = true;
      log.error('removing a feed failed', { feed: code, error: errorMessage(err) });
    }
  }
  return { rebuild, failed };
}

/** Builds and stores one operator's file. removeWithdrawn() goes first (publisher.ts). */
export async function publishOperator(deps: PublishDeps, operatorId: string): Promise<Outcome> {
  const { sql, storage, tools, log } = deps;
  const [state] = await sql<{ code: string; on: boolean; status: string | null; hash: string | null }[]>`
    select g.feed_code as code, private.gtfs_publishing_on(g.operator_id) as on, f.status, f.content_hash as hash
      from public.gtfs_publication g
      left join public.gtfs_feed f on f.feed_code = g.feed_code
     where g.operator_id = ${operatorId}`;
  if (!state?.on) return 'off';
  const { code } = state;
  const result = await exportOperator(sql, operatorId, tools, deps.now?.() ?? new Date(), state.status === 'ok' ? state.hash : null);
  if (!result) return 'off';

  if (result.unchanged) {
    await sql`update public.gtfs_feed set checked_at = now(), licence = ${result.licence} where feed_code = ${code}`;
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

  const key = exportKey(code);
  const sha256 = sha256Hex(result.zip);
  // The row first, so that a stored file is always known. Until the upload is
  // confirmed either file may be there: the routes of both, and no hash, so
  // that the next build doesn't take it for unchanged.
  await sql`
    insert into public.gtfs_feed as f (feed_code, operator_id, storage_key, route_ids)
    values (${code}, ${operatorId}, ${key}, ${result.routeIds}::uuid[])
    on conflict (feed_code) do update set storage_key = excluded.storage_key, content_hash = null, route_ids = f.route_ids || excluded.route_ids`;
  await storage.put(key, result.zip, sha256);
  await sql`
    update public.gtfs_feed
       set status = 'ok', checked_at = now(), problems = ${report.problems}, findings = ${report.findings},
           version = ${result.version}, published_at = now(), licence = ${result.licence}, starts_on = ${result.from}, ends_on = ${result.to},
           size_bytes = ${result.zip.length}, sha256 = ${sha256}, content_hash = ${result.contentHash}, route_ids = ${result.routeIds}::uuid[]
     where feed_code = ${code}`;
  log.info('feed built', { feed: code, version: result.version, bytes: result.zip.length, routes: result.routeIds.length });
  return 'published';
}
