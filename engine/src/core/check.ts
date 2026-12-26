/**
 * The system check (server#31): from the engine's point of view, can riders
 * see this vehicle? Pure functions over the engine's memory; the HTTP layer
 * (src/http/staff.ts) adds who may ask and the live API's access data.
 *
 * Everything here is a status code. The apps turn the codes into words; the
 * engine never sends text for people.
 */
import type { Thresholds } from '../config.ts';
import type { DueTrip } from './assigner.ts';
import { activeTrip, compareDue, tripWindow, windowOpen } from './assigner.ts';
import { localDate } from './time.ts';
import type { TripRuntime, Vehicle } from './types.ts';
import { firstStop, hasTimetable } from './types.ts';

/** The last position the engine received for a vehicle (since it started). */
export interface Received {
  /** Wall clock when it arrived. */
  receivedAt: Date;
  /** The position's fix time. */
  fixAt: Date;
  /** The open shift whose phone sent it; null: the vehicle's fixed device ID. */
  shiftId: string | null;
}

export type TripCheck =
  /** Running now, or due (its window is open; it starts when the bus moves along the route). */
  | { status: 'running' | 'due' | 'later'; trip: TripRuntime }
  | { status: 'none'; reason: NoTripReason };

/**
 * - `no_trip_today`: nothing planned today for this vehicle (or for any vehicle of the operator).
 * - `no_trip_left_today`: this vehicle's trips today are over.
 * - `other_vehicles`: trips are planned today, but for other vehicles.
 */
export type NoTripReason = 'no_trip_today' | 'no_trip_left_today' | 'other_vehicles';

/** The vehicle a planned trip is for (null = any vehicle of the operator). */
export function tripVehicle(tr: TripRuntime): string | null {
  return tr.progress.vehicleId ?? (tr.instance.kind === 'live' ? null : tr.scheduledVehicleId);
}

/** Whether this vehicle may run the trip (live trips only with their vehicle). */
function mayRun(tr: TripRuntime, vehicle: Vehicle): boolean {
  if (tr.instance.operatorId !== vehicle.operatorId) return false;
  const v = tripVehicle(tr);
  if (tr.instance.kind === 'live') return v === vehicle.id;
  return v === null || v === vehicle.id;
}

/**
 * The trip the engine follows now or will match next for this vehicle:
 * the running trip; else a due one (window open, whatever its service day: the vehicle's own live
 * trips first, then scheduled trips set for it and its live trips with a planned start, then trips any vehicle may
 * run; within each the nearest planned start, as the engine ranks them; but those from the first stop
 * where the vehicle waits go before them all); else the next one today
 * (operator's local date) whose window has not opened yet; else none, with
 * a reason.
 */
export function tripCheck(
  trips: Iterable<TripRuntime>, vehicle: Vehicle, now: Date, timezone: string, t: Thresholds,
  /** The first stop at which the vehicle waits, if it does: due trips from there go before the others. */
  waitingAt?: string,
): TripCheck {
  const list = [...trips];
  const running = activeTrip(list, vehicle.id);
  if (running) return { status: 'running', trip: running };

  const today = localDate(now, timezone);
  const due: DueTrip[] = [];
  let later: TripRuntime | undefined;
  let ownToday = false;
  let othersToday = false;
  for (const tr of list) {
    if (tr.instance.operatorId !== vehicle.operatorId) continue;
    const isToday = tr.instance.serviceDate === today;
    if (!mayRun(tr, vehicle)) {
      if (isToday && (tr.progress.status === 'planned' || tr.progress.status === 'active')) othersToday = true;
      continue;
    }
    if (tr.progress.status !== 'planned') {
      if (isToday && tr.progress.status !== 'cancelled') ownToday = true;
      continue;
    }
    // Due as the engine sees it: any planned trip with an open window, also
    // one of yesterday's service day running past midnight.
    if (windowOpen(tr, now, t)) {
      const v = tripVehicle(tr);
      due.push({ tr, rank: tr.instance.kind === 'live' && !hasTimetable(tr.instance) ? 0 : v === null ? 2 : 1 });
      continue;
    }
    const from = tripWindow(tr, t).from;
    // Yesterday's service day goes on after midnight (25:00) for the trips still to come (server#373).
    if (!isToday && !(tr.instance.serviceDate < today && from > now)) continue;
    ownToday = true;
    if (from > now && (!later || from < tripWindow(later, t).from)) later = tr;
  }
  // A live trip without a first planned time yields to a due timed one (assigner.ts rule 6).
  const timedLiveDue = due.some((d) => d.tr.instance.kind === 'live' && d.tr.instance.timedStart);
  const candidates = timedLiveDue ? due.filter((d) => d.tr.instance.kind !== 'live' || d.tr.instance.timedStart) : due;
  candidates.sort(compareDue(now));
  const first = (waitingAt === undefined ? undefined : candidates.find((d) => firstStop(d.tr.instance)?.stopId === waitingAt)) ?? candidates[0];
  if (first) return { status: 'due', trip: first.tr };
  if (later) return { status: 'later', trip: later };
  if (ownToday) return { status: 'none', reason: 'no_trip_left_today' };
  return { status: 'none', reason: othersToday ? 'other_vehicles' : 'no_trip_today' };
}

