/**
 * Recognises a GTFS file that Buspilot itself published (server#113).
 *
 * An operator that works in Office may publish its timetable as GTFS-JP
 * (src/export), and an open catalogue may list that file. Importing it would
 * show the operator twice in the rider app's search, or show it although it
 * chose not to be listed. Its live routes come from Office; whether they are
 * in search is decided by `operator.listed_in_search` only.
 *
 * A file is ours when
 * - one of its route ids is the row id of an Office operator's route: a
 *   random id nobody else gives, also after the operator stopped publishing
 *   or changed its corporate number; or
 * - its only agency is an operator that publishes with Buspilot (its
 *   corporate number, else its id; export/build.ts writes one agency) and
 *   more than half of its route ids are the GTFS ids of that operator's
 *   routes. GTFS ids can be as short as `1`, and a town may publish other
 *   lines itself under the same corporate number: one in common says nothing.
 */
import type postgres from 'postgres';
import { parseCsv } from './csv.ts';
import type { FeedFiles } from './feed.ts';
import { agencyIdsOf, corporateNumberOf } from './feedkey.ts';

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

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

/** The slug of the Office operator whose timetable this file is, made by Buspilot; or null. */
export async function ownFeedOf(sql: postgres.Sql, feed: FeedFiles): Promise<string | null> {
  const routes = [...new Set(routeIdsOf(feed))];
  const rowIds = routes.filter((id) => UUID.test(id));
  if (rowIds.length > 0) {
    const [own] = await sql<{ slug: string }[]>`
      select o.slug from public.route r join public.operator o on o.id = r.operator_id
       where o.source = 'office' and r.id = any(${rowIds}::uuid[]) order by o.slug limit 1`;
    if (own) return own.slug;
  }
  const [agency, ...others] = new Set(agencyIdsOf(feed));
  if (agency === undefined || others.length > 0 || routes.length === 0) return null;
  const [own] = await sql<{ slug: string }[]>`
    select o.slug
      from public.operator o
      join public.gtfs_publication g on g.operator_id = o.id
     where o.source = 'office'
       and coalesce(g.corporate_number, o.id::text) in (${agency}, ${corporateNumberOf(agency) ?? agency})
       and private.gtfs_publishing_on(o.id)
       and 2 * (select count(distinct r.gtfs_id) from public.route r where r.operator_id = o.id and r.gtfs_id = any(${routes}::text[])) > ${routes.length}::int
     order by o.slug limit 1`;
  return own?.slug ?? null;
}
