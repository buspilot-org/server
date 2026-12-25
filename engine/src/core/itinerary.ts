/**
 * Live trips without a pattern: following planned stops (a tour itinerary,
 * `trip_instance_stop`) when there is no shape to match against.
 * Rules (engine/README.md, "Live trips"):
 *
 * - **Order, not circles.** Plain geofence circles caused the trial app's
 *   false and double alerts: the bus entered the circle of a later stop
 *   first (loops, the same hotel at the start and the end). Here only the
 *   *next stop* (the first one after the last stop reached) can be arrived
 *   at or passed by being near it. Being near any other stop does nothing,
 *   except for the explicit skip rule below.
 * - **Near:** within itineraryArrivedRadiusM of the stop. **Arrived:** near
 *   and slower than arrivedMaxSpeedKmh.
 * - **Passed:** the bus came near the next stop without stopping (also
 *   between two fixes) and then left it (farther than itineraryLeaveM for
 *   itineraryLeaveFixes fixes), or came nearer to the stop after it;
 *   `passed_at` is the last time it was near. A drive-by no fix came near:
 *   passed once the bus, moving, is beyond it on the leg from the stop
 *   before and comes near the stop after it.
 * - **Skip:** a later stop the bus did not reach in order (a GPS gap, a stop
 *   the bus never came near) is arrived at only after the bus has stood
 *   near it for itinerarySkipDwellS: with a planned time, not earlier than
 *   itinerarySkipEarlyS before it (any later stop); without one, at most
 *   itinerarySkipStops places after the next stop. The stops between are
 *   passed. No skip while the bus stands at the stop it is at, and none to
 *   a stop at the same place as the last stop reached (a loop tour's hotel).
 * - **Departed:** only by leaving: farther than itineraryLeaveM from the
 *   stop for itineraryLeaveFixes fixes in a row, or arriving at a later stop.
 *   Never by time: a long planned stay (10:30–12:00) stays `arrived` however
 *   long the bus stands there, and later stops are not passed. A next stop
 *   at the same place (a planned pick-up where the group was dropped off) is
 *   arrived at once its planned time has come.
 * - Arriving at, departing or passing a stop closes every open stop before
 *   it (a stop staff inserted before the one the bus is at).
 * - **Progress** (`progress_m`): straight-line distance along the planned
 *   stops: up to the last stop reached, plus the position projected onto
 *   the leg to the next stop. Only grows.
 * - There is no route to leave: such a trip is never off route.
 * - **Stops in any order** (server#120): staff marked the last planned stops
 *   so. All rules above count in the order the bus serves them
 *   (servingOrder): the stops before in plan order, then the marked ones
 *   reached so far, as they came. While two or more of them are open, any
 *   of them can be next: the nearest one is arrived at once the bus has
 *   been near it for itineraryAnyOrderDwellS, and none is ever passed. The
 *   last open one is a next stop like any other.
 */
import type { Thresholds } from '../config.ts';
import type { XY } from '../geo/plane.ts';
import { distance } from '../geo/plane.ts';
import type { StopChange } from './stops.ts';
import { addSeconds, secondsBetween } from './time.ts';
import type { Itinerary, ItineraryProgress, ItineraryStop, StopProgress } from './types.ts';
import { isFinalStopState, stopStateRank } from './types.ts';

export interface ItineraryFix {
  xy: XY;
  at: Date;
  speedKmh: number;
  /** The previous fix of the trip, if known: a stop between two fixes counts as come near. */
  prevXY: XY | null;
}

/** Longest movement between two fixes looked at for "came near" (m). */
const MAX_SEGMENT_M = 1000;

export interface ItineraryState {
  stops: readonly StopProgress[];
  itinerary: ItineraryProgress;
  /** Consecutive fixes away from the stop the bus is at (or came near). */
  leaveCount: number;
  progressM: number;
}

export interface ItineraryResult {
  stops: StopProgress[];
  itinerary: ItineraryProgress;
  leaveCount: number;
  progressM: number;
  changes: StopChange[];
}

