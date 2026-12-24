/**
 * A publisher's live data on our timetable (server#47): which trip of the
 * timetable file runs on which day, how late it is at each stop still
 * ahead, and where the bus is.
 *
 * What the publisher says is taken as it is: its predictions already know
 * its buses. Nothing is worked out from positions. But it is only used where
 * it fits our timetable:
 *
 * - A trip is found by its `trip_id`. One the file doesn't have (another
 *   version of the timetable) is left out and counted, and so is an extra
 *   run (added, unscheduled, duplicated, new): its `trip_id` may be that of
 *   the scheduled trip it copies. Of two entries for the same run the newer
 *   counts, and of two as old the one that isn't a cancellation.
 * - The service day is `start_date`, if the trip runs that day. Many feeds
 *   leave it out: then it is the day, of yesterday, today and tomorrow, on
 *   which the trip runs and whose times are nearest to what the feed says
 *   (its predicted times, else now); further away than MAX_AWAY_S is none.
 * - A stop is found by `stop_sequence`, and its `stop_id` must agree; else
 *   by a `stop_id` the trip serves once.
 * - Times are kept as delays against the timetable. A delay counts for the
 *   following stops until the next one given, as GTFS-Realtime says.
 *   Delays outside MIN_DELAY_S to MAX_DELAY_S are left out.
 * - A stop is behind the bus once its newest position, if that still counts,
 *   names a later one as the current stop, or its predicted departure is
 *   over by the feed's own time. Many feeds
 *   leave out the stops behind: a stop before the first one given counts as
 *   behind if, with that one's delay, it would have been left by now.
 * - A stop listed after the one a fresh vehicle names is still ahead, even
 *   if its predicted time is just over (true of a quarter of the next stops
 *   in Toyama's feeds), but no longer than MAX_OVERDUE_S: at the end of a trip
 *   some vehicles go on naming the last stop but one. The stop named itself is "on its way to" by the
 *   standard, but most publishers name the one the bus left last: it is
 *   ahead only if it is the first one listed, with those behind left out.
 */
import { addDays } from '../alerts/timetable.ts';
import { localDate, serviceDayStart } from '../core/time.ts';
import type { RtFeed, RtTrip, RtTripUpdate, RtVehicle } from './read.ts';
import type { FilePattern, FileTrip, PublisherTimetable } from './timetable.ts';

export const MAX_AWAY_S = 3 * 3600;
export const MIN_DELAY_S = -30 * 60;
export const MAX_DELAY_S = 6 * 3600;
/** A clock this far ahead of ours is wrong (s). */
export const MAX_AHEAD_S = 120;
/** Live data older than this does not count (s): a few missed updates of a slow feed, no more. */
export const PUBLISHER_STALE_S = 180;
/** Entries of a file looked up in the timetable: ten times the buses of the largest operators, and a fraction of a second. */
const MAX_ENTRIES = 20_000;
/** A stop the bus hasn't reached by its vehicle is "due" for this long after its predicted departure (s); then it was missed, or the trip is over. */
const MAX_OVERDUE_S = 180;
const DAY_MS = 24 * 3600_000;

export interface PublisherStop {
  /** Seconds late (negative: early) at arrival and departure; null: not known. */
  arrivalDelayS: number | null;
  departureDelayS: number | null;
  /** The bus does not stop here today. */
  skipped: boolean;
  /** The bus has been here or gone past. */
  passed: boolean;
}

export interface PublisherPosition { lon: number; lat: number; heading: number | null; speedKmh: number | null; at: Date }

export interface PublisherTrip {
  /** The trip's ref; with the service date it names the run. */
  ref: string;
  serviceDate: string;
  startTimeS: number;
  /** Midnight of the service day, as GTFS counts (ms). */
  dayStartMs: number;
  pattern: FilePattern;
  cancelled: boolean;
  /** By place in `pattern.stops`. */
  stops: PublisherStop[];
  /** Some stop ahead has a predicted time. */
  predicted: boolean;
  position: PublisherPosition | null;
  /** The place of the stop a fresh vehicle names: the one it left last, or is on its way to; null: none. */
  vehiclePlace: number | null;
  /** When the publisher worked out the delays or the cancellation; null: only a position. */
  predictedAt: Date | null;
}

/** Runs of one feed: more than all trips of the largest operators on the road at once. */
export const MAX_RUNS = 10_000;

