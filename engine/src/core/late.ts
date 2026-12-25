/**
 * Late positions of a shift that has ended (server#374): the engine closed
 * the trip and ended the shift by itself while the bus drove on without
 * signal. The phone sends those positions later. They are kept for the trip
 * history while they show that the bus was still on its trip, and the
 * shift's end moves to the last one that brought the bus forward.
 *
 * The trip is followed on a copy of its progress (the engine's matcher), so
 * nothing here reaches the trip itself, the live API or alerts.
 */
import type { Thresholds } from '../config.ts';
import type { XY } from '../geo/plane.ts';
import { windowOpen } from './assigner.ts';
import { allStopsFinal } from './stops.ts';
import { secondsBetween } from './time.ts';
import type { TripProgress, TripRuntime } from './types.ts';

/** The bus has moved on along its trip when it is this much further (m): GPS jitter of a parked bus is less. */
const MOVED_M = 50;

/** The shift's end is written at most once per this much driving time (s); the rest with the next tick. */
export const SHIFT_END_WRITE_S = 300;

/** One ended shift's trip, followed with its late positions. */
export interface LateTrip {
  shiftId: string;
  vehicleId: string;
  tripInstanceId: string;
  /** A copy: the trip's own progress stays as it ended. */
  progress: TripProgress;
  /** Where and when the bus last moved on along the trip. */
  movedM: number;
  movedAt: Date | null;
  /** The bus reached its final stop: what comes after is not the trip. */
  finished: boolean;
  /** The last position kept. */
  keptAt: Date | null;
  keptXY: XY | null;
  /** The shift's end as the positions show it, and as written. */
  endAt: Date | null;
  endWritten: Date | null;
}

/**
 * The trip a late position can belong to: the one the vehicle started last
 * before it, if its window closed on it before the final stop. A trip that
 * was finished or ended by staff is over; one without a route or planned
 * stops shows nothing.
 */
export function lateTripOf(trips: Iterable<TripRuntime>, vehicleId: string, at: Date, t: Thresholds): TripRuntime | undefined {
  let last: TripRuntime | undefined;
  for (const tr of trips) {
    const p = tr.progress;
    if (p.vehicleId !== vehicleId || p.startedAt === null || p.startedAt > at) continue;
    if (!last || p.startedAt > (last.progress.startedAt ?? at)) last = tr;
  }
  if (!last || (last.instance.pattern === null && last.instance.itinerary === null)) return undefined;
  const p = last.progress;
  if (p.status !== 'completed' || p.reachedFinalStop || allStopsFinal(p.stops)) return undefined;
  // Ended while its window was open: by staff or the driver, not by the engine.
  return p.endedAt !== null && !windowOpen(last, p.endedAt, t) ? last : undefined;
}

export function startLateTrip(shiftId: string, vehicleId: string, tr: TripRuntime): LateTrip {
  return {
    shiftId, vehicleId, tripInstanceId: tr.instance.id, progress: { ...tr.progress, status: 'active' },
    movedM: tr.progress.progressM, movedAt: tr.progress.progressAt, finished: false, keptAt: null, keptXY: null, endAt: null, endWritten: null,
  };
}

/**
 * Takes the progress after one more position. True if the position shows the
 * bus on its trip: on the route, before or at the final stop, and moving on (or serving a stop)
 * within the last `quietS` (a bus parked along the route is not on its trip
 * for ever).
 */
export function advanceLateTrip(l: LateTrip, progress: TripProgress, at: Date, quietS: number): boolean {
  // A stop reached or left counts too: with stops in any order (server#120)
  // the distance along the plan may stand still while the bus drives to another one.
  const served = progress.stops.some((s, i) => s.state !== l.progress.stops[i]?.state && s.state !== 'approaching');
  l.progress = progress;
  if (progress.offRouteSince !== null || progress.awaySince !== null) return false;
  const finished = progress.reachedFinalStop || allStopsFinal(progress.stops);
  if (finished || served || progress.progressM - l.movedM >= MOVED_M) {
    l.movedM = progress.progressM;
    l.movedAt = at;
    l.endAt = at;
  }
  l.finished = finished;
  return l.movedAt !== null && secondsBetween(l.movedAt, at) <= quietS;
}
