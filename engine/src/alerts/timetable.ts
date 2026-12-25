/**
 * Timetable-based alerts for routes without realtime (pure; server#94).
 *
 * Imported operators (open GTFS-JP feeds, server#46) have no vehicles and no
 * trip instances (server#93). A rider who follows one of their stops still
 * gets "your bus comes in 5 minutes", worked out from the timetable the
 * engine caches (patterns, trips, service calendars; loaded only when the
 * feed's version changes, server#104) and always labelled as scheduled,
 * never as live:
 *
 * - A trip runs on a service date by its calendar, as
 *   `private.calendar_runs_on` decides (added and removed dates, weekdays,
 *   validity, national holidays if the calendar skips them). Calendars that
 *   run on holidays (土日祝, server#484) exist only in Office; imported
 *   ones list such days as added dates.
 * - It is at a stop at trip start + the pattern's arrival offset; a loop
 *   that serves the stop twice gives one pass per visit (the alert key holds
 *   the stop sequence).
 * - The follow rules are those of live alerts (follows.ts: scope, routes,
 *   trip, schedule, muted).
 * - The alert counts to the scheduled arrival, except at the trip's first
 *   stop (a loop's first pass): the bus starts there, so it counts to the
 *   scheduled departure and says 出発 (server#123, stop-lifecycle.md).
 * - Trigger "N minutes before": N minutes before that time. Trigger "N
 *   stops before": when the trip is scheduled to leave the stop N places
 *   earlier (the first stop if fewer); a follow of the trip's first stop,
 *   which has none before it, gets it FIRST_STOP_LEAD_S before the
 *   departure. Either way at least MIN_LEAD_S before that time.
 * - Due from the trigger until that time: an engine that was down at the
 *   trigger still sends while it is useful.
 * - Only "approaching" (kind `approaching`): without a vehicle the engine
 *   cannot know whether the bus came, passed, is late or was cancelled.
 * - A trip that has a trip instance on that date (GTFS-RT matching it,
 *   server#47, or an office timetable) is left to live alerts. The delivery
 *   key also covers both (trip and service date), so a pass alerted from the
 *   timetable is not alerted again when live alerts take over.
 *
 * With the publisher's live data (server#47, `PublisherLookup`), a pass
 * counts to the time the bus is expected there instead: trigger and end move
 * by its delay, and the alert is a live one. A pass the bus has behind it, or
 * leaves out, gives none; a cancelled run gives "cancelled" at the trigger.
 * Without data, or once it is too old, the timetable counts as before.
 */
import { localDate, serviceDayStart, serviceTime } from '../core/time.ts';
import type { CalendarRow, ImportedTimetable, TimetableStopRow } from '../store/store.ts';
import { isMuted } from './due.ts';
import type { PublisherTrip } from '../publisher-rt/match.ts';
import { MAX_DELAY_S, MIN_DELAY_S } from '../publisher-rt/match.ts';
import { onSchedule, weekdayBit } from './follows.ts';
import type { I18nText, RouteInfo, Subscription } from './types.ts';

/** Trigger "N stops before" at the trip's first stop: this long before it leaves (s). */
export const FIRST_STOP_LEAD_S = 5 * 60;
/** A trigger is at least this long before the time the alert counts to (s): timetables often give stops the same minute. */
export const MIN_LEAD_S = 60;

/** The calendar runs on this date (YYYY-MM-DD): `private.calendar_runs_on`. */
export function runsOn(cal: CalendarRow, date: string, holidays: ReadonlySet<string>): boolean {
  if (cal.added.some((r) => r.start <= date && date <= r.end)) return true;
  if (date < cal.startDate || date > cal.endDate) return false;
  if ((cal.weekdays & weekdayBit(date)) === 0) return false;
  if (cal.removed.some((r) => r.start <= date && date <= r.end)) return false;
  return !(cal.skipNationalHolidays && holidays.has(date));
}

/** The date `days` days after `date` (YYYY-MM-DD). */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

interface PatternInfo {
  routeId: string;
  routeRef?: string;
  /** Sorted by sequence. */
  stops: readonly TimetableStopRow[];
  trips: { id: string; startTimeS: number; calendarId: string; ref?: string }[];
}

/** One operator's timetable, indexed for alerts: built once per load; the dispatcher keeps only this (server#211). */
export interface TimetableIndex {
  operatorId: string;
  timezone: string;
  /** Pattern stops by stop (followed stops only: other pattern stops have no stop id, server#211): pattern and index of the stop in the pattern. */
  byStop: ReadonlyMap<string, readonly { patternId: string; index: number }[]>;
  patterns: ReadonlyMap<string, PatternInfo>;
  calendars: ReadonlyMap<string, CalendarRow>;
  /** Trip → pattern. */
  tripPattern: ReadonlyMap<string, string>;
  holidays: ReadonlySet<string>;
  /** A feed without rows (server#174): names of the followed stops and of the routes, by ref. */
  stopNames: ReadonlyMap<string, I18nText>;
  routes: ReadonlyMap<string, RouteInfo>;
}