export type PositionStatus = 'received' | 'old' | 'none';
export type PositionFrom = 'this_shift' | 'other_shift' | 'fixed_device';

export interface PositionCheck {
  /**
   * received: arrived within staleAfterS and its fix is not older than that
   * either (a phone without a new GPS fix resends its last one); old:
   * otherwise; none: nothing since the engine started.
   */
  status: PositionStatus;
  receivedAt: Date | null;
  fixAt: Date | null;
  /** Seconds since it was received (null: none). */
  ageS: number | null;
  /** Seconds since its fix time (null: none). */
  fixAgeS: number | null;
  /** Who sent it, compared with the vehicle's open shift (null: none). */
  from: PositionFrom | null;
}

export function positionCheck(r: Received | undefined, openShiftId: string | null, now: Date, staleAfterS: number): PositionCheck {
  if (!r) return { status: 'none', receivedAt: null, fixAt: null, ageS: null, fixAgeS: null, from: null };
  const ageS = Math.max(0, Math.round((now.getTime() - r.receivedAt.getTime()) / 1000));
  const fixAgeS = Math.max(0, Math.round((now.getTime() - r.fixAt.getTime()) / 1000));
  const from: PositionFrom = r.shiftId === null ? 'fixed_device' : r.shiftId === openShiftId ? 'this_shift' : 'other_shift';
  const fresh = ageS <= staleAfterS && fixAgeS <= staleAfterS;
  return { status: fresh ? 'received' : 'old', receivedAt: r.receivedAt, fixAt: r.fixAt, ageS, fixAgeS, from };
}

/** How many riders a trip reaches (counts only, no identities). */
export interface RiderReach {
  routeActive: boolean;
  /** The route is public: anyone can see it. */
  public: boolean;
  /** Audiences with access to the trip (through its route, or a live trip's own audiences). */
  audiences: number;
  /** Devices with an active membership in one of those audiences. */
  members: number;
  /**
   * Devices with a subscription to a stop of the trip (its pattern, or the
   * live trip itself); not re-checked against access, so it can count a
   * device that lost its membership since.
   */
  followers: number;
  /** A live trip whose visible_until has passed. */
  hidden: boolean;
}

export type RidersStatus = 'visible' | 'not_visible' | 'no_trip' | 'unknown';
export type RidersReason = 'route_inactive' | 'trip_hidden' | 'no_audience' | 'no_members' | 'not_loaded';

export interface RidersCheck {
  status: RidersStatus;
  reason: RidersReason | null;
  public: boolean;
  audiences: number;
  members: number;
  followers: number;
}

/** Riders can see the trip: a public route, or an audience with members. */
export function ridersCheck(reach: RiderReach | null | undefined, hasTrip: boolean): RidersCheck {
  const empty = { public: false, audiences: 0, members: 0, followers: 0 };
  if (!hasTrip) return { status: 'no_trip', reason: null, ...empty };
  if (!reach) return { status: 'unknown', reason: 'not_loaded', ...empty };
  const counts = { public: reach.public, audiences: reach.audiences, members: reach.members, followers: reach.followers };
  let reason: RidersReason | null = null;
  if (reach.hidden) reason = 'trip_hidden';
  else if (!reach.routeActive && reach.audiences === 0) reason = 'route_inactive';
  else if (!reach.public && reach.audiences === 0) reason = 'no_audience';
  else if (!reach.public && reach.members === 0) reason = 'no_members';
  return { status: reason === null ? 'visible' : 'not_visible', reason, ...counts };
}
