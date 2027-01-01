/**
 * Trip assigner (engine.md, "Trip assigner"): which trip instance a vehicle
 * is running. No candidate → no trip, which is what keeps excursions and
 * extra trips from producing stop events.
 *
 * Live trips (engine/README.md, "Live trips") and precedence on one vehicle:
 * 1. A running (active) trip keeps its vehicle until it ends (last stop,
 *    window closed, cancelled or completed by staff), whatever its kind:
 *    nothing pre-empts it.
 * 2. A vehicle without a running trip starts a due live trip of its own
 *    before any scheduled trip: staff planned it for this vehicle on purpose
 *    (an away game after the morning run).
 * 3. Except: a live trip without a planned time at its first stop (this
 *    includes a live trip on a pattern without a planned start) yields to the vehicle's
 *    scheduled trips. It does not start while a scheduled trip of that
 *    vehicle is due (window open, not started), only once none is (decided
 *    2026-11-26). Once started in a gap it keeps the vehicle (rule 1),
 *    also through later scheduled trips.
 * 4. So while a live trip runs, no scheduled trip starts on its vehicle; a
 *    scheduled trip that was not started in its window stays planned.
 * 5. Except: a running live trip without a planned time at its first stop
 *    that has reached no stop yet (position-only trips included) is taken
 *    over when the bus actually starts a due scheduled trip of the vehicle
 *    (as in rule 3), detected as any scheduled start is (evaluateStart: on
 *    the first part of the route, moving in route direction). A window
 *    alone is not enough: a bus far away on an away game is never taken
 *    over. The live trip goes back to `planned` (its vehicle kept, no
 *    progress, no ETAs, no alerts) and starts again by rule 3 once no
 *    scheduled trip is due. Decided 2026-11-26.
 * 6. Two live trips on one vehicle (server#121, decided 2026-12-03): a live
 *    trip without a planned time at its first stop also yields to a due
 *    live trip of the vehicle that has one (rule 3), and while it has
 *    reached no stop it is taken over by one that becomes due (rule 5, at
 *    once: a timed live trip starts with the first position in its
 *    window). If a scheduled trip of the vehicle is due too and the bus is
 *    on the first part of its route, the scheduled trip takes over once
 *    the bus starts it, as before; otherwise the timed live trip does.
 * 7. Earliest start (`not_before`, server#121): a live trip's window opens
 *    no earlier. Staff set it for a return without planned times ("not
 *    before 12:00"), so it cannot start, or even reach its last stop, in
 *    the morning before the outbound trip. Set on a live trip without a
 *    first planned time that already runs (started too early), it sends
 *    the trip back to planned if it has reached no stop (like rule 5); one
 *    that has reached a stop, or has a first planned time, runs on. A
 *    running trip's window always includes its start, so no later change
 *    of its window (earliest start, first planned time, service date) ends
 *    it as "window closed".
 * 8. A live trip on a pattern with a planned start (server#355) counts as a
 *    scheduled trip of its vehicle in all of these rules: same window, same
 *    start detection, and of several trips the bus could start, the one
 *    whose planned time is nearest (chooseStart). So an extra run at 07:30
 *    and the scheduled one at 07:45 are told apart.
 * Live trips are only followed with a vehicle (`trip_instance.vehicle_id`);
 * one saved for "any vehicle" waits until staff choose one.
 */
import type { Thresholds } from '../config.ts';
import type { XY } from '../geo/plane.ts';
import { distance } from '../geo/plane.ts';
import { scheduledOffsetAt } from './eta.ts';
import { addSeconds, secondsBetween } from './time.ts';
import { hasTimetable, isFinalStopState } from './types.ts';
import type { TripInstance, TripProgress, TripRuntime, Vehicle } from './types.ts';

/**
 * When a trip may run: it starts only inside the window, and a running trip
 * is completed once the window has closed.
 * - Scheduled: tripWindowBeforeS before the scheduled start to
 *   tripWindowAfterS after the scheduled end.
 * - Live: from tripWindowBeforeS before the first planned stop's time, or
 *   without one from when it was saved (startAt); to tripWindowAfterS after
 *   the last planned stop's time, or without one after the end of its
 *   service day; a live trip on a pattern, once started, until its start
 *   plus the pattern's running time plus tripWindowAfterS.
 * - Live on a pattern with a planned start: as scheduled; once started, at
 *   least as long as without one (a late bus, or a start time changed while
 *   it runs, does not cut it off).
 * - Live: never before not_before (staff's earliest start, rule 7).
 * - Live: never after visible_until (riders no longer see the trip).
 */
