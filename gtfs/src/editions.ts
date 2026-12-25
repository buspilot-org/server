/**
 * Editions of a route (server#498). Some publishers put the date of the
 * timetable edition in their route and trip ids, so the same line is another
 * route with each edition: `10020_3422_2_20261202` until 28 December,
 * `10020_3422_2_20261229` from the 29th. Both can be in the feed at once.
 *
 * A route's next edition, within one feed:
 * - has an id equal apart from the date in it. A stable id is no edition: its
 *   route can pause for one of another id and come back (server#504);
 * - has the same name, short name and type, and at least one identical list
 *   of stops in the same direction;
 * - starts after the route's last service day, at most MAX_GAP_DAYS later;
 *   or, when the route left the feed, came into it with the new file;
 * - is the only such route, and the route its only previous edition.
 * Anything else is no next edition: never a guess.
 */
import type { DatabaseSync } from 'node:sqlite';

/** Editions follow each other within this many days (over the year-end, a school holiday). */
export const MAX_GAP_DAYS = 31;

const DAY_MS = 86_400_000;

/** A route or trip with its first and last service day (days since 1970). */
export interface Dated {
  gtfsId: string;
  first: number;
  last: number;
}

interface Edition extends Dated {
  /** Name, short name and type. */
  line: string;
  /** Its lists of stops, each with the direction. */
  ways: ReadonlySet<string>;
}

interface TripFacts extends Dated {
  route: string;
  /** Stops, direction, start and weekdays: the same departure in another edition has the same. */
  departure: string;
  start: number;
  pattern: number;
}

export const dayOf = (date: string): number => Date.parse(`${date}T00:00:00Z`) / DAY_MS;

/** The id without the dates in it (YYYYMMDD): the same for each edition of a route, and another one for a parallel route of its name. */
export function undated(id: string): string {
  return id.replace(/(?<!\d)20\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?!\d)/g, '*');
}

/** Whether the id has a date in it, so it names an edition. */
export const isDated = (id: string): boolean => undated(id) !== id;

/** Those whose ids equal `id` apart from the date, if there are any; else all. */
export function closest<T extends Dated>(id: string, among: readonly T[]): readonly T[] {
  const stem = undated(id);
  const same = among.filter((x) => undated(x.gtfsId) === stem);
  return same.length > 0 ? same : among;
}

/** The first to start; null if another one runs at the same time as it. */
export function firstAlone<T extends Dated>(among: readonly T[]): T | null {
  const [a, b] = [...among].sort((x, y) => x.first - y.first || x.last - y.last);
  return a && !(b && b.first <= a.last) ? a : null;
}

/** The last to end; null if another one runs at the same time as it. */
function lastAlone<T extends Dated>(among: readonly T[]): T | null {
  const [a, b] = [...among].sort((x, y) => y.last - x.last || y.first - x.first);
  return a && !(b && b.last >= a.first) ? a : null;
}

const follows = (a: Dated, b: Dated): boolean => b.first > a.last && b.first - a.last <= MAX_GAP_DAYS;

const sameLine = (a: Edition, b: Edition): boolean =>
  a.gtfsId !== b.gtfsId && undated(a.gtfsId) === undated(b.gtfsId) && a.line === b.line && [...a.ways].some((w) => b.ways.has(w));

/** The routes and trips of one feed in a timetable file, with their service days. */
export class FeedEditions {
  readonly #db: DatabaseSync;
  readonly #feed: number;
  readonly #routes = new Map<string, Edition>();
  readonly #lines = new Map<string, Edition[]>();
  readonly #days: ReadonlyMap<number, { first: number; last: number; weekdays: number }>;
  readonly #calendars: ReadonlyMap<number, CalendarRow>;
  /** Trips by route, as asked for: many follows can be on one route. */
  readonly #ofRoute = new Map<string, TripFacts[]>();