/** The follow may alert for the route. */
export function mayAlertRoute(sub: Subscription, routeId: string): boolean {
  return sub.allRoutes === true || sub.routeIds.has(routeId);
}

export function indexTimetable(t: ImportedTimetable): TimetableIndex {
  const patterns = new Map<string, PatternInfo>();
  for (const p of t.patterns) patterns.set(p.id, { routeId: p.routeId, ...(p.routeRef === undefined ? {} : { routeRef: p.routeRef }), stops: [], trips: [] });
  const stopsOf = new Map<string, TimetableStopRow[]>();
  for (const ps of t.patternStops) {
    if (!patterns.has(ps.patternId)) continue;
    const list = stopsOf.get(ps.patternId);
    if (list) list.push(ps);
    else stopsOf.set(ps.patternId, [ps]);
  }
  const byStop = new Map<string, { patternId: string; index: number }[]>();
  for (const [id, stops] of stopsOf) {
    stops.sort((a, b) => a.sequence - b.sequence);
    const info = patterns.get(id);
    if (info) info.stops = stops;
    stops.forEach((s, index) => {
      if (s.stopId === undefined) return;
      const list = byStop.get(s.stopId);
      if (list) list.push({ patternId: id, index });
      else byStop.set(s.stopId, [{ patternId: id, index }]);
    });
  }
  const tripPattern = new Map<string, string>();
  for (const trip of t.trips) {
    const info = patterns.get(trip.patternId);
    if (!info) continue;
    info.trips.push({ id: trip.id, startTimeS: trip.startTimeS, calendarId: trip.calendarId, ...(trip.ref === undefined ? {} : { ref: trip.ref }) });
    tripPattern.set(trip.id, trip.patternId);
  }
  return {
    operatorId: t.operatorId,
    timezone: t.timezone,
    byStop,
    patterns,
    calendars: new Map(t.calendars.map((c) => [c.id, c])),
    tripPattern,
    holidays: new Set(t.holidays),
    stopNames: new Map(t.stopNames ?? []),
    routes: new Map((t.routes ?? []).map((r) => [r.id, r])),
  };
}

/** A run's live data from its publisher, by trip ref and service date, while it counts (publisher-rt/poller.ts). */
export type PublisherLookup = (tripRef: string, serviceDate: string) => PublisherTrip | undefined;

/** What is known of a pass now; null: nothing, the timetable counts. */
export type PassLookup = (tripRef: string, serviceDate: string, sequence: number) => LivePass | null;

/** The feeds behind the live data, by feed key (publisher-rt/poller.ts). */
export interface PublisherFeeds {
  /** Its trip updates are fresh: what they don't mention any more no longer holds. */
  speaks(feedKey: string): boolean;
  /** It is asked, and has not answered yet. */
  awaits(feedKey: string): boolean;
  /** It gives trip updates, and they may be used. */
  tellsDelays(feedKey: string): boolean;
}

/** Whether a fresh vehicle names a stop before this one: the bus is not past it. */
export function vehicleBefore(run: PublisherTrip, sequence: number): boolean {
  return run.vehiclePlace !== null && run.vehiclePlace < run.pattern.stops.findIndex((s) => s.sequence === sequence);
}

/** What the publisher says about a pass. Cancelled: `delayS` is how late the bus was before (0: not known). */
export type LivePass = { kind: 'expected'; delayS: number } | { kind: 'cancelled'; delayS: number } | { kind: 'none'; behind: boolean };

/** Null: nothing, the timetable counts. `none`: the bus is past the stop (`behind`) or leaves it out. */
export function livePass(run: PublisherTrip | undefined, sequence: number): LivePass | null {
  if (!run) return null;
  if (run.cancelled) return { kind: 'cancelled', delayS: 0 };
  const place = run.pattern.stops.findIndex((s) => s.sequence === sequence);
  const stop = run.stops[place];
  if (!stop) return null;
  if (stop.passed || stop.skipped) return { kind: 'none', behind: stop.passed && !stop.skipped };
  // At the first stop the bus leaves: never told earlier than the timetable, it waits.
  const delayS = place === 0 ? (stop.departureDelayS === null ? null : Math.max(0, stop.departureDelayS)) : stop.arrivalDelayS;
  return delayS === null ? null : { kind: 'expected', delayS };
}

