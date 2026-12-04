/**
 * The database's size limits for what the import writes (server#98, the
 * migration input_limits.sql), and cutting text to them (server#134).
 *
 * The database counts characters as Unicode code points (char_length), so
 * lengths here are code points too, not UTF-16 units. A text over its limit
 * is cut on a grapheme boundary (never inside a surrogate pair, a kana with
 * a combining mark or an emoji sequence) and ends in "…", so a reader sees
 * that something is missing. One odd value no longer rolls back the import
 * of the whole feed.
 */
import type { Texts } from './translations.ts';

export const limits = {
  /** operator, route and stop names, trip headsigns: per language. */
  name: 500,
  routeShortName: 100,
  patternName: 200,
  /** service_calendar.name: the service_id, cut. */
  calendarName: 200,
  platformCode: 50,
  /** route, stop, trip, calendar and shape ids. Longer ones are skipped, not cut. */
  gtfsId: 255,
  /** Languages per name. */
  languages: 10,
  /** Stops per pattern (pattern_stop rows). */
  patternStops: 500,
} as const;

const ELLIPSIS = '…';
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Length as the database counts it (char_length: code points). */
export function charLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++, n++) {
    const c = s.charCodeAt(i);
    // A high surrogate followed by a low one is one code point.
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
  }
  return n;
}

/**
 * `s` with at most `max` code points: unchanged when it fits, otherwise cut
 * on a grapheme boundary and ended with "…" (when `max` leaves room for more
 * than the "…" alone).
 */
export function cutText(s: string, max: number): string {
  // UTF-16 length ≥ code points: most texts are decided without counting.
  if (s.length <= max || charLength(s) <= max) return s;
  const room = max >= 2 ? max - 1 : max;
  let out = '';
  let n = 0;
  for (const { segment } of segmenter.segment(s)) {
    const len = charLength(segment);
    if (n + len > room) break;
    out += segment;
    n += len;
  }
  return max >= 2 ? out + ELLIPSIS : out;
}

/** Languages kept first when a name has more than the limit. */
const PREFERRED = ['ja', 'en', 'ja-Hrkt'];

/**
 * At most `limits.languages` languages, ja and en (then ja-Hrkt) first, the
 * others in the order the feed gave them. `dropped` lists the languages left out.
 */
export function limitLanguages(texts: Texts): { texts: Texts; dropped: string[] } {
  const langs = Object.keys(texts);
  if (langs.length <= limits.languages) return { texts, dropped: [] };
  const ordered = [...PREFERRED.filter((l) => l in texts), ...langs.filter((l) => !PREFERRED.includes(l))];
  const keep = new Set(ordered.slice(0, limits.languages));
  const out: Texts = {};
  for (const l of langs) if (keep.has(l)) out[l] = texts[l] ?? '';
  return { texts: out, dropped: langs.filter((l) => !keep.has(l)) };
}
