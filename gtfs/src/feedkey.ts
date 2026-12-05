/**
 * Feed keys (server#171): a stable name for an imported feed that doesn't
 * depend on database rows or on the source it came from, so the ids of its
 * routes, stops and trips (`<feedKey>:<GTFS id>`) stay the same when its
 * timetables move to SQLite files (server#159) or the same feed comes from a
 * second source (server#161).
 *
 * The convention of datamodels.jp's transit models: `<corporate number>-<feed
 * name>`, e.g. `8000020282049-guruttonamaze`. The corporate number
 * (法人番号) is the publisher's; GTFS-JP recommends it as `agency_id`,
 * sometimes with a `_n` suffix for a second agency of the same publisher.
 * The feed name is the provider's feed id. A feed whose agency ids don't give
 * one valid number (none, several, or a typo) needs a mapping in
 * sources.json (`feed_keys`).
 *
 * A key is pinned when first set (importer.ts): riders' follows will refer to
 * it, so a later file that would give another key keeps the old one.
 */
import { parseCsv } from './csv.ts';
import type { FeedFiles } from './feed.ts';
import { listZip, readEntry } from './zip.ts';

/** `<13 digits>-<name>`; the name in the characters ids may use unencoded. */
export const FEED_KEY = /^[0-9]{13}-[a-z0-9._~-]{1,80}$/;

/**
 * Whether `s` is a corporate number: 13 digits whose first is the check
 * digit, 9 − (Σ digit × 1 or 2, alternating from the right) mod 9 over the
 * other 12 (National Tax Agency).
 */
export function isCorporateNumber(s: string): boolean {
  if (!/^[0-9]{13}$/.test(s)) return false;
  let sum = 0;
  for (let n = 1; n <= 12; n++) sum += Number(s[13 - n]) * (n % 2 === 1 ? 1 : 2);
  return Number(s[0]) === 9 - (sum % 9);
}

/** The corporate number an agency id carries (`8000020282049` or `8000020282049_2`), or null. */
export function corporateNumberOf(agencyId: string): string | null {
  const m = /^([0-9]{13})(?:_[0-9]{1,3})?$/.exec(agencyId.trim());
  return m?.[1] !== undefined && isCorporateNumber(m[1]) ? m[1] : null;
}

/** Whether `key` is a feed key whose number part is a corporate number. */
export function isFeedKey(key: string): boolean {
  return FEED_KEY.test(key) && isCorporateNumber(key.slice(0, 13));
}

function idsIn(text: string | undefined): string[] {
  if (text === undefined) return [];
  try {
    return parseCsv(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).rows.map((r) => r.agency_id ?? '').filter((id) => id !== '');
  } catch {
    return [];
  }
}

/** The agency ids of a feed (empty if agency.txt is missing or unreadable). */
export function agencyIdsOf(feed: FeedFiles): string[] {
  return idsIn(feed.text.get('agency.txt'));
}

/**
 * The agency ids in a zip, inflating agency.txt only: for a feed in use that
 * still has no key (importer.ts backfill), checked on every daily run. Empty
 * if the zip or the file can't be read.
 */
export function agencyIdsOfZip(zip: Buffer): string[] {
  try {
    const entry = listZip(zip).find((e) => e.name === 'agency.txt' || e.name.endsWith('/agency.txt'));
    return entry ? idsIn(new TextDecoder('utf-8', { fatal: true }).decode(readEntry(zip, entry))) : [];
  } catch {
    return [];
  }
}

export type FeedKeyResult =
  | { key: string; from: 'agency' | 'sources' }
  | { key: null; reason: string };

/**
 * The feed key of a feed: the mapping in sources.json if there is one, else
 * the corporate number all its agencies share plus the provider's feed id.
 */
export function deriveFeedKey(agencyIds: readonly string[], feedId: string, mapped: string | undefined): FeedKeyResult {
  if (mapped !== undefined) return { key: mapped, from: 'sources' };
  const name = feedId.toLowerCase();
  if (!/^[a-z0-9._~-]{1,80}$/.test(name)) return { key: null, reason: `feed id ${JSON.stringify(feedId)} can't be a feed name` };
  if (agencyIds.length === 0) return { key: null, reason: 'no agency_id to take the corporate number from' };
  const numbers = new Set(agencyIds.map(corporateNumberOf));
  if (numbers.has(null)) {
    const bad = agencyIds.find((id) => corporateNumberOf(id) === null) ?? '';
    return { key: null, reason: `agency_id ${JSON.stringify(bad)} is not a corporate number` };
  }
  if (numbers.size > 1) return { key: null, reason: `agencies with ${String(numbers.size)} different corporate numbers` };
  const [number] = numbers;
  return { key: `${String(number)}-${name}`, from: 'agency' };
}
