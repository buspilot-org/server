/**
 * The period a feed file covers and its version text, read from
 * feed_info.txt, else from calendar.txt / calendar_dates.txt.
 *
 * `startsOn` decides when a next timetable is switched in. Publishers often
 * leave the old file's calendars running past the new file's start (seen on
 * gtfs-data.jp: old calendars to March, the next file starting in December),
 * so the switch goes by the new file's start, never by the old one's end.
 */
import { CsvError, parseCsv } from './csv.ts';
import type { FeedFiles } from './feed.ts';

export interface FeedPeriod {
  startsOn: string | null;
  endsOn: string | null;
  feedVersion: string | null;
}

/** YYYYMMDD → YYYY-MM-DD, or null if not a real date. */
export function gtfsDate(s: string | undefined): string | null {
  if (!s || !/^\d{8}$/.test(s)) return null;
  const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(iso) ? iso : null;
}

/** Like readPeriod, but a file that can't be parsed gives no period instead of an error. */
export function feedPeriod(feed: FeedFiles): FeedPeriod & { unreadable: boolean } {
  try {
    return { ...readPeriod(feed), unreadable: false };
  } catch (err) {
    if (err instanceof CsvError) return { startsOn: null, endsOn: null, feedVersion: null, unreadable: true };
    throw err;
  }
}

function readPeriod(feed: FeedFiles): FeedPeriod {
  let startsOn: string | null = null;
  let endsOn: string | null = null;
  let feedVersion: string | null = null;
  const info = feed.text.get('feed_info.txt');
  if (info) {
    const row = parseCsv(info).rows[0];
    if (row) {
      startsOn = gtfsDate(row.feed_start_date);
      endsOn = gtfsDate(row.feed_end_date);
      feedVersion = row.feed_version ? row.feed_version.slice(0, 500) : null;
    }
  }
  if (!startsOn || !endsOn) {
    const dates: string[] = [];
    const cal = feed.text.get('calendar.txt');
    if (cal) {
      for (const r of parseCsv(cal).rows) {
        const a = gtfsDate(r.start_date);
        const b = gtfsDate(r.end_date);
        if (a) dates.push(a);
        if (b) dates.push(b);
      }
    }
    const cd = feed.text.get('calendar_dates.txt');
    if (cd) {
      for (const r of parseCsv(cd).rows) {
        const d = gtfsDate(r.date);
        if (d && r.exception_type === '1') dates.push(d);
      }
    }
    dates.sort();
    startsOn ??= dates[0] ?? null;
    endsOn ??= dates[dates.length - 1] ?? null;
  }
  return { startsOn, endsOn, feedVersion };
}
