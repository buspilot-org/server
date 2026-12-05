/**
 * Stable ids of imported routes, stops and trips (server#171): `<feed
 * key>:<GTFS id>`, the GTFS id encoded like encodeURIComponent. They don't
 * depend on database rows, so they stay the same when imported timetables
 * move to SQLite files (server#159); rider data will refer to them instead of
 * row uuids. The feed key is gtfs_source.feed_key, `<corporate number>-<feed
 * name>` (the datamodels.jp convention; the full URN is
 * `urn:ngsi-ld:<Type>:<ref>`).
 *
 * Undefined for an office operator's rows and for a feed without a key yet.
 */
export function stableRef(feedKey: string | null | undefined, gtfsId: string | null | undefined): string | undefined {
  if (!feedKey || !gtfsId) return undefined;
  return `${feedKey}:${encodeURIComponent(gtfsId)}`;
}

/**
 * A ref's feed key and GTFS id, or undefined if it is not a ref stableRef
 * makes (only the canonical form names a row, as private.ref_gtfs_id in
 * Postgres). Feed keys have no colon, so the first colon splits.
 */
export function parseRef(ref: string): { feedKey: string; gtfsId: string } | undefined {
  const i = ref.indexOf(':');
  if (i <= 0 || i === ref.length - 1) return undefined;
  const feedKey = ref.slice(0, i);
  let gtfsId: string;
  try {
    gtfsId = decodeURIComponent(ref.slice(i + 1));
  } catch {
    return undefined;
  }
  return stableRef(feedKey, gtfsId) === ref ? { feedKey, gtfsId } : undefined;
}