export function tripWindow(tr: TripRuntime, t: Thresholds): { from: Date; to: Date } {
  const i = tr.instance;
  if (i.kind === 'scheduled') return { from: addSeconds(i.startAt, -t.tripWindowBeforeS), to: addSeconds(i.endAt, t.tripWindowAfterS) };
  let from = i.timedStart ? addSeconds(i.startAt, -t.tripWindowBeforeS) : i.startAt;
  // Staff's earliest start (rule 7); an untimed startAt already includes it.
  if (i.notBefore !== null && i.notBefore > from) from = i.notBefore;
  let to = addSeconds(i.endAt, t.tripWindowAfterS);
  const started = tr.progress.startedAt;
  // A running trip's window always includes its start: an earliest start
  // set later never ends it (the engine releases it instead, rule 7).
  if (started !== null && started < from) from = started;
  if (i.pattern !== null && started !== null) {
    const fromStart = addSeconds(started, (i.pattern.stops[i.pattern.stops.length - 1]?.arrivalOffsetS ?? 0) + t.tripWindowAfterS);
    if (!i.timedEnd || fromStart > to) to = fromStart;
  }
  if (i.visibleUntil !== null && i.visibleUntil < to) to = i.visibleUntil;
  return { from, to };
}

export function windowOpen(tr: TripRuntime, at: Date, t: Thresholds): boolean {
  const w = tripWindow(tr, t);
  return at >= w.from && at <= w.to;
}

/**
 * The time a trip's schedule counts from. Scheduled trips: the scheduled
 * start, or a live trip's planned start. A live trip on a pattern without
 * one: the pattern's offsets count from when it started (before that, from
 * when it may start).
 */
export function scheduleStart(tr: TripRuntime): Date {
  return hasTimetable(tr.instance) ? tr.instance.startAt : tr.progress.startedAt ?? tr.instance.startAt;
}

/** The instance with startAt moved to scheduleStart, for the pattern-based ETA and tie breaks. */
export function scheduledInstance(tr: TripRuntime): TripInstance {
  const startAt = scheduleStart(tr);
  return startAt === tr.instance.startAt ? tr.instance : { ...tr.instance, startAt };
}

/**
 * The vehicle's active trip, if any. Should there be several (only through
 * changes made in the database), a live trip wins, then the one started first.
 */
export function activeTrip(trips: Iterable<TripRuntime>, vehicleId: string): TripRuntime | undefined {
  let found: TripRuntime | undefined;
  const rank = (tr: TripRuntime): number => (tr.instance.kind === 'live' ? 0 : 1);
  for (const tr of trips) {
    if (tr.progress.status !== 'active' || tr.progress.vehicleId !== vehicleId) continue;
    if (
      !found || rank(tr) < rank(found)
      || (rank(tr) === rank(found) && (tr.progress.startedAt ?? tr.instance.startAt) < (found.progress.startedAt ?? found.instance.startAt))
    ) found = tr;
  }
  return found;
}

/**
 * Planned trips on a schedule this vehicle may start now, with an open
 * window: scheduled trips for this vehicle (the instance's vehicle if staff
 * set one, else the trip's default vehicle, else any vehicle of the
 * operator), and its own live trips with a planned start (rule 8).
 */
export function startCandidates(trips: Iterable<TripRuntime>, vehicle: Vehicle, at: Date, t: Thresholds): TripRuntime[] {
  const out: TripRuntime[] = [];
  for (const tr of trips) {
    if (!hasTimetable(tr.instance) || tr.progress.status !== 'planned' || tr.instance.operatorId !== vehicle.operatorId) continue;
    const v = tr.progress.vehicleId ?? tr.scheduledVehicleId;
    if (v !== vehicle.id && (v !== null || tr.instance.kind === 'live')) continue;
    if (windowOpen(tr, at, t)) out.push(tr);
  }
  return out;
}