const isOpen = (s: StopProgress | undefined): boolean => s !== undefined && (s.state === 'upcoming' || s.state === 'approaching');

/** Index of the last stop arrived at, departed or passed; -1 if none. */
function lastReached(stops: readonly StopProgress[]): number {
  let r = -1;
  stops.forEach((s, i) => {
    if (!isOpen(s)) r = i;
  });
  return r;
}

/**
 * The planned stops in the order the bus serves them, as indices into the
 * plan: those before the stops in any order, then the ones of these already
 * reached, as the bus came to them, then `together`: open ones at the same
 * place as the marked stop the bus is at (within itineraryArrivedRadiusM),
 * served with it. `open`: the ones not reached yet, in plan order; which of
 * them is next is not known while there are two or more.
 */
function servingOrder(itin: Itinerary, stops: readonly StopProgress[], t: Thresholds): { known: number[]; open: number[]; together: number[] } {
  const from = itin.anyOrderFrom ?? itin.stops.length;
  const known: number[] = [];
  const reached: number[] = [];
  const open: number[] = [];
  itin.stops.forEach((_, i) => {
    if (i < from) known.push(i);
    else (isOpen(stops[i]) ? open : reached).push(i);
  });
  const time = (i: number): number => {
    const s = stops[i];
    // The bus is there now: the last one reached.
    if (s === undefined || s.state === 'arrived') return Infinity;
    return (s.arrivedAt ?? s.departedAt ?? s.passedAt)?.getTime() ?? 0;
  };
  reached.sort((a, b) => (time(a) === time(b) ? a - b : time(a) - time(b)));
  known.push(...reached);
  const at = reached[reached.length - 1];
  const together = at !== undefined && stops[at]?.state === 'arrived' ? open.filter((i) => samePoint(itin, i, at, t)) : [];
  known.push(...together);
  return { known, open: open.filter((i) => !together.includes(i)), together };
}

/**
 * The stops in any order (sequences) being served now: the one the bus is
 * at, and the open ones at the same place. A trip that ends here leaves
 * nobody waiting at them (server#516).
 */
export function servedNow(itin: Itinerary, stops: readonly StopProgress[], t: Thresholds): ReadonlySet<number> {
  if (itin.anyOrderFrom === undefined) return NONE;
  const { together } = servingOrder(itin, stops, t);
  const at = itin.stops.findIndex((_, i) => i >= (itin.anyOrderFrom ?? 0) && stops[i]?.state === 'arrived');
  return new Set([at, ...together].flatMap((i) => itin.stops[i]?.sequence ?? []));
}

/** Two planned stops at the same place. */
function samePoint(itin: Itinerary, i: number, j: number, t: Thresholds): boolean {
  const a = itin.stops[i];
  const b = itin.stops[j];
  return a !== undefined && b !== undefined && distance(a.point, b.point) <= t.itineraryArrivedRadiusM;
}

/**
 * An open stop in any order at the place the bus comes from (the school it
 * leaves and returns to): standing there, or coming back to it, is not yet
 * that stop, before its own planned time has come.
 */
function notYetBack(itin: Itinerary, stops: readonly StopProgress[], known: readonly number[], i: number, at: Date, t: Thresholds): boolean {
  const from = known.findLast((k) => !isOpen(stops[k])) ?? known[0];
  return from !== undefined && samePoint(itin, i, from, t) && !due(itin.stops[i], undefined, at);
}

/** The state changes of these stops; a state only moves forward. */
function changesOf(before: readonly StopProgress[], after: readonly StopProgress[]): StopChange[] {
  const changes: StopChange[] = [];
  after.forEach((s, i) => {
    const b = before[i];
    if (b === undefined || s === b) return;
    if (stopStateRank[s.state] <= stopStateRank[b.state]) throw new Error('stop state can only move forward');
    changes.push({ sequence: s.sequence, from: b.state, to: s.state });
  });
  return changes;
}

