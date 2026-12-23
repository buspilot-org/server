/**
 * Shifts (server#27, internal concept drivers-vehicles-shifts.md): which
 * vehicle a device's position belongs to, and when a shift ends by
 * itself.
 *
 * - A phone tracks only during an open shift: device → open shift → vehicle.
 *   Positions with a fix time before the shift started are not the shift's
 *   (a phone sending buffered positions from before check-in).
 * - A shift's phone that had no signal sends its buffered positions after
 *   the shift ended (the driver ended it offline, server#348): a position
 *   fixed during a shift that ended within ENDED_SHIFT_LATE_S is still that
 *   shift's.
 * - Installed trackers and dedicated phones send with the vehicle's fixed
 *   device ID (`traccar_device_id`) on a vehicle with `sign_in_required = false`.
 * - Anything else is ignored: nothing about the device is kept.
 *
 * A shift ends automatically (`ended_how = 'automatic'`) when its vehicle
 * runs no trip and
 * - no trip of the vehicle is left for the shift (tripLeftForShift), and it
 *   sent no position for `idleEndS` (since the shift started), or
 * - its last trip ended more than `endMarginS` ago and no other trip is left
 *   for the shift, or
 * - its planned end passed more than `endMarginS` ago and no other trip is
 *   left for the shift, or
 * - it has been open for MAX_SHIFT_S (a forgotten shift on a phone that
 *   keeps sending).
 */
import { localDate } from './time.ts';
import type { TripInstance, Vehicle } from './types.ts';

export interface OpenShift {
  id: string;
  operatorId: string;
  vehicleId: string;
  /** The tracking phone's device ID (OsmAnd `id`); null = no phone tracks. */
  deviceId: string | null;
  startedAt: Date;
  /** End of the planned shift it follows, if any. */
  plannedEndAt: Date | null;
  /** Who is on the shift (ShiftRow.crewKey); compared only. */
  crewKey?: string;
}

/** A shift that ended recently, for its phone's late positions (server#348). */
export interface EndedShift {
  id: string;
  operatorId: string;
  vehicleId: string;
  deviceId: string;
  startedAt: Date;
  endedAt: Date;
}

/** How long after a shift ended its phone's positions from the shift still count (s): a day without signal. */
export const ENDED_SHIFT_LATE_S = 24 * 3600;

/** A shift's state as staff streams see it (server#286): what Office and Crew show. */
export function shiftKey(s: OpenShift): string {
  return [s.vehicleId, s.deviceId ?? '', s.startedAt.toISOString(), s.plannedEndAt?.toISOString() ?? '', s.crewKey ?? ''].join('|');
}

/** The users on a shift now (from crewKey). */
export function crewUserIds(s: OpenShift): string[] {
  return (s.crewKey ?? '').split(',').map((c) => c.split(':')[0] ?? '').filter((u) => u !== '');
}

/** The operators whose open shifts differ between `before` and `after`: a shift started, ended, moved, or its crew or planned end changed. */
export function changedShiftOperators(before: readonly OpenShift[], after: readonly OpenShift[]): string[] {
  const keys = (list: readonly OpenShift[]): Map<string, { op: string; key: string }> =>
    new Map(list.map((s) => [s.id, { op: s.operatorId, key: shiftKey(s) }]));
  const a = keys(before);
  const b = keys(after);
  const ops = new Set<string>();
  for (const [id, x] of a) if (b.get(id)?.key !== x.key) ops.add(x.op);
  for (const [id, x] of b) if (a.get(id)?.key !== x.key) ops.add(x.op);
  return [...ops].sort();
}

export interface ShiftSettings {
  /** After the last trip (or the planned end) plus this, the shift ends (s). */
  endMarginS: number;
  /** Without positions for this long, the shift ends (s). */
  idleEndS: number;
}

/** Longest a shift stays open while no trip runs (s). */
export const MAX_SHIFT_S = 16 * 3600;

/**
 * How soon a trip of a later service day must start to count as the shift's
 * next one (s): the pause of a night shift, not the night before the
 * morning's first trip.
 */
export const NEXT_DAY_TRIP_WITHIN_S = 2 * 3600;

export const defaultShiftSettings: ShiftSettings = { endMarginS: 30 * 60, idleEndS: 120 * 60 };

/** How positions are routed to vehicles: rebuilt on every vehicle or shift reload. */
export interface DeviceRouting {
  /** Open shifts with a tracking phone, by device ID. */
  shiftsByDevice: ReadonlyMap<string, OpenShift>;
  /** Recently ended shifts, by their phone's device ID. */
  endedByDevice: ReadonlyMap<string, readonly EndedShift[]>;
  /** Vehicles without sign-in, by their fixed device ID. */
  fallbackByDevice: ReadonlyMap<string, Vehicle>;
  vehiclesById: ReadonlyMap<string, Vehicle>;
}

export type Resolution =
  | { kind: 'shift'; vehicle: Vehicle; shift: OpenShift }
  | { kind: 'ended_shift'; vehicle: Vehicle; shift: EndedShift }
  | { kind: 'fixed'; vehicle: Vehicle }
  | { kind: 'none' };

/**
 * The vehicle a device's position belongs to. An open shift wins over a
 * vehicle's own device ID. With `fixTime`, a position from before the
 * shift started is not the shift's, but the position of a recently ended
 * shift of the phone whose time it lies in (a phone that had no signal,
 * server#348).
 */