export interface MatchCounts { trips: number; unknownTrips: number; extraTrips: number; wrongDay: number; unknownStops: number; oddTimes: number }

export interface Matched { trips: Map<string, PublisherTrip>; counts: MatchCounts }

/** `<trip ref>@<service date>`: a run of an imported trip, where Office trips have a trip instance. */
export function runId(ref: string, serviceDate: string): string {
  return `${ref}@${serviceDate}`;
}

const CANCELED = 3;
const DELETED = 7;
/** Added, unscheduled, duplicated, new. */
const EXTRA: ReadonlySet<number> = new Set([1, 2, 6, 8]);

interface Day { date: string; startMs: number }

function serviceDay(trip: FileTrip, d: RtTrip, days: readonly Day[], refMs: number): Day | undefined {
  if (d.startDate !== undefined && d.startDate !== '') {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(d.startDate);
    const date = m ? `${m[1] ?? ''}-${m[2] ?? ''}-${m[3] ?? ''}` : null;
    const day = days.find((x) => x.date === date);
    return day && trip.runs(day.date) ? day : undefined;
  }
  let best: { day: Day; away: number } | undefined;
  const last = trip.pattern.stops[trip.pattern.stops.length - 1];
  for (const day of days) {
    if (!trip.runs(day.date)) continue;
    const start = day.startMs + trip.startTimeS * 1000;
    const end = start + (last?.arrivalOffsetS ?? 0) * 1000;
    const away = refMs < start ? start - refMs : refMs > end ? refMs - end : 0;
    if (away <= MAX_AWAY_S * 1000 && (best === undefined || away < best.away)) best = { day, away };
  }
  return best?.day;
}

/** The place in the pattern a stop time or position names; undefined: none, or not clear. */
function placeOf(p: FilePattern, sequence: number | undefined, stopId: string | undefined): number | undefined {
  const id = stopId === '' ? undefined : stopId;
  if (sequence !== undefined) {
    const i = p.stops.findIndex((s) => s.sequence === sequence);
    if (i >= 0 && (id === undefined || p.stops[i]?.gtfsId === id)) return i;
  }
  if (id === undefined) return undefined;
  const i = p.stops.findIndex((s) => s.gtfsId === id);
  return i >= 0 && !p.stops.some((s, n) => n > i && s.gtfsId === id) ? i : undefined;
}

const plausible = (s: number): boolean => s >= MIN_DELAY_S && s <= MAX_DELAY_S;

export class Matcher {
  readonly #timetable: PublisherTimetable;
  constructor(timetable: PublisherTimetable) {
    this.#timetable = timetable;
  }