/** A due trip and its kind: 0 the vehicle's own live trip without a timetable, 1 a trip set for the vehicle, 2 one any vehicle may run. */
export interface DueTrip {
  tr: TripRuntime;
  rank: number;
}

/**
 * Which due trip to name while none runs: by kind, then the one whose planned
 * start is nearest to `at` (the earlier one if equally near). For trips of one
 * kind from the same first stop that is the one chooseStart takes when the bus
 * leaves. So a trip nobody drove does not hide the next
 * one until its window closes (server#533). Live trips without a timetable
 * start earliest first, and are named so.
 */
export function compareDue(at: Date): (a: DueTrip, b: DueTrip) => number {
  const off = (d: DueTrip): number => (d.rank === 0 ? 0 : Math.abs(secondsBetween(d.tr.instance.startAt, at)));
  return (a, b) => a.rank - b.rank || off(a) - off(b) || a.tr.instance.startAt.getTime() - b.tr.instance.startAt.getTime();
}

/**
 * Planned live trips of this vehicle with an open window, earliest first
 * (those with a planned start on a pattern are startCandidates, rule 8).
 * They go before scheduled trips (rule 2 above), except that one without a
 * first planned time is left out while a scheduled trip of this vehicle is
 * due (rule 3), or a live trip of this vehicle with a first planned time
 * (rule 6).
 */
export function liveStartCandidates(
  trips: Iterable<TripRuntime>,
  vehicle: Vehicle,
  at: Date,
  t: Thresholds,
  /** Trips the database refused to this vehicle since the last reload: not due for it. */
  refused: (tr: TripRuntime) => boolean = () => false,
): TripRuntime[] {
  const all = [...trips];
  const out: TripRuntime[] = [];
  let scheduledDue: boolean | null = null;
  for (const tr of all) {
    if (tr.instance.kind !== 'live' || hasTimetable(tr.instance) || tr.progress.status !== 'planned' || tr.progress.vehicleId !== vehicle.id) continue;
    if (tr.instance.operatorId !== vehicle.operatorId || !windowOpen(tr, at, t) || refused(tr)) continue;
    if (!tr.instance.timedStart) {
      scheduledDue ??= scheduledTripDue(all, vehicle, at, t, refused);
      if (scheduledDue) continue;
    }
    out.push(tr);
  }
  const timed = out.filter((tr) => tr.instance.timedStart);
  return (timed.length > 0 ? timed : out).sort((a, b) => a.instance.startAt.getTime() - b.instance.startAt.getTime());
}

/** Rule 6: the due live trips of this vehicle with a first planned time (not those on a schedule, rule 8), earliest first. */
export function ownTimedLiveDue(
  trips: Iterable<TripRuntime>,
  vehicle: Vehicle,
  at: Date,
  t: Thresholds,
  /** Trips the database refused to this vehicle since the last reload (staff cancelled or moved them): not due for it. */
  refused: (tr: TripRuntime) => boolean = () => false,
): TripRuntime[] {
  const out: TripRuntime[] = [];
  for (const tr of trips) {
    if (tr.instance.kind !== 'live' || !tr.instance.timedStart || hasTimetable(tr.instance) || tr.progress.status !== 'planned' || tr.progress.vehicleId !== vehicle.id) continue;
    if (refused(tr)) continue;
    if (tr.instance.operatorId === vehicle.operatorId && windowOpen(tr, at, t)) out.push(tr);
  }
  return out.sort((a, b) => a.instance.startAt.getTime() - b.instance.startAt.getTime());
}

/**
 * Rules 5 and 6: this running live trip may be taken over (untimed, reached
 * no stop). It is, once a due scheduled trip of the vehicle
 * (ownScheduledDue) actually starts, or, with no scheduled trip due, at
 * once by a due timed live trip of the vehicle (ownTimedLiveDue).
 */
export function takeoverEligible(tr: TripRuntime): boolean {
  if (tr.instance.kind !== 'live' || tr.instance.timedStart || tr.progress.status !== 'active') return false;
  return tr.progress.stops.every((s) => s.state === 'upcoming' || s.state === 'approaching');
}