/** The plan's stops at these indices, in this order, with the straight-line distances along it. */
function planInOrder(plan: readonly ItineraryStop[], order: readonly number[]): ItineraryStop[] {
  const out: ItineraryStop[] = [];
  for (const i of order) {
    const s = plan[i];
    if (s === undefined) continue;
    const prev = out[out.length - 1];
    out.push({ ...s, distM: prev === undefined ? 0 : prev.distM + distance(prev.point, s.point) });
  }
  return out;
}

function nearest(indices: readonly number[], dist: (i: number) => number): number | undefined {
  let best: number | undefined;
  for (const i of indices) if (best === undefined || dist(i) < dist(best)) best = i;
  return best;
}

/** Applies one fix. `prev.stops` must be in the itinerary's order (as progressFromRow builds them). */
export function updateItinerary(itin: Itinerary, prev: ItineraryState, fix: ItineraryFix, t: Thresholds): ItineraryResult {
  if (itin.anyOrderFrom === undefined) return followPlan(itin.stops, prev, fix, t, false, NONE);
  const { known: sofar, open: all, together } = servingOrder(itin, prev.stops, t);
  const known = sofar.slice(0, sofar.length - together.length);
  const choice = all.length > 1;
  const open = choice ? all.filter((i) => !notYetBack(itin, prev.stops, known, i, fix.at, t)) : all;
  const dist = (i: number): number => {
    const s = itin.stops[i];
    return s === undefined ? Infinity : distance(fix.xy, s.point);
  };
  // The stop that may be next: the one the bus is standing at, else the nearest.
  const standing = open.find((i) => itin.stops[i]?.sequence === prev.itinerary.dwell?.sequence && dist(i) <= t.itineraryArrivedRadiusM);
  const lead = standing ?? nearest(open, dist);
  // Of the stops served with the one the bus is at, the nearest comes next; at a
  // stop beside them all, the bus has moved on to that one.
  const beside = [known[known.length - 1], ...together].every((i) => lead !== undefined && (i === undefined || dist(lead) < dist(i)));
  const order = [...known, ...(beside ? [] : together.toSorted((a, b) => dist(a) - dist(b))), ...(lead === undefined ? [] : [lead])];
  const r = followPlan(planInOrder(itin.stops, order), { ...prev, stops: order.flatMap((i) => prev.stops[i] ?? []) }, fix, t, choice && lead !== undefined, new Set(together.flatMap((i) => itin.stops[i]?.sequence ?? [])));
  const stops = [...prev.stops];
  order.forEach((i, k) => {
    const s = r.stops[k];
    if (s !== undefined) stops[i] = s;
  });
  // Left the stop the bus was at: the open ones at the same place were served
  // with it. Moved on to one of them: the others stay open.
  const was = known[known.length - 1];
  const left = was === undefined ? undefined : stops[was];
  if (left?.state === 'departed' && together.length > 0) {
    const next = together.find((i) => stops[i]?.state === 'arrived');
    for (const i of together) {
      const s = prev.stops[i];
      if (s === undefined || i === next) continue;
      stops[i] = next !== undefined ? s : { ...s, state: 'departed', arrivedAt: left.arrivedAt, departedAt: left.departedAt };
    }
  }
  return { ...r, stops, changes: changesOf(prev.stops, stops) };
}

/**
 * One fix along stops in this order. `choice`: the last one is only one of
 * several that may be next (stops in any order). `together`: stops
 * (sequences) served with the one the bus is at.
 */