  /** What the feed's last files say now. Files that are too old are the caller's business (poller.ts). */
  match(feedKey: string, timezone: string, files: { tripUpdates?: RtFeed | null; vehiclePositions?: RtFeed | null }, now: Date): Matched {
    const today = localDate(now, timezone);
    const days = [-1, 0, 1].map((n) => addDays(today, n)).map((date) => ({ date, startMs: serviceDayStart(date, timezone).getTime() }));
    const out: Matched = { trips: new Map(), counts: { trips: 0, unknownTrips: 0, extraTrips: 0, wrongDay: 0, unknownStops: 0, oddTimes: 0 } };
    /** `ref`: a time the feed gives for the trip (ms), to find its day. */
    const runOf = (d: RtTrip | undefined, ref: number): PublisherTrip | undefined => {
      if (!d?.tripId) return undefined;
      if (EXTRA.has(d.scheduleRelationship ?? 0)) { out.counts.extraTrips++; return undefined; }
      const trip = this.#timetable.trip(feedKey, d.tripId);
      if (!trip) { out.counts.unknownTrips++; return undefined; }
      const day = serviceDay(trip, d, days, ref);
      if (!day) { out.counts.wrongDay++; return undefined; }
      const id = runId(trip.ref, day.date);
      let run = out.trips.get(id);
      if (!run) {
        if (out.trips.size >= MAX_RUNS) return undefined;
        run = {
          ref: trip.ref, serviceDate: day.date, startTimeS: trip.startTimeS, dayStartMs: day.startMs, pattern: trip.pattern, cancelled: false,
          stops: blankStops(trip.pattern), predicted: false, position: null, vehiclePlace: null, predictedAt: null,
        };
        out.trips.set(id, run);
        out.counts.trips++;
      }
      return run;
    };
    const tu = files.tripUpdates;
    /** Runs an entry was applied to, with its time (s). */
    const applied = new Map<PublisherTrip, number>();
    /** The place of the first stop each run's entry lists. */
    const listedFrom = new Map<PublisherTrip, number>();
    let entries = 0;
    for (const e of tu?.entity ?? []) {
      if (!e.tripUpdate) continue;
      if (++entries > MAX_ENTRIES) break;
      const u = e.tripUpdate;
      // A time far from now is a mistake of the feed, and must not decide the day.
      const first = u.stopTimeUpdate.map((s) => (s.arrival?.time ?? s.departure?.time ?? 0) * 1000).find((t) => Math.abs(t - now.getTime()) < DAY_MS);
      const run = runOf(u.trip, first ?? now.getTime());
      if (!run) continue;
      const headerAt = tu?.header.timestamp ?? 0;
      // A trip's own time that is ahead is as wrong as a file's (poller.ts).
      const ownAt = u.timestamp !== undefined && u.timestamp * 1000 <= now.getTime() + MAX_AHEAD_S * 1000 ? u.timestamp : undefined;
      const saidAt = ownAt ?? headerAt;
      const before = applied.get(run);
      if (before !== undefined) {
        if (saidAt < before || (saidAt === before && isCancelled(u))) continue;
        run.stops = blankStops(run.pattern);
        run.cancelled = false;
      }
      applied.set(run, saidAt);
      applyUpdate(run, u, (tu?.header.timestamp ?? now.getTime() / 1000) * 1000, out.counts);
      const firstStop = u.stopTimeUpdate[0];
      const place = firstStop && placeOf(run.pattern, firstStop.stopSequence, firstStop.stopId);
      if (place === undefined) listedFrom.delete(run);
      else listedFrom.set(run, place);
      // A cancellation holds as long as the feed says it, whenever it was decided.
      const at = (run.cancelled ? undefined : ownAt) ?? headerAt;
      run.predictedAt = new Date(Math.min(at * 1000, now.getTime()));
    }
    const vp = files.vehiclePositions;
    /** The newest vehicle of each run, with its time (ms). */
    const newest = new Map<PublisherTrip, { v: RtVehicle; at: number }>();
    entries = 0;
    for (const e of vp?.entity ?? []) {
      const at = (e.vehicle?.timestamp ?? vp?.header.timestamp ?? 0) * 1000;
      if (!e.vehicle || at === 0 || at > now.getTime() + MAX_AHEAD_S * 1000) continue;
      if (++entries > MAX_ENTRIES) break;
      // Its own time decides the day: a bus still listed since last night ran yesterday's trip.
      const run = runOf(e.vehicle.trip, at);
      if (run && at > (newest.get(run)?.at ?? 0)) newest.set(run, { v: e.vehicle, at });
    }
    for (const [run, { v, at }] of newest) applyVehicle(run, v, at, now, listedFrom.get(run));
    for (const run of out.trips.values()) run.predicted = run.stops.some((s) => !s.passed && !s.skipped && (s.arrivalDelayS ?? s.departureDelayS) !== null);
    return out;
  }
}

function blankStops(p: FilePattern): PublisherStop[] {
  return p.stops.map(() => ({ arrivalDelayS: null, departureDelayS: null, skipped: false, passed: false }));
}

function isCancelled(u: RtTripUpdate): boolean {
  const relation = u.trip?.scheduleRelationship ?? 0;
  return relation === CANCELED || relation === DELETED;
}