export function resolveDevice(routing: DeviceRouting, deviceId: string, fixTime?: Date): Resolution {
  const shift = routing.shiftsByDevice.get(deviceId);
  if (shift) {
    const vehicle = routing.vehiclesById.get(shift.vehicleId);
    if (vehicle && (fixTime === undefined || fixTime >= shift.startedAt)) return { kind: 'shift', vehicle, shift };
  }
  if (fixTime !== undefined) {
    const ended = routing.endedByDevice.get(deviceId)?.find((e) => fixTime >= e.startedAt && fixTime <= e.endedAt);
    const vehicle = ended && routing.vehiclesById.get(ended.vehicleId);
    if (ended && vehicle) return { kind: 'ended_shift', vehicle, shift: ended };
  }
  if (shift) return { kind: 'none' };
  const vehicle = routing.fallbackByDevice.get(deviceId);
  return vehicle ? { kind: 'fixed', vehicle } : { kind: 'none' };
}

/**
 * Builds the routing from the active vehicles, the open shifts and the
 * recently ended shifts (those ended before `now` minus ENDED_SHIFT_LATE_S
 * are left out).
 */
export function buildRouting(vehicles: Iterable<Vehicle>, shifts: Iterable<OpenShift>, ended: Iterable<EndedShift> = [], now?: Date): DeviceRouting {
  const vehiclesById = new Map<string, Vehicle>();
  const fallbackByDevice = new Map<string, Vehicle>();
  for (const v of vehicles) {
    vehiclesById.set(v.id, v);
    if (!v.signInRequired && v.deviceId !== null) fallbackByDevice.set(v.deviceId, v);
  }
  const shiftsByDevice = new Map<string, OpenShift>();
  for (const s of shifts) {
    if (s.deviceId !== null && vehiclesById.has(s.vehicleId)) shiftsByDevice.set(s.deviceId, s);
  }
  const endedByDevice = new Map<string, EndedShift[]>();
  const since = now === undefined ? -Infinity : now.getTime() - ENDED_SHIFT_LATE_S * 1000;
  for (const e of ended) {
    if (e.endedAt.getTime() <= since || !vehiclesById.has(e.vehicleId)) continue;
    const list = endedByDevice.get(e.deviceId);
    if (list) list.push(e);
    else endedByDevice.set(e.deviceId, [e]);
  }
  return { shiftsByDevice, endedByDevice, fallbackByDevice, vehiclesById };
}

export type ShiftEndReason = 'idle' | 'after_last_trip' | 'planned_end' | 'too_long';

export interface ShiftContext {
  now: Date;
  /** The vehicle's last position (any source), if known. */
  lastSeenAt: Date | null;
  /** The vehicle runs a trip now. */
  tripRunning: boolean;
  /** When the vehicle's last trip ended, if it ended during this shift. */
  lastTripEndedAt: Date | null;
  /** A trip the vehicle may run (its own, or one any vehicle of the operator may run) is left for the shift (tripLeftForShift). */
  tripLeft: boolean;
}

/**
 * Whether a planned trip is still to come for the shift, while its window
 * (assigner.ts, tripWindow) has not closed. Midnight alone changes nothing
 * (server#373):
 * - trips of the day the shift started, whatever the pause before them,
 *   also those after midnight (25:00), and of the service day before;
 * - trips of a later service day (00:10) only if they are planned to start
 *   within NEXT_DAY_TRIP_WITHIN_S, or while the planned shift they belong to
 *   goes on. So a forgotten shift doesn't wait for the morning's first trip.
 */
export function tripLeftForShift(
  shift: OpenShift, trip: Pick<TripInstance, 'serviceDate' | 'startAt' | 'timedStart'>, window: { from: Date; to: Date }, now: Date, timezone: string,
): boolean {
  if (now > window.to) return false;
  if (trip.serviceDate <= localDate(shift.startedAt, timezone)) return true;
  if (shift.plannedEndAt !== null && now < shift.plannedEndAt && window.from < shift.plannedEndAt) return true;
  return trip.timedStart && trip.startAt.getTime() - now.getTime() <= NEXT_DAY_TRIP_WITHIN_S * 1000;
}

/** Why the shift should end now, or null to keep it open. */
export function shiftEndDue(shift: OpenShift, ctx: ShiftContext, settings: ShiftSettings): ShiftEndReason | null {
  if (ctx.tripRunning) return null;
  const now = ctx.now.getTime();
  const seen = Math.max(shift.startedAt.getTime(), ctx.lastSeenAt?.getTime() ?? 0);
  if (now - shift.startedAt.getTime() >= MAX_SHIFT_S * 1000) return 'too_long';
  // A phone may go quiet while parked between the morning and afternoon runs.
  if (ctx.tripLeft) return null;
  if (now - seen >= settings.idleEndS * 1000) return 'idle';
  const margin = settings.endMarginS * 1000;
  if (ctx.lastTripEndedAt !== null && ctx.lastTripEndedAt >= shift.startedAt && now >= ctx.lastTripEndedAt.getTime() + margin) {
    return 'after_last_trip';
  }
  if (shift.plannedEndAt !== null && now >= shift.plannedEndAt.getTime() + margin) return 'planned_end';
  return null;
}