function followPlan(
  plan: readonly ItineraryStop[], prev: ItineraryState, fix: ItineraryFix, t: Thresholds, choice: boolean, together: ReadonlySet<number>,
): ItineraryResult {
  const n = plan.length;
  const stops = [...prev.stops];
  let leaveCount = prev.leaveCount;
  let { touchedSeq, touchedAt, dwell } = prev.itinerary;
  const dist = (i: number): number => {
    const p = plan[i];
    return p === undefined ? Infinity : distance(fix.xy, p.point);
  };
  const near = (i: number): boolean => dist(i) <= t.itineraryArrivedRadiusM;
  // Came near between the previous fix and this one (fixes far apart at speed).
  const seg = fix.prevXY !== null && distance(fix.prevXY, fix.xy) <= MAX_SEGMENT_M ? fix.prevXY : null;
  const touches = (i: number): boolean => {
    const p = plan[i];
    if (p === undefined) return false;
    return near(i) || (seg !== null && segmentDistance(p.point, seg, fix.xy) <= t.itineraryArrivedRadiusM);
  };
  const samePlace = (i: number, j: number): boolean => {
    const a = plan[i];
    const b = plan[j];
    return a !== undefined && b !== undefined && distance(a.point, b.point) <= t.itineraryArrivedRadiusM;
  };
  const slow = fix.speedKmh < t.arrivedMaxSpeedKmh;
  /** i is only one of several stops that may be next: near it, the bus may be driving past. */
  const undecided = (i: number): boolean => choice && i === n - 1;
  const set = (i: number, next: Partial<StopProgress>): void => {
    const s = stops[i];
    if (s !== undefined) stops[i] = { ...s, ...next };
  };
  /** Closes every open stop before j: departed if the bus is there, else passed. */
  const closeBefore = (j: number, at: Date): void => {
    for (let i = 0; i < j; i++) {
      const s = stops[i];
      if (s === undefined || isFinalStopState(s.state)) continue;
      set(i, s.state === 'arrived' ? { state: 'departed', departedAt: at } : { state: 'passed', passedAt: at });
    }
  };
  const reset = (): void => {
    leaveCount = 0;
    touchedSeq = null;
    touchedAt = null;
    dwell = null;
  };
  const arrive = (j: number, at: Date): void => {
    closeBefore(j, at);
    set(j, { state: 'arrived', arrivedAt: at });
    reset();
  };

  let base = lastReached(stops);
  let atStop = stops[base]?.state === 'arrived' ? base : -1;
  let nxt = base + 1;
  if (touchedSeq !== plan[nxt]?.sequence) {
    touchedSeq = null;
    touchedAt = null;
  }

  // 1. Leaving the stop the bus is at, or the next stop it came near without stopping.
  const anchor = atStop >= 0 ? atStop : touchedAt !== null ? nxt : -1;
  if (anchor >= 0) {
    leaveCount = dist(anchor) > t.itineraryLeaveM ? leaveCount + 1 : 0;
    if (leaveCount >= t.itineraryLeaveFixes) {
      // The next stop, come near while the bus stood at this one, stays come near
      // (passed at the departure at the earliest).
      const kept = anchor === atStop && touchedAt !== null ? touchedSeq : null;
      if (anchor === atStop) {
        closeBefore(atStop, fix.at);
        set(atStop, { state: 'departed', departedAt: fix.at });
      } else {
        const passedAt = touchedAt ?? fix.at;
        closeBefore(nxt, passedAt);
        set(nxt, { state: 'passed', passedAt });
      }
      reset();
      base = lastReached(stops);
      atStop = -1;
      nxt = base + 1;
      if (kept !== null && kept === plan[nxt]?.sequence) {
        touchedSeq = kept;
        touchedAt = fix.at;
      }
    }
  } else {
    leaveCount = 0;
  }

  // 2. Driving past the next stop: nearer to the one after it than to it → passed.
  while (touchedAt !== null && atStop < 0 && nxt + 1 < n && near(nxt + 1) && dist(nxt + 1) < dist(nxt)) {
    closeBefore(nxt, touchedAt);
    set(nxt, { state: 'passed', passedAt: touchedAt });
    reset();
    nxt++;
  }
  // A drive-by no fix came near (fixes far apart, a GPS gap): passed once the
  // bus, moving, is beyond it on its way from the stop before and comes near
  // the stop after it. A later stop's circle entered on the way *to* the
  // next stop does not count: the bus is not beyond the next stop then.
  if (touchedAt === null && atStop < 0 && !slow && nxt >= 1 && nxt + 1 < n && touches(nxt + 1) && beyond(plan[nxt - 1], plan[nxt], fix.xy)) {
    closeBefore(nxt, fix.at);
    set(nxt, { state: 'passed', passedAt: fix.at });
    reset();
    nxt++;
  }
  if (nxt < n && !undecided(nxt) && touches(nxt)) {
    touchedSeq = plan[nxt]?.sequence ?? null;
    touchedAt = fix.at;
  }

  // 3. Arrival: the first stop in plan order the bus may arrive at and is slow near.
  let target = -1;
  /** Seconds the bus must have been near the target before it counts as arrived. */
  let confirmS = 0;
  // Standing at the stop it is at, the bus skips nothing (the hotel at the end of a loop tour).
  const standing = atStop >= 0 && near(atStop);
  // One of several stops, where the bus already stood: it counts until the bus is no longer near.
  const stood = undecided(nxt) && dwell !== null && dwell.sequence === plan[nxt]?.sequence;
  if (slow || stood) {
    for (let j = nxt; j < n; j++) {
      if (!near(j)) continue;
      if (j === nxt) {
        // At the stop it is at, the bus arrives at the next one only once it is
        // closer to it; at the same place, once its planned time has come
        // (stops in any order: closer is enough).
        if (atStop < 0 || !near(atStop) || (samePlace(j, atStop) && !together.has(plan[j]?.sequence ?? NaN) ? due(plan[j], plan[atStop], fix.at) : dist(j) < dist(atStop))) {
          target = j;
          if (undecided(j)) confirmS = t.itineraryAnyOrderDwellS;
          break;
        }
        continue;
      }
      if (!standing && (base < 0 || !samePlace(j, base)) && skipAllowed(plan[j], j - nxt, fix.at, t)) {
        target = j;
        confirmS = t.itinerarySkipDwellS;
        break;
      }
    }
  }
  const targetSeq = plan[target]?.sequence;
  if (target >= 0 && targetSeq !== undefined && confirmS === 0) {
    arrive(target, fix.at);
  } else if (target >= 0 && targetSeq !== undefined) {
    // A skip, or one of several stops: confirmed by standing there.
    if (dwell?.sequence !== targetSeq) dwell = { sequence: targetSeq, since: fix.at };
    if (secondsBetween(dwell.since, fix.at) >= confirmS) arrive(target, dwell.since);
  } else if (dwell !== null && !near(plan.findIndex((p) => p.sequence === dwell?.sequence))) {
    // Still standing there with a jittery GPS speed keeps the skip being confirmed.
    dwell = null;
  }

  // 4. Progress along the planned stops.
  const progressM = Math.max(prev.progressM, progressAlong(plan, stops, fix.xy));

  return { stops, itinerary: { touchedSeq, touchedAt, dwell }, leaveCount, progressM, changes: changesOf(prev.stops, stops) };
}