/** The state a released live trip goes back to: planned, its vehicle kept, nothing else. */
export function releasedProgress(p: TripProgress): TripProgress {
  return {
    ...p,
    status: 'planned',
    startedAt: null,
    endedAt: null,
    progressM: 0,
    progressAt: null,
    lastFixAt: null,
    lastFixXY: null,
    recentFixes: [],
    lastConfirmedStopSequence: null,
    awaySince: null,
    offRouteSince: null,
    pendingJump: null,
    reachedFinalStop: false,
    reachedFinalStopAt: null,
    finalLeaveCount: 0,
    // A new run: its alerts are new (server#9), as the database counts it (trip_instance_run).
    run: p.run + 1,
    stops: p.stops.map((s) => (s.eta === null ? s : { ...s, eta: null })),
    itinerary: p.itinerary === null ? null : { touchedSeq: null, touchedAt: null, dwell: null },
  };
}

/**
 * A scheduled trip of this vehicle (staff set it for the day, or the trip's
 * default vehicle), or a live trip of it with a planned start (rule 8), is
 * due: planned, window open. Trips any vehicle may run do not count.
 */
export function scheduledTripDue(
  trips: Iterable<TripRuntime>,
  vehicle: Vehicle,
  at: Date,
  t: Thresholds,
  refused: (tr: TripRuntime) => boolean = () => false,
): boolean {
  return ownScheduledDue(trips, vehicle, at, t, refused).length > 0;
}

/** The due scheduled trips of this vehicle (as scheduledTripDue counts them). */
export function ownScheduledDue(
  trips: Iterable<TripRuntime>,
  vehicle: Vehicle,
  at: Date,
  t: Thresholds,
  refused: (tr: TripRuntime) => boolean = () => false,
): TripRuntime[] {
  return startCandidates(trips, vehicle, at, t).filter((tr) => (tr.progress.vehicleId ?? tr.scheduledVehicleId) === vehicle.id && !refused(tr));
}

/** Of these trips, those planned after `tr`: one planned before it, nobody drove. */
export function plannedAfter(tr: TripRuntime, trips: readonly TripRuntime[]): TripRuntime[] {
  return trips.filter((x) => x.instance.startAt > scheduleStart(tr));
}

/** The bus has arrived at the trip's last stop, no other stop is open, and it is not known to have left. */
export function atFinalStop(p: TripProgress): boolean {
  const last = p.stops[p.stops.length - 1];
  return p.status === 'active' && last?.state === 'arrived'
    && p.stops.every((s) => s === last || isFinalStopState(s.state));
}

/**
 * The bus's next trip, if it starts where this one ended and the bus has
 * stood there long enough to let everybody off (server#551). The finished
 * trip ends then: otherwise it would stay open until the bus leaves, and hide
 * the next departure for the whole wait (a loop). `own`: the due trips of this
 * vehicle (ownScheduledDue); one any vehicle may run is not known to be its
 * next. Nor is one planned before this trip: nobody drove that one.
 */
export function nextTripFromFinalStop(tr: TripRuntime, own: readonly TripRuntime[], now: Date, t: Thresholds): TripRuntime | undefined {
  const p = tr.progress;
  const arrivedAt = p.stops[p.stops.length - 1]?.arrivedAt ?? null;
  const xy = p.lastFixXY;
  // A drive that records a line goes on until the crew end it.
  if (!atFinalStop(p) || p.finalLeaveCount > 0 || arrivedAt === null || xy === null || tr.instance.recording === true) return undefined;
  const stoodS = secondsBetween(arrivedAt, now);
  // The one the bus would be named for now (compareDue), wherever it starts.
  const [due] = plannedAfter(tr, own)
    .map((x): DueTrip => ({ tr: x, rank: 1 }))
    .sort(compareDue(now));
  const first = due?.tr.instance.pattern?.stops[0];
  if (due === undefined || first === undefined || distance(xy, first.point) > t.atStartStopM) return undefined;
  const soon = secondsBetween(now, due.tr.instance.startAt) <= t.finalStopNextTripS;
  return stoodS >= (soon ? t.finalStopNextTripSoonS : t.finalStopNextTripS) ? due.tr : undefined;
}

/** A vehicle's streak of fixes towards starting one trip (kept per vehicle and trip, outside the trip's state). */
export interface StartStreak {
  /** Progress at the start of the streak. */
  startM: number;
  /** Highest progress in the streak. */
  lastM: number;
  count: number;
  /** Since when the bus has been standing at the first stop, if it was. */
  atFirstStopSince: Date | null;
}