function applyUpdate(run: PublisherTrip, u: RtTripUpdate, feedMs: number, counts: MatchCounts): void {
  if (isCancelled(u)) {
    run.cancelled = true;
    return;
  }
  const stops = run.pattern.stops;
  const given = new Map<number, { arrival: number | null; departure: number | null; noData: boolean }>();
  for (const s of u.stopTimeUpdate) {
    const i = placeOf(run.pattern, s.stopSequence, s.stopId);
    const stop = i === undefined ? undefined : stops[i];
    const state = i === undefined ? undefined : run.stops[i];
    if (i === undefined || !stop || !state) { counts.unknownStops++; continue; }
    if (s.scheduleRelationship === 1) { state.skipped = true; continue; }
    const delay = (event: { delay?: number; time?: number } | undefined, offsetS: number): number | null => {
      // The time wins: it is what the publisher shows, whatever timetable its delay is against.
      const d = event?.time !== undefined && event.time > 0 ? Math.round(event.time - run.dayStartMs / 1000 - run.startTimeS - offsetS) : event?.delay;
      if (d === undefined) return null;
      if (plausible(d)) return d;
      counts.oddTimes++;
      return null;
    };
    given.set(i, { arrival: delay(s.arrival, stop.arrivalOffsetS), departure: delay(s.departure, stop.departureOffsetS), noData: s.scheduleRelationship === 2 });
  }
  let carried = u.delay !== undefined && given.size === 0 && plausible(u.delay) ? u.delay : null;
  run.stops.forEach((state, i) => {
    const g = given.get(i);
    if (g?.noData) carried = null;
    else if (g) {
      state.arrivalDelayS = g.arrival ?? g.departure;
      state.departureDelayS = g.departure ?? g.arrival;
      carried = state.departureDelayS ?? carried;
    }
    if (!g || (state.arrivalDelayS === null && !g.noData)) {
      state.arrivalDelayS = carried;
      state.departureDelayS = carried;
    }
  });
  // Behind the bus: up to the last stop whose predicted departure is over, and everything before the first one given.
  let behind = -1;
  run.stops.forEach((state, i) => {
    const stop = stops[i];
    if (stop && state.departureDelayS !== null && run.dayStartMs + (run.startTimeS + stop.departureOffsetS + state.departureDelayS) * 1000 < feedMs) behind = i;
  });
  const firstGiven = [...given.keys()].sort((a, b) => a - b)[0];
  if (firstGiven !== undefined) {
    const g = given.get(firstGiven);
    const delayS = g?.arrival ?? g?.departure ?? null;
    // Not if the first one given has no place in our pattern: then more is different.
    const firstKnown = placeOf(run.pattern, u.stopTimeUpdate[0]?.stopSequence, u.stopTimeUpdate[0]?.stopId) !== undefined;
    for (let i = firstGiven - 1; i > behind && delayS !== null && firstKnown; i--) {
      const stop = stops[i];
      if (stop && run.dayStartMs + (run.startTimeS + stop.departureOffsetS + delayS) * 1000 < feedMs) behind = i;
    }
  }
  markPassed(run, behind);
}

function applyVehicle(run: PublisherTrip, v: RtVehicle, at: number, now: Date, listedFrom: number | undefined): void {
  const { latitude: lat, longitude: lon, bearing, speed } = v.position ?? {};
  // Japan with its islands: 0,0 and swapped coordinates are not a place of a bus.
  if (lat !== undefined && lon !== undefined && lat > 20 && lat < 46 && lon > 122 && lon < 154) {
    run.position = {
      lon, lat, at: new Date(Math.min(at, now.getTime())),
      heading: bearing !== undefined && bearing >= 0 && bearing <= 360 ? bearing % 360 : null,
      speedKmh: speed !== undefined && speed >= 0 && speed < 60 ? speed * 3.6 : null,
    };
  }
  if (at < now.getTime() - PUBLISHER_STALE_S * 1000) return;
  const i = placeOf(run.pattern, v.currentStopSequence, v.stopId);
  // The stop named is the one the bus is at or on its way to: the ones before it are behind.
  if (i === undefined) return;
  run.vehiclePlace = i;
  if (listedFrom !== undefined) {
    const missed = run.stops.findLastIndex((s, n) => {
      const stop = run.pattern.stops[n];
      return s.passed && stop !== undefined && s.departureDelayS !== null
        && run.dayStartMs + (run.startTimeS + stop.departureOffsetS + s.departureDelayS + MAX_OVERDUE_S) * 1000 < now.getTime();
    });
    const ahead = Math.max(missed + 1, i > 0 && i === listedFrom ? i : Math.max(i + 1, listedFrom));
    run.stops.forEach((s, n) => { if (n >= ahead) s.passed = false; });
  }
  markPassed(run, i - 1);
}

function markPassed(run: PublisherTrip, upTo: number): void {
  for (let i = 0; i <= upTo; i++) {
    const s = run.stops[i];
    if (s) s.passed = true;
  }
}