/** Distance from p to the segment a–b. */
function segmentDistance(p: XY, a: XY, b: XY): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  const f = len2 === 0 ? 0 : Math.min(1, Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return distance(p, { x: a.x + f * dx, y: a.y + f * dy });
}

/** The position projects beyond `to` on the leg from → to. */
function beyond(from: ItineraryStop | undefined, to: ItineraryStop | undefined, xy: XY): boolean {
  if (from === undefined || to === undefined) return false;
  const dx = to.point.x - from.point.x;
  const dy = to.point.y - from.point.y;
  const len2 = dx * dx + dy * dy;
  return len2 > 0 && ((xy.x - from.point.x) * dx + (xy.y - from.point.y) * dy) / len2 > 1;
}

/** The next stop's planned time (or the current stop's planned departure) has come. */
function due(next: ItineraryStop | undefined, current: ItineraryStop | undefined, at: Date): boolean {
  const time = next?.plannedArrival ?? next?.plannedDeparture ?? current?.plannedDeparture ?? null;
  return time !== null && at >= time;
}

/** A later stop `ahead` places after the next one may be skipped to (confirmed by standing there). */
function skipAllowed(stop: ItineraryStop | undefined, ahead: number, at: Date, t: Thresholds): boolean {
  const planned = stop?.plannedArrival ?? stop?.plannedDeparture ?? null;
  if (planned === null) return ahead <= t.itinerarySkipStops;
  return at >= addSeconds(planned, -t.itinerarySkipEarlyS);
}