export interface StartEvaluation {
  streak: StartStreak | null;
  /** Where the bus is along the route if the trip starts now. */
  startM: number | null;
}

/** GPS jitter tolerated before a streak counts as moving backwards (m). */
const STREAK_JITTER_M = 10;

/**
 * Automatic start: the bus is on the first part of the route and moves in
 * route direction (autoStartConfirmFixes fixes, at least autoStartMinAdvanceM,
 * currently moving). A bus parked at the first stop does not start a trip;
 * once it pulls away, the trip starts and the first stop counts as arrived
 * since the bus stood there.
 */
export function evaluateStart(
  tr: TripRuntime,
  prev: StartStreak | null,
  xy: XY,
  at: Date,
  speedKmh: number,
  t: Thresholds,
): StartEvaluation {
  const pattern = tr.instance.pattern;
  if (pattern === null) return { streak: null, startM: null };
  const proj = pattern.shape.nearest(xy, 0, t.autoStartMaxProgressM);
  if (proj === null || proj.distance > t.onRouteM) return { streak: null, startM: null };
  const first = pattern.stops[0];
  const atFirstStop = first !== undefined && distance(xy, first.point) <= t.autoStartFirstStopM && speedKmh < t.arrivedMaxSpeedKmh;
  const streak: StartStreak = prev && proj.m >= prev.lastM - STREAK_JITTER_M
    ? {
        startM: prev.startM,
        lastM: Math.max(prev.lastM, proj.m),
        count: prev.count + 1,
        atFirstStopSince: prev.atFirstStopSince ?? (atFirstStop ? at : null),
      }
    : { startM: proj.m, lastM: proj.m, count: 1, atFirstStopSince: atFirstStop ? at : null };
  const moving = speedKmh >= t.arrivedMaxSpeedKmh;
  if (moving && streak.count >= t.autoStartConfirmFixes && proj.m - streak.startM >= t.autoStartMinAdvanceM) {
    return { streak, startM: proj.m };
  }
  return { streak, startM: null };
}

/**
 * Whether the bus may only be moving up to a bay or driving off to the depot
 * (server#551): `before`, the trip it ended last, ended where this one starts,
 * this one is not due for a while, and the bus has not come far along its
 * route. Asked of the trip chooseStart took: a missed one must not start
 * in its place.
 */
export function startsTooEarly(chosen: { trip: TripRuntime; startM: number; streak: StartStreak | null }, before: TripRuntime | undefined, at: Date, t: Thresholds): boolean {
  const end = before?.instance.pattern?.stops.at(-1);
  const first = chosen.trip.instance.pattern?.stops[0];
  return end !== undefined && first !== undefined && chosen.streak !== null && distance(end.point, first.point) <= t.atStartStopM
    && secondsBetween(at, chosen.trip.instance.startAt) > t.earlyStartS
    && chosen.startM - chosen.streak.startM < t.earlyStartMinAdvanceM;
}

/**
 * Several trips could start (e.g. two trips of the same pattern): the one
 * whose planned time at the bus's position is nearest to now, so the bus
 * runs the trip whose planned start is nearest, late or early. Compared in
 * time, not in metres along the route: a trip that has not started by its
 * schedule expects the bus at the first stop, which is always near a bus
 * that starts, so in metres the next trip won over a bus a minute late.
 * Equally near: the trip set for this vehicle before one any vehicle may
 * run, then the earlier one.
 */
export function chooseStart<T extends { trip: TripRuntime; startM: number }>(options: readonly T[], at: Date): T | undefined {
  const keyOf = (o: T): [number, number, number] => {
    const i = o.trip.instance;
    const planned = addSeconds(i.startAt, scheduledOffsetAt(i.pattern?.stops ?? [], o.startM));
    return [
      Math.abs(secondsBetween(planned, at)),
      (o.trip.progress.vehicleId ?? o.trip.scheduledVehicleId) === null ? 1 : 0,
      i.startAt.getTime(),
    ];
  };
  let best: { o: T; key: [number, number, number] } | undefined;
  for (const o of options) {
    const key = keyOf(o);
    if (!best || (key[0] - best.key[0] || key[1] - best.key[1] || key[2] - best.key[2]) < 0) best = { o, key };
  }
  return best?.o;
}
