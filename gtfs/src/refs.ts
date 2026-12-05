/**
 * Stable refs of imported routes, stops and trips (server#171):
 * `<feed key>:<GTFS id>`, the id percent-encoded as encodeURIComponent does,
 * which is the canonical form Postgres gives (private.stable_ref).
 */

export function refOf(feedKey: string, gtfsId: string): string {
  return `${feedKey}:${encodeURIComponent(gtfsId)}`;
}

/** The GTFS id of a canonical ref of the feed, or null. */
export function gtfsIdOf(ref: string, feedKey: string): string | null {
  if (!ref.startsWith(`${feedKey}:`)) return null;
  const rest = ref.slice(feedKey.length + 1);
  if (rest === '') return null;
  let id: string;
  try {
    id = decodeURIComponent(rest);
  } catch {
    return null;
  }
  return refOf(feedKey, id) === ref ? id : null;
}