/** Straight-line distance along the planned stops to where the bus is. */
function progressAlong(plan: readonly ItineraryStop[], stops: readonly StopProgress[], xy: XY): number {
  const reached = lastReached(stops);
  const from = plan[reached];
  const to = plan[reached + 1];
  if (stops[reached]?.state === 'arrived' || to === undefined) return from?.distM ?? 0;
  if (from === undefined) return 0;
  const leg = to.distM - from.distM;
  if (leg <= 0) return from.distM;
  const dx = to.point.x - from.point.x;
  const dy = to.point.y - from.point.y;
  const f = ((xy.x - from.point.x) * dx + (xy.y - from.point.y) * dy) / (leg * leg);
  return from.distM + Math.min(1, Math.max(0, f)) * leg;
}

/**
 * ETAs for the open stops not yet arrived at, in plan order:
 * - starting now from the bus, or, while it stands at a stop, from that stop
 *   at its planned departure (not before now): a long planned stay is not
 *   a delay, and the later stops wait for it;
 * - travel to each stop: the planned time between the two stops (planned
 *   arrival minus the previous stop's planned departure), for the first
 *   leg in proportion to the straight-line distance still to go; without
 *   planned times, the time by road (`roads`, routing/road-times.ts,
 *   server#124) or, while there is none, the straight-line distance ×
 *   itineraryDetourFactor at itinerarySpeedKmh;
 * - never sooner than the straight-line distance at etaMaxSpeedKmh, except
 *   by road: an expressway is faster;
 * - before the first stop is reached, never before the planned arrival;
 * - the bus leaves a stop at its planned departure, or at once if the stop
 *   has none.
 *
 * Stops in any order (server#120): while two or more are open, only the one
 * the bus is clearly on its way to has an ETA (leadStop); the others have
 * none, since any time would be a guess. The last open one has one again.
 */
export function itineraryEtas(itin: Itinerary, stops: readonly StopProgress[], xy: XY, now: Date, t: Thresholds, roads: LegTimes | null = null): Map<number, Date> {
  if (itin.anyOrderFrom === undefined) return planEtas(itin.stops, stops, xy, now, t, NONE, NONE, roads).etas;
  const { known, open, together } = servingOrder(itin, stops, t);
  const next = open.length > 1 ? leadStop(itin, stops, known, open, xy, now, t) : open[0];
  const order = next === undefined ? known : [...known, next];
  return planEtas(withoutStays(itin, order), order.flatMap((i) => stops[i] ?? []), xy, now, t, reordered(itin, order), new Set(together.flatMap((i) => itin.stops[i]?.sequence ?? [])), roads).etas;
}

/**
 * Drive times by road (s) for legs without planned times; null: not known,
 * so the straight line counts. `soon`: the first answer may come any moment;
 * until then the stops from there on get no new arrival time, as an alert goes
 * out only once. Neither call waits.
 */
export interface LegTimes {
  /** From where the bus is to the stop it drives to; `from`: the last stop reached, if any. */
  toNext(from: ItineraryStop | undefined, to: ItineraryStop, xy: XY, now: Date): number | 'soon' | null;
  /** From one stop to the next. */
  between(from: ItineraryStop, to: ItineraryStop): number | 'soon' | null;
}

const NONE: ReadonlySet<number> = new Set();

/**
 * The plan in this order. A stop served earlier or later than planned has no
 * planned departure any more: the bus does not wait for a time that was
 * meant for another order.
 */
function withoutStays(itin: Itinerary, order: readonly number[]): ItineraryStop[] {
  return planInOrder(itin.stops, order).map((s, k) => (order[k] === k ? s : { ...s, plannedDeparture: null }));
}