  constructor(db: DatabaseSync, feed: number) {
    this.#db = db;
    this.#feed = feed;
    const calendars = calendarRows(db, feed);
    this.#calendars = new Map(calendars.map((c) => [c.id, c]));
    this.#days = calendarDays(calendars);
    const rows = db.prepare(`
      select r.gtfs_id, r.name, r.short_name, r.route_type, p.direction,
             (select group_concat(s.gtfs_id, char(10) order by ps.seq) from pattern_stop ps join stop s on s.id = ps.stop where ps.pattern = p.id) as stops,
             (select group_concat(distinct t.calendar) from trip t where t.pattern = p.id) as calendars
        from route r join pattern p on p.route = r.id
       where r.feed = ?`).all(feed) as {
      gtfs_id: string; name: string; short_name: string | null; route_type: number; direction: number | null; stops: string | null; calendars: string | null;
    }[];
    const found = new Map<string, { line: string; first: number; last: number; ways: Set<string> }>();
    for (const r of rows) {
      const days = (r.calendars ?? '').split(',').flatMap((c) => this.#days.get(Number(c)) ?? []);
      if (days.length === 0 || r.stops === null) continue;
      const e = found.get(r.gtfs_id)
        ?? { line: JSON.stringify([JSON.parse(r.name), r.short_name, r.route_type]), first: Infinity, last: -Infinity, ways: new Set<string>() };
      e.first = Math.min(e.first, ...days.map((d) => d.first));
      e.last = Math.max(e.last, ...days.map((d) => d.last));
      e.ways.add(`${String(r.direction)}\n${r.stops}`);
      found.set(r.gtfs_id, e);
    }
    for (const [gtfsId, e] of found) {
      const edition = { gtfsId, ...e };
      this.#routes.set(gtfsId, edition);
      const line = this.#lines.get(e.line);
      if (line) line.push(edition);
      else this.#lines.set(e.line, [edition]);
    }
  }

  /** The route, if it has any service day. */
  route(gtfsId: string): Edition | null {
    return this.#routes.get(gtfsId) ?? null;
  }

  /** Every route with a service day. */
  ids(): string[] {
    return [...this.#routes.keys()];
  }

  /** The other routes of the same line: id apart from the date, name, short name, type and a list of stops. */
  sameLine(e: Edition): Edition[] {
    return (this.#lines.get(e.line) ?? []).filter((x) => sameLine(e, x));
  }

  /** Whether the feed lists the route at all (also without a service day). */
  has(gtfsId: string): boolean {
    return this.#db.prepare('select 1 from route where feed = ? and gtfs_id = ?').get(this.#feed, gtfsId) !== undefined;
  }

  /** The route's next edition in this file, or null. */
  next(e: Edition): Edition | null {
    const n = firstAlone(this.sameLine(e).filter((x) => follows(e, x)));
    return n !== null && lastAlone(this.sameLine(n).filter((x) => follows(x, n)))?.gtfsId === e.gtfsId ? n : null;
  }

  /** The editions after the route, one after the other. */
  later(gtfsId: string): Edition[] {
    const out: Edition[] = [];
    // Each starts after the one before it ended, so this ends.
    for (let e = this.route(gtfsId); e !== null;) {
      e = this.next(e);
      if (e) out.push(e);
    }
    return out;
  }

  trip(gtfsId: string): TripFacts | null {
    return this.#trips('t.feed = ? and t.gtfs_id = ?', gtfsId)[0] ?? null;
  }

  tripsOfRoute(gtfsId: string): TripFacts[] {
    let trips = this.#ofRoute.get(gtfsId);
    if (!trips) this.#ofRoute.set(gtfsId, trips = this.#trips('r.feed = ? and r.gtfs_id = ?', gtfsId));
    return trips;
  }

  #trips(where: string, id: string): TripFacts[] {
    const rows = this.#db.prepare(`
      select t.gtfs_id, t.start_time, t.calendar, t.pattern, r.gtfs_id as route, p.direction,
             (select group_concat(s.gtfs_id, char(10) order by ps.seq) from pattern_stop ps join stop s on s.id = ps.stop where ps.pattern = p.id) as stops
        from trip t join pattern p on p.id = t.pattern join route r on r.id = p.route
       where ${where}`).all(this.#feed, id) as {
      gtfs_id: string; start_time: number; calendar: number; pattern: number; route: string; direction: number | null; stops: string;
    }[];
    return rows.flatMap((t) => {
      const days = this.#days.get(t.calendar);
      return days ? [{
        gtfsId: t.gtfs_id, first: days.first, last: days.last, route: t.route, start: t.start_time, pattern: t.pattern,
        departure: JSON.stringify([t.direction, t.stops, t.start_time, days.weekdays]),
      }] : [];
    });
  }

  /** Whether the trip runs on the day. */
  tripRunsOn(gtfsId: string, day: number): boolean {
    const t = this.#db.prepare('select calendar from trip where feed = ? and gtfs_id = ?').get(this.#feed, gtfsId) as { calendar: number } | undefined;
    const c = t && this.#calendars.get(t.calendar);
    return c !== undefined && runsOn(c, day);
  }
}

/**
 * The edition in `now` that a route of the previous file `old`, which left
 * the feed, goes on in; null if there is none for sure.
 */
export function editionAfterLeaving(gtfsId: string, old: FeedEditions, now: FeedEditions): Edition | null {
  let e = old.route(gtfsId);
  if (e === null) return null;
  // Known already from the previous file.
  for (const n of old.later(gtfsId)) {
    if (now.has(n.gtfsId)) return now.route(n.gtfsId);
    e = n;
  }
  const last = e;
  // New with this file. Its days may overlap those the previous file had planned.
  const n = firstAlone(now.sameLine(last).filter((x) => !old.has(x.gtfsId) && x.first >= last.first && x.first - last.last <= MAX_GAP_DAYS));
  if (n === null) return null;
  // Another route could go on in it as well: one that left at the same time, or one still in the feed.
  const rivals = [
    ...old.sameLine(n).filter((x) => !now.has(x.gtfsId) && x.last >= last.first),
    ...now.sameLine(n).filter((x) => follows(x, n)),
  ];
  return lastAlone(rivals)?.gtfsId === last.gtfsId ? n : null;
}

interface CalendarRow { id: number; weekdays: number; first: number; last: number; added: [number, number][]; removed: [number, number][] }

const within = (ranges: readonly [number, number][], day: number): boolean => ranges.some(([a, b]) => a <= day && day <= b);

/** Bit 0 Monday … bit 6 Sunday. 1970-01-01 was a Thursday. */
export const weekdayBit = (day: number): number => 1 << ((day + 3) % 7);

function runsOn(c: CalendarRow, day: number): boolean {
  if (within(c.added, day)) return true;
  return day >= c.first && day <= c.last && (c.weekdays & weekdayBit(day)) !== 0 && !within(c.removed, day);
}

function calendarRows(db: DatabaseSync, feed: number): CalendarRow[] {
  const out = new Map<number, CalendarRow>();
  for (const c of db.prepare('select id, weekdays, start_date, end_date from calendar where feed = ?').all(feed) as { id: number; weekdays: number; start_date: string; end_date: string }[]) {
    out.set(c.id, { id: c.id, weekdays: c.weekdays, first: dayOf(c.start_date), last: dayOf(c.end_date), added: [], removed: [] });
  }
  for (const x of db.prepare(`
      select x.calendar, x.start_date, x.end_date, x.type from calendar_exception x join calendar c on c.id = x.calendar where c.feed = ?`)
    .all(feed) as { calendar: number; start_date: string; end_date: string; type: 'added' | 'removed' }[]) {
    out.get(x.calendar)?.[x.type].push([dayOf(x.start_date), dayOf(x.end_date)]);
  }
  return [...out.values()];
}

/** First and last service day of each calendar that has one, and its weekdays (of its dates, for one of single dates). */
function calendarDays(calendars: readonly CalendarRow[]): Map<number, { first: number; last: number; weekdays: number }> {
  const out = new Map<number, { first: number; last: number; weekdays: number }>();
  for (const c of calendars) {
    let from = Math.min(c.first, ...c.added.map(([a]) => a));
    let to = Math.max(c.last, ...c.added.map(([, b]) => b));
    while (from <= to && !runsOn(c, from)) from++;
    while (to >= from && !runsOn(c, to)) to--;
    if (from > to) continue;
    let { weekdays } = c;
    if (weekdays === 0) {
      for (const [a, b] of c.added) for (let d = a; d <= b && d < a + 7; d++) weekdays |= weekdayBit(d);
    }
    out.set(c.id, { first: from, last: to, weekdays });
  }
  return out;
}