/** One scheduled pass of a trip at a followed stop that is due for an alert. */
export interface TimetablePass {
  sub: Subscription;
  tripId: string;
  routeId: string;
  patternId: string;
  /** Imported timetables (server#174): the trip's and its route's refs. */
  tripRef?: string;
  routeRef?: string;
  serviceDate: string;
  /** The pass (stop_sequence) at the followed stop. */
  sequence: number;
  /** Scheduled start of the trip. */
  tripStart: Date;
  /** Scheduled arrival at the followed stop. */
  arrival: Date;
  /** Scheduled departure, at the trip's first stop only (server#123); else null. */
  departure: Date | null;
  /** The time the alert counts to by the timetable: the departure at the first stop, else the arrival. */
  at: Date;
  /** When the alert is due. */
  triggerAt: Date;
  /** The first pass of the stop in the pattern: a cancelled loop is told once (server#47). */
  firstSequence: number;
  /** The publisher's live data for the pass (server#47); null: from the timetable. `none`: nothing to tell, but it may change its mind. */
  live: LivePass | null;
}

/** When the bus is expected (a cancelled one: was expected), by the live data if there is any. */
export function expectedAt(p: Pick<TimetablePass, 'at' | 'live'>): Date {
  return p.live !== null && p.live.kind !== 'none' ? new Date(p.at.getTime() + p.live.delayS * 1000) : p.at;
}

/** `trip_id:service_date`: a trip on a date (also the key of a trip instance that runs it). */
export function tripDateKey(tripId: string, serviceDate: string): string {
  return `${tripId}:${serviceDate}`;
}

/** The offset the alert counts to: the departure at the trip's first stop (index 0), else the arrival. */
function targetOffsetS(stop: TimetableStopRow, index: number): number {
  return index === 0 ? stop.departureOffsetS : stop.arrivalOffsetS;
}

/** When the alert for this pass is due (see the module comment). */
export function triggerAt(sub: Subscription, stops: readonly TimetableStopRow[], index: number, dayStart: (s: number) => Date, startTimeS: number): Date {
  const stop = stops[index];
  if (stop === undefined) throw new Error('pattern stop out of range');
  const targetS = startTimeS + targetOffsetS(stop, index);
  let atS: number;
  if (sub.trigger === 'minutes') atS = targetS - sub.triggerValue * 60;
  else if (index === 0) atS = targetS - FIRST_STOP_LEAD_S;
  else atS = startTimeS + (stops[Math.max(0, index - sub.triggerValue)]?.departureOffsetS ?? 0);
  return dayStart(Math.min(atS, targetS - MIN_LEAD_S));
}

/**
 * Passes of the follow's stop that are due now: between their trigger and
 * the time the alert counts to, on a service date the trip runs and the follow is
 * on, of a route (and trip) the follow may alert for, not left to live
 * alerts (`live`: trip_id:service_date of trip instances). `aheadS`: also
 * those due within this time, by the timetable or by the live data: a late
 * bus stays in the list from its scheduled trigger on, so its feed is asked
 * until it is told. `unheard` hears of passes whose planned time is over (up
 * to MAX_DELAY_S ago) and of which the publisher says nothing now.
 */