/** The stops (sequences) in this order that do not follow the one before them in the plan. */
function reordered(itin: Itinerary, order: readonly number[]): ReadonlySet<number> {
  const out = new Set<number>();
  order.forEach((i, k) => {
    const s = itin.stops[i];
    if (k > 0 && s !== undefined && order[k - 1] !== i - 1) out.add(s.sequence);
  });
  return out;
}

/**
 * The open stop (index) the bus is clearly on its way to, while several are
 * open: it has left the last stop, and the nearest open one is at most
 * itineraryAnyOrderLeadRatio times as far away as any other, and as it was
 * from the last stop. One that has an ETA already keeps it a little longer,
 * so GPS jitter does not switch it on and off.
 */
function leadStop(itin: Itinerary, stops: readonly StopProgress[], known: readonly number[], all: readonly number[], xy: XY, now: Date, t: Thresholds): number | undefined {
  const open = all.filter((i) => !notYetBack(itin, stops, known, i, now, t));
  const last = known[known.length - 1];
  if (last === undefined || known.some((i) => isOpen(stops[i])) || stops[last]?.state === 'arrived') return undefined;
  const dist = (i: number, from: XY): number => {
    const s = itin.stops[i];
    return s === undefined ? Infinity : distance(from, s.point);
  };
  const lead = nearest(open, (i) => dist(i, xy));
  const from = itin.stops[last]?.point;
  if (lead === undefined || from === undefined) return undefined;
  const other = Math.min(...open.filter((i) => i !== lead).map((i) => dist(i, xy)));
  const ratio = Math.min(1, t.itineraryAnyOrderLeadRatio + (stops[lead]?.eta ? 0.1 : 0));
  return dist(lead, xy) <= ratio * Math.min(other, dist(lead, from)) ? lead : undefined;
}

/** With more open stops than this, no latest arrival is worked out: it would not be minutes away. */
const MAX_LATEST_STOPS = 10;

/**
 * Stops at the same place as the marked stop the bus is at: now. The other
 * stops in any order while two or more are open: until when the bus is at
 * each of them, whichever order it takes (all the others first, always the
 * farthest one next), without stays. Under way to some of them, those
 * clearly farther off than the stop do not count as before it (as in
 * leadStop, for stops close together). Only for alerts "N minutes before"
 * (due.ts), never shown: the bus may well come sooner.
 */
export function latestArrivals(itin: Itinerary, stops: readonly StopProgress[], xy: XY, now: Date, t: Thresholds): Map<number, Date> {
  const out = new Map<number, Date>();
  if (itin.anyOrderFrom === undefined) return out;
  const { known, open: all, together } = servingOrder(itin, stops, t);
  for (const i of together) {
    const s = itin.stops[i];
    if (s !== undefined) out.set(s.sequence, now);
  }
  const open = all.length < 2 ? [] : all.filter((i) => !notYetBack(itin, stops, known, i, now, t));
  if (open.length === 0 || open.length > MAX_LATEST_STOPS) return out;
  const start = planEtas(withoutStays(itin, known), known.flatMap((i) => stops[i] ?? []), xy, now, t, reordered(itin, known));
  const last = known[known.length - 1];
  const from = last === undefined || !isFinalStopState(stops[last]?.state ?? 'upcoming') ? undefined : itin.stops[last]?.point;
  for (const target of open) {
    const goal = itin.stops[target];
    if (goal === undefined) continue;
    const d = distance(xy, goal.point);
    const heading = from !== undefined && d <= t.itineraryAnyOrderLeadRatio * distance(goal.point, from);
    const before = open.filter((i) => i !== target).flatMap((i) => itin.stops[i] ?? []);
    const rest = new Set(before.filter((s) => !heading || d > t.itineraryAnyOrderLeadRatio * distance(xy, s.point)));
    let pos = start.pos;
    let m = 0;
    while (rest.size > 0) {
      let far: ItineraryStop | undefined;
      for (const s of rest) if (far === undefined || distance(pos, s.point) > distance(pos, far.point)) far = s;
      if (far === undefined) break;
      m += distance(pos, far.point);
      pos = far.point;
      rest.delete(far);
    }
    out.set(goal.sequence, addSeconds(start.time, travelTime(m + distance(pos, goal.point), t)));
  }
  return out;
}

