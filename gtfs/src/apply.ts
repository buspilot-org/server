/**
 * Applies a feed's version (server#46, server#175): the feed's read-only
 * operator is created or renamed, in one transaction with marking the
 * version active.
 *
 * The timetable itself is not written to Postgres any more (server#175): it
 * lives in the feed's timetable file (timetables.ts), and rider data refers
 * to its routes, stops and trips by ref. When a version drops a stop, route
 * or trip, the follows of it are ended when the next build is published
 * (follows.ts).
 */
import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { cutText, limits } from './limits.ts';
import type { ImportModel } from './model.ts';
import type { Texts } from './translations.ts';

/** Every imported operator's time zone (GTFS-JP feeds are all in Japan). */
export const IMPORT_TIMEZONE = 'Asia/Tokyo';

export interface FeedInfo {
  sourceId: string;
  organizationId: string;
  feedId: string;
  feedName: string | null;
  operatorId: string | null;
}

export interface ApplyResult {
  operatorId: string;
  counts: { stops: number; routes: number; trips: number; patterns: number };
}

function slugPart(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** gtfs-<org>-<feed>, at most 63 characters, valid for operator.slug. */
export function operatorSlug(organizationId: string, feedId: string, salt = ''): string {
  const base = `gtfs-${slugPart(organizationId)}-${slugPart(feedId)}`.replace(/-+/g, '-').replace(/-$/, '');
  const hash = createHash('sha256').update(`${organizationId}/${feedId}${salt}`).digest('hex').slice(0, 6);
  if (salt === '' && base.length <= 63) return base;
  return `${base.slice(0, 56).replace(/-+$/, '')}-${hash}`;
}

/** The imported operator's name: the feed's one agency, else the repository's feed name. */
export function operatorName(model: Pick<ImportModel, 'agencyName'>, feed: Pick<FeedInfo, 'feedName' | 'organizationId' | 'feedId'>): Texts {
  // The fallback comes from the repository's listing, not the feed: cut quietly to the name limit.
  return model.agencyName ?? { ja: cutText(feed.feedName ?? `${feed.organizationId}/${feed.feedId}`, limits.name) };
}

// The name is plain JSON already (an object of strings).
const json = (sql: Pick<postgres.Sql, 'json'>, v: unknown) => sql.json(v as postgres.JSONValue);

export interface ApplyOptions {
  /** Runs in the same transaction: the importer marks the version active there. */
  onApplied?: (tx: postgres.TransactionSql, result: ApplyResult) => Promise<void>;
}

export async function applyModel(sql: postgres.Sql, feed: FeedInfo, model: ImportModel, options: ApplyOptions = {}): Promise<ApplyResult> {
  const counts = { stops: model.stops.length, routes: model.routes.length, trips: model.trips.length, patterns: model.patterns.length };
  return await sql.begin(async (tx) => {
    // Read the operator again under the lock: another run may have created it.
    const [locked] = await tx<{ operator_id: string | null }[]>`
      select operator_id from public.gtfs_source where id = ${feed.sourceId} for update`;
    let op = locked?.operator_id ?? null;
    const name = operatorName(model, feed);
    if (op === null) {
      let slug = operatorSlug(feed.organizationId, feed.feedId);
      for (let salt = 1; ; salt++) {
        const [taken] = await tx<{ n: number }[]>`
          select ((select count(*) from public.operator where slug = ${slug})
                + (select count(*) from public.operator_slug_history where slug = ${slug}))::int as n`;
        if ((taken?.n ?? 0) === 0) break;
        if (salt > 20) throw new Error(`no free operator slug for ${feed.organizationId}/${feed.feedId}`);
        slug = operatorSlug(feed.organizationId, feed.feedId, `-${String(salt)}`);
      }
      const [row] = await tx<{ id: string }[]>`
        insert into public.operator (slug, name, timezone, languages, default_visibility, source, plan)
        values (${slug}, ${json(tx, name)}, ${IMPORT_TIMEZONE}, '{ja,en}', 'public', 'import', 'import')
        returning id`;
      if (!row) throw new Error('operator insert returned no row');
      op = row.id;
      await tx`update public.gtfs_source set operator_id = ${op} where id = ${feed.sourceId}`;
    } else {
      // Never write into an operator that is no longer an import (e.g. claimed by its real operator).
      const [o] = await tx<{ source: string }[]>`select source from public.operator where id = ${op} for update`;
      if (o?.source !== 'import') throw new Error(`operator of ${feed.organizationId}/${feed.feedId} is not an imported operator any more`);
      await tx`update public.operator set name = ${json(tx, name)} where id = ${op} and name is distinct from ${json(tx, name)}`;
    }
    const result: ApplyResult = { operatorId: op, counts };
    await options.onApplied?.(tx, result);
    return result;
  });
}