export function duePasses(sub: Subscription, idx: TimetableIndex, now: Date, live: ReadonlySet<string>, publisher?: PassLookup, aheadS = 0, unheard?: (tripId: string, date: string, sequence: number, atMs: number) => void): TimetablePass[] {
  if (sub.scope === 'live_trip' || sub.scope === 'audience' || sub.operatorId !== idx.operatorId || isMuted(sub, now)) return [];
  const at = idx.byStop.get(sub.stopId);
  if (at === undefined) return [];
  const today = localDate(now, idx.timezone);
  // Trips start up to 48 h after their service day begins and run a few
  // hours; a trigger before midnight can be for a trip early the next day.
  // Cheap filters first, and each date's start computed once (Intl is slow):
  // a stop can have thousands of trips.
  const days = [-2, -1, 0, 1].map((d) => addDays(today, d)).filter((date) => onSchedule(sub, date))
    .map((date) => ({ date, startMs: serviceDayStart(date, idx.timezone).getTime() }));
  if (days.length === 0) return [];
  const nowMs = now.getTime();
  const runs = new Map<string, boolean>();
  const out: TimetablePass[] = [];
  for (const { patternId, index } of at) {
    const pattern = idx.patterns.get(patternId);
    const stop = pattern?.stops[index];
    if (pattern === undefined || stop === undefined || !mayAlertRoute(sub, pattern.routeId)) continue;
    for (const trip of pattern.trips) {
      if (sub.scope === 'trip' && sub.tripId !== trip.id) continue;
      const cal = idx.calendars.get(trip.calendarId);
      if (cal === undefined) continue;
      for (const { date, startMs } of days) {
        const arrivalMs = startMs + (trip.startTimeS + stop.arrivalOffsetS) * 1000;
        const atMs = startMs + (trip.startTimeS + targetOffsetS(stop, index)) * 1000;
        // Without live data only what is still to come; with it a late bus too.
        if (atMs <= nowMs - (publisher && trip.ref !== undefined ? MAX_DELAY_S * 1000 : 0)) continue;
        const time = (sec: number): Date => new Date(startMs + sec * 1000);
        const scheduledTrigger = triggerAt(sub, pattern.stops, index, time, trip.startTimeS);
        // An early bus is at most MIN_DELAY_S early: nothing further ahead can be due.
        if (scheduledTrigger.getTime() > nowMs + (aheadS - (publisher ? MIN_DELAY_S : 0)) * 1000) continue;
        const said = publisher && trip.ref !== undefined ? publisher(trip.ref, date, stop.sequence) : null;
        const delayMs = said === null || said.kind === 'none' ? 0 : said.delayS * 1000;
        // That a late bus is cancelled is told at once, not as late as the bus was.
        const trigger = said?.kind === 'expected' ? new Date(scheduledTrigger.getTime() + delayMs) : scheduledTrigger;
        const over = atMs + delayMs <= nowMs;
        if (over && (said !== null || unheard === undefined)) continue;
        if (!over && Math.min(trigger.getTime(), scheduledTrigger.getTime()) > nowMs + aheadS * 1000) continue;
        const key = `${cal.id}:${date}`;
        let running = runs.get(key);
        if (running === undefined) runs.set(key, running = runsOn(cal, date, idx.holidays));
        if (!running || live.has(tripDateKey(trip.id, date))) continue;
        if (over) {
          unheard?.(trip.id, date, stop.sequence, atMs);
          continue;
        }
        out.push({
          sub, tripId: trip.id, routeId: pattern.routeId, patternId, serviceDate: date, sequence: stop.sequence,
          ...(trip.ref === undefined ? {} : { tripRef: trip.ref }),
          ...(pattern.routeRef === undefined ? {} : { routeRef: pattern.routeRef }),
          tripStart: time(trip.startTimeS), arrival: new Date(arrivalMs),
          departure: index === 0 ? new Date(atMs) : null, at: new Date(atMs), triggerAt: trigger, live: said,
          firstSequence: pattern.stops.find((s) => s.stopId === sub.stopId)?.sequence ?? stop.sequence,
        });
      }
    }
  }
  return out;
}

/**
 * Checked right before each send attempt: the pass is still in the
 * timetable as now loaded (same trip, pattern, stop and times, still
 * running that day), the follow (fresh from the last reload) still applies
 * and is not muted, and the time it counts to has not come yet. A trip instance that
 * appeared meanwhile does not stop it: the claim holds the key live alerts
 * would use for the same pass, so they would not send it.
 */
export function stillDue(p: TimetablePass, sub: Subscription, idx: TimetableIndex | undefined, now: Date): boolean {
  if (idx === undefined || expectedAt(p) <= now || isMuted(sub, now) || sub.scope === 'live_trip' || sub.scope === 'audience') return false;
  if (sub.stopId !== p.sub.stopId || !mayAlertRoute(sub, p.routeId) || (sub.scope === 'trip' && sub.tripId !== p.tripId)) return false;
  if (!onSchedule(sub, p.serviceDate)) return false;
  if (idx.tripPattern.get(p.tripId) !== p.patternId) return false;
  const pattern = idx.patterns.get(p.patternId);
  const trip = pattern?.trips.find((t) => t.id === p.tripId);
  const index = pattern?.stops.findIndex((s) => s.sequence === p.sequence) ?? -1;
  const stop = pattern?.stops[index];
  const cal = trip === undefined ? undefined : idx.calendars.get(trip.calendarId);
  if (pattern === undefined || trip === undefined || stop === undefined || cal === undefined || stop.stopId !== sub.stopId) return false;
  if (pattern.routeId !== p.routeId || !runsOn(cal, p.serviceDate, idx.holidays)) return false;
  // Still the first stop (or not) and at the same times.
  if ((index === 0) !== (p.departure !== null)) return false;
  return serviceTime(p.serviceDate, trip.startTimeS + stop.arrivalOffsetS, idx.timezone).getTime() === p.arrival.getTime()
    && serviceTime(p.serviceDate, trip.startTimeS + targetOffsetS(stop, index), idx.timezone).getTime() === p.at.getTime();
}