/** The open stops (sequences) whose order is not decided yet; none once at most one is open. */
export function undecidedStops(itin: Itinerary, stops: readonly StopProgress[], t: Thresholds): number[] {
  if (itin.anyOrderFrom === undefined) return [];
  const { open } = servingOrder(itin, stops, t);
  return open.length < 2 ? [] : open.flatMap((i) => itin.stops[i]?.sequence ?? []);
}

/** Travel time (s) for a straight-line distance (m) without planned times. */
function travelTime(m: number, t: Thresholds): number {
  return (m * t.itineraryDetourFactor) / (t.itinerarySpeedKmh / 3.6);
}

/**
 * ETAs along stops in this order, and when and where the bus is after the
 * last of them. `moved`: stops that do not follow the one before them in
 * the plan; the planned time between the two may include a detour, so the
 * distance decides if it gives an earlier time. `here`: stops at the same
 * place as the one the bus is at: only the distance counts.
 */
function planEtas(
  plan: readonly ItineraryStop[], stops: readonly StopProgress[], xy: XY, now: Date, t: Thresholds, moved: ReadonlySet<number>, here: ReadonlySet<number> = NONE,
  roads: LegTimes | null = null,
): { etas: Map<number, Date>; time: Date; pos: XY } {
  const out = new Map<number, Date>();
  const reached = lastReached(stops);
  const at = plan[reached];
  const dwelling = at !== undefined && stops[reached]?.state === 'arrived';
  let time = dwelling && at.plannedDeparture !== null && at.plannedDeparture > now ? at.plannedDeparture : now;
  let pos: XY = dwelling ? at.point : xy;
  let prev: ItineraryStop | undefined = at;
  let sure = true;
  for (let k = reached + 1; k < plan.length; k++) {
    const stop = plan[k];
    const s = stops[k];
    if (stop === undefined || s === undefined || (s.state !== 'upcoming' && s.state !== 'approaching')) continue;
    if (here.has(stop.sequence)) {
      const soon = addSeconds(now, travelTime(distance(xy, stop.point), t));
      out.set(stop.sequence, soon);
      if (soon > time) time = soon;
      continue;
    }
    const d = distance(pos, stop.point);
    const leaveAt = prev?.plannedDeparture ?? prev?.plannedArrival ?? null;
    const span = leaveAt !== null && stop.plannedArrival !== null ? secondsBetween(leaveAt, stop.plannedArrival) : null;
    let travelS: number;
    let byRoad: number | 'soon' | null = null;
    if (span !== null && span > 0 && prev !== undefined) {
      const leg = distance(prev.point, stop.point);
      travelS = leg > 1 ? span * Math.min(1, d / leg) : span;
      if (moved.has(stop.sequence)) travelS = Math.min(travelS, travelTime(d, t));
    } else {
      byRoad = pos === xy ? roads?.toNext(prev, stop, xy, now) ?? null : prev === undefined ? null : roads?.between(prev, stop) ?? null;
      if (byRoad === 'soon') {
        sure = false;
        byRoad = null;
      }
      travelS = byRoad ?? travelTime(d, t);
    }
    if (byRoad === null) travelS = Math.max(travelS, d / (t.etaMaxSpeedKmh / 3.6));
    let eta = addSeconds(time, travelS);
    // Before the first stop is reached (the window opens before it), the
    // plan holds: an early bus does not make the ETAs early.
    if (reached < 0 && stop.plannedArrival !== null && stop.plannedArrival > eta) eta = stop.plannedArrival;
    if (sure) out.set(stop.sequence, eta);
    time = stop.plannedDeparture !== null && stop.plannedDeparture > eta ? stop.plannedDeparture : eta;
    pos = stop.point;
    prev = stop;
  }
  return { etas: out, time, pos };
}
