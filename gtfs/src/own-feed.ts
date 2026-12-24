/**
 * Recognises a GTFS file that Buspilot itself published (server#113).
 *
 * An operator that works in Office may publish its timetable as GTFS-JP
 * (src/export), and an open catalogue may list that file. Importing it would
 * show the operator twice in the rider app's search, or show it although it
 * chose not to be listed. Its live routes come from Office; whether they are
 * in search is decided by `operator.listed_in_search` only.
 *
 * A file is ours when an operator publishes with Buspilot, the file has its
 * agency id (its corporate number, else its id; export/build.ts) and at
 * least one of its route ids (the route's GTFS id, else its row id). The
 * agency id alone is not enough: a town may publish other lines itself under
 * the same corporate number.
 */
import type postgres from 'postgres';
import { parseCsv } from './csv.ts';
import type { FeedFiles } from './feed.ts';
import { agencyIdsOf, corporateNumberOf } from './feedkey.ts';

export const OWN_FEED = 'own-feed';

function routeIdsOf(feed: FeedFiles): string[] {
  const text = feed.text.get('routes.txt');
  if (text === undefined) return [];
  try {
    return parseCsv(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).rows.map((r) => r.route_id ?? '').filter((id) => id !== '');
  } catch {
    return [];
  }
}

/** The slug of the Office operator that publishes this file with Buspilot, or null. */
export async function ownFeedOf(sql: postgres.Sql, feed: FeedFiles): Promise<string | null> {
  const ids = agencyIdsOf(feed);
  const agencies = [...new Set([...ids, ...ids.map(corporateNumberOf).filter((n) => n !== null)])];
  const routes = [...new Set(routeIdsOf(feed))];
  if (agencies.length === 0 || routes.length === 0) return null;
  const [own] = await sql<{ slug: string }[]>`
    select o.slug
      from public.operator o
      join public.gtfs_publication g on g.operator_id = o.id
     where o.source = 'office'
       and coalesce(g.corporate_number, o.id::text) = any(${agencies}::text[])
       and private.gtfs_publishing_on(o.id)
       and exists (select 1 from public.route r where r.operator_id = o.id and coalesce(r.gtfs_id, r.id::text) = any(${routes}::text[]))
     order by o.slug limit 1`;
  return own?.slug ?? null;
}
