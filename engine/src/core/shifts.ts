/**
 * Shifts (server#27, internal concept drivers-vehicles-shifts.md): which
 * vehicle a device's position belongs to, and when a shift ends by
 * itself.
 *
 * - A phone tracks only during an open shift: device → open shift → vehicle.
 *   Positions with a fix time before the shift started are not the shift's
 *   (a phone sending buffered positions from before check-in).
 * - After "Change bus", a position fixed before the change belongs to the bus
 *   the shift was on then, for the trip history only (server#423).
 * - A shift's phone that had no signal sends its buffered positions after
 *   the shift ended (the driver ended it offline, server#348): a position
 *   fixed during a shift that ended within ENDED_SHIFT_LATE_S is still that
 *   shift's. If the engine had ended the shift by itself, positions after
 *   that end count too while they show the bus still on its trip, and the
 *   end moves with them (server#374, late.ts).
 * - A shift started without signal reaches the server later and may share its
 *   bus with another open shift. While two phones track for one bus, nobody
 *   knows which is on it: riders get no live data of it (sharedVehicles).
 * - Installed trackers and dedicated phones send with the vehicle's fixed
 *   device ID (`traccar_device_id`) on a vehicle with `sign_in_required = false`.
 * - Anything else is ignored: nothing about the device is kept.
 *
 * A shift ends automatically (`ended_how = 'automatic'`) when its vehicle
 * runs no trip and
 * - no trip of the vehicle is left for the shift (tripLeftForShift), and it
 *   sent no position for `idleEndS` (since the shift came to it), or
 * - its last trip since the shift came to it ended more than `endMarginS`
 *   ago and no other trip is left for the shift, or
 * - its planned end passed more than `endMarginS` ago and no other trip is
 *   left for the shift, or
 * - it has been open for MAX_SHIFT_S (a forgotten shift on a phone that
 *   keeps sending).
 */
import { localDate } from './time.ts';
import type { TripInstance, TripStatus, Vehicle } from './types.ts';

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
  /** When the shift moved to this vehicle ("Change bus"); absent: it started on it. */
  vehicleSince?: Date | null;
  /** Started without signal: when the start reached the server (later than startedAt). Absent: started online. */
  receivedAt?: Date | null;
}

/** A shift that ended recently, for its phone's late positions (server#348). */
export interface EndedShift {
  id: string;
  operatorId: string;
  vehicleId: string;
  deviceId: string;
  startedAt: Date;
  endedAt: Date;
  /** As for OpenShift. */
  vehicleSince?: Date | null;
  /** The engine ended it by itself: the bus may have driven on without signal (server#374). */
  automatic?: boolean;
}

/** A time a shift spent on a bus and left it again ("Change bus"). */
export interface LeftBus {
  shiftId: string;
  vehicleId: string;
  from: Date;
  to: Date;
}

/** A shift that had a bus this long (s) or less picked the wrong one: it does not count as having had it (as for the overlap note, server#416). */
export const SHORT_STAY_S = 5 * 60;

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
 * The longest pause of a night shift between two service days (s): from its
 * last trip's end (or its start) to its next trip. The night before the
 * morning's first trip is longer.
 */
export const NIGHT_PAUSE_S = 3 * 3600;

export const defaultShiftSettings: ShiftSettings = { endMarginS: 30 * 60, idleEndS: 120 * 60 };

/** How positions are routed to vehicles: rebuilt on every vehicle or shift reload. */
export interface DeviceRouting {
  /** Open shifts with a tracking phone, by device ID. */
  shiftsByDevice: ReadonlyMap<string, OpenShift>;
  /** Recently ended shifts, by their phone's device ID. */
  endedByDevice: ReadonlyMap<string, readonly EndedShift[]>;
  /** Vehicles without sign-in, by their fixed device ID. */
  fallbackByDevice: ReadonlyMap<string, Vehicle>;
  /** Buses the shifts have left since, by shift, in order. */
  leftByShift: ReadonlyMap<string, readonly LeftBus[]>;
  vehiclesById: ReadonlyMap<string, Vehicle>;
}

export type Resolution =
  | { kind: 'shift'; vehicle: Vehicle; shift: OpenShift }
  | { kind: 'ended_shift'; vehicle: Vehicle; shift: EndedShift }
  /** Fixed while the shift, open or ended, was on a bus it has left since (server#423). `shift`: its stay on that bus. */
  | { kind: 'left_bus'; vehicle: Vehicle; shift: EndedShift }
  /** Fixed after the engine ended the shift by itself: the shift's only if the bus was still on its trip (server#374). */
  | { kind: 'after_automatic_end'; vehicle: Vehicle; shift: EndedShift }
  | { kind: 'fixed'; vehicle: Vehicle }
  | { kind: 'none' };

/**
 * The stay on a bus the shift has left since that a position fixed at `at`
 * belongs to; null: it belongs to the bus the shift is on (or ended on). A
 * stay of SHORT_STAY_S or less was the wrong bus: its positions go to the bus
 * after it, and a shift that came back to its bus after such a stay never
 * left it. Undefined: which bus it was is not known (deleted since).
 */
function leftBusAt(left: readonly LeftBus[], shift: Pick<OpenShift, 'vehicleId' | 'startedAt' | 'vehicleSince'>, at: Date): LeftBus | null | undefined {
  if (at >= onVehicleSince(shift)) return null;
  const i = left.findIndex((l) => l.from <= at && at <= l.to);
  if (i < 0) return undefined;
  const stays = left.slice(i).filter((l) => l.to.getTime() - l.from.getTime() > SHORT_STAY_S * 1000);
  return stays.every((l) => l.vehicleId === shift.vehicleId) ? null : stays[0];
}

/** A position of the shift from a bus it has left since; null: of the bus it is on (or ended on). */
function resolveLeftBus(routing: DeviceRouting, shift: OpenShift | EndedShift, deviceId: string, at: Date): Resolution | null {
  const left = leftBusAt(routing.leftByShift.get(shift.id) ?? [], shift, at);
  if (left === null) return null;
  const vehicle = left && routing.vehiclesById.get(left.vehicleId);
  if (!left || !vehicle) return { kind: 'none' };
  return { kind: 'left_bus', vehicle, shift: { id: shift.id, operatorId: shift.operatorId, vehicleId: vehicle.id, deviceId, startedAt: left.from, endedAt: left.to } };
}

/**
 * The vehicle a device's position belongs to. An open shift wins over a
 * vehicle's own device ID. With `fixTime`, a position from before the
 * shift started is not the shift's, but the position of a recently ended
 * shift of the phone whose time it lies in (a phone that had no signal,
 * server#348). It belongs to the bus the shift was on at that time (server#423).
 */
export function resolveDevice(routing: DeviceRouting, deviceId: string, fixTime?: Date): Resolution {
  const shift = routing.shiftsByDevice.get(deviceId);
  const list = routing.endedByDevice.get(deviceId) ?? [];
  const covering = fixTime ? list.filter((e) => fixTime >= e.startedAt && fixTime <= e.endedAt) : [];
  // Two only if the phone came to one of them with a change of bus: before that it was on the other.
  const ended = covering.find((e) => fixTime && fixTime >= onVehicleSince(e)) ?? covering[0];
  if (shift) {
    const vehicle = routing.vehiclesById.get(shift.vehicleId);
    if (vehicle && (fixTime === undefined || fixTime >= shift.startedAt)) {
      const left = fixTime && resolveLeftBus(routing, shift, deviceId, fixTime);
      if (!left) return { kind: 'shift', vehicle, shift };
      // Unless the phone was on another shift then, and came to this one with the change of bus.
      if (!ended) return left;
    }
  }
  if (fixTime !== undefined) {
    const vehicle = ended && routing.vehiclesById.get(ended.vehicleId);
    if (ended && vehicle) return resolveLeftBus(routing, ended, deviceId, fixTime) ?? { kind: 'ended_shift', vehicle, shift: ended };
    // After the phone's last shift before the fix, if the engine ended that one.
    let last: EndedShift | undefined;
    for (const e of list) if (e.endedAt < fixTime && (!last || e.endedAt > last.endedAt)) last = e;
    const lastVehicle = last && routing.vehiclesById.get(last.vehicleId);
    if (last?.automatic === true && lastVehicle) return { kind: 'after_automatic_end', vehicle: lastVehicle, shift: last };
  }
  if (shift) return { kind: 'none' };
  const vehicle = routing.fallbackByDevice.get(deviceId);
  return vehicle ? { kind: 'fixed', vehicle } : { kind: 'none' };
}

/**
 * Builds the routing from the active vehicles, the open shifts, the
 * recently ended shifts (those ended before `now` minus ENDED_SHIFT_LATE_S
 * are left out) and the buses shifts have left.
 */
export function buildRouting(
  vehicles: Iterable<Vehicle>, shifts: Iterable<OpenShift>, ended: Iterable<EndedShift> = [], now?: Date, left: readonly LeftBus[] = [],
): DeviceRouting {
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
  const leftByShift = Map.groupBy([...left].sort((a, b) => a.from.getTime() - b.from.getTime()), (l) => l.shiftId);
  return { shiftsByDevice, endedByDevice, fallbackByDevice, leftByShift, vehiclesById };
}

/**
 * Vehicles with more than one open shift whose phone tracks: one of the
 * shifts was started without signal and reached the server after the other
 * (vehicle-app#186). Both are kept; which phone is on the bus is not known.
 */
export function sharedVehicles(shifts: Iterable<OpenShift>): Set<string> {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const s of shifts) {
    if (s.deviceId === null) continue;
    if (seen.has(s.vehicleId)) shared.add(s.vehicleId);
    seen.add(s.vehicleId);
  }
  return shared;
}

/** Since when the shift has been on its vehicle. */
export function onVehicleSince(s: Pick<OpenShift, 'startedAt' | 'vehicleSince'>): Date {
  return s.vehicleSince ?? s.startedAt;
}

/**
 * Since when the shift has had its vehicle, for its trips there (server#428):
 * as onVehicleSince, but a shift that came back after SHORT_STAY_S or less on
 * other buses, all of them together, never left it.
 */
export function hadVehicleSince(s: Pick<OpenShift, 'id' | 'vehicleId' | 'startedAt' | 'vehicleSince'>, left: readonly LeftBus[]): Date {
  let since = onVehicleSince(s);
  let from = since;
  for (const l of left.filter((x) => x.shiftId === s.id).sort((a, b) => b.from.getTime() - a.from.getTime())) {
    if (l.to.getTime() !== from.getTime()) break; // a bus deleted since: not known where it was
    from = l.from;
    if (l.vehicleId === s.vehicleId) since = from;
    else if (since.getTime() - from.getTime() > SHORT_STAY_S * 1000) break;
  }
  return since;
}

/**
 * Another shift had the shift's bus at `at`, or, after the shift's end, at
 * any time between that end and `at`: once another shift had the bus, the
 * ended one does not get it back (as Store.extendShift).
 * Also a shift that has left the bus since (`left`), but not one that had it
 * only for a moment (SHORT_STAY_S). While a stay goes on, its length is not
 * known yet and it counts. An open or ended shift counts only with a tracking
 * phone; for a bus it has left, whether its phone tracked there is not known,
 * and it counts. The shift's end (extendShift) is stricter: there every shift
 * counts.
 */
export function otherShiftOnBus(
  shift: Pick<EndedShift, 'id' | 'vehicleId' | 'endedAt'>, at: Date,
  others: { open: readonly OpenShift[]; ended: readonly EndedShift[]; left: readonly LeftBus[] },
): boolean {
  const since = at < shift.endedAt ? at : shift.endedAt;
  const had = (id: string, vehicleId: string, from: Date, to: Date): boolean =>
    id !== shift.id && vehicleId === shift.vehicleId && from < at && to > since && to.getTime() - from.getTime() > SHORT_STAY_S * 1000;
  return others.open.some((s) => s.id !== shift.id && s.vehicleId === shift.vehicleId && s.deviceId !== null && onVehicleSince(s) < at)
    || others.ended.some((s) => had(s.id, s.vehicleId, onVehicleSince(s), s.endedAt))
    || others.left.some((l) => had(l.shiftId, l.vehicleId, l.from, l.to));
}

export type ShiftEndReason = 'idle' | 'after_last_trip' | 'planned_end' | 'too_long';

export interface ShiftContext {
  now: Date;
  /** The vehicle's last position (any source), if known. */
  lastSeenAt: Date | null;
  /** The vehicle runs a trip now. */
  tripRunning: boolean;
  /** Two shifts share the vehicle, and the other one's phone was heard after this one's. */
  otherPhoneSends?: boolean;
  /** Two shifts share the vehicle, and this one's phone is sending positions it kept without signal: once it ended, they would be lost. */
  uploading?: boolean;
  /** Since when the shift has had the vehicle (hadVehicleSince). */
  vehicleSince: Date;
  /** When the last trip on the vehicle ended, without trips over before the shift had it (tripOverBefore). */
  lastTripEndedAt: Date | null;
  /** A trip the vehicle may run (its own, or one any vehicle of the operator may run) is left for the shift (tripLeftForShift). */
  tripLeft: boolean;
}

/** A trip the shift's vehicle ran or may run, for the rules below. */
export interface ShiftTrip {
  instance: Pick<TripInstance, 'serviceDate' | 'startAt' | 'timedStart' | 'timedEnd' | 'notBefore'>;
  /** When it may run (assigner.ts, tripWindow). */
  window: { from: Date; to: Date };
  status: TripStatus;
  endedAt: Date | null;
  /** When it had reached its final stop (reachedEndAt); it may complete much later. */
  reachedEndAt: Date | null;
  /** Set for the shift's vehicle or run by it; false: any vehicle may run it. */
  own: boolean;
}

/**
 * The trip was over before `since`, when the shift came to the vehicle, so
 * it does not count for the shift: it had ended, or had reached its final
 * stop. Another shift ran it, or this one before it was on other vehicles. A bus
 * parked there completes its trip only later, maybe in the next driver's
 * shift (server#436). A trip taken over on the way is the new shift's.
 */
export function tripOverBefore(trip: Pick<ShiftTrip, 'endedAt' | 'reachedEndAt'>, since: Date): boolean {
  const over = trip.reachedEndAt ?? trip.endedAt;
  return over !== null && over < since;
}

/** When the trip should start, if staff planned it: its first time, or a live trip's earliest start. */
function plannedStart(i: ShiftTrip['instance']): Date | null {
  return i.timedStart || i.notBefore !== null ? i.startAt : null;
}

/**
 * The service day a shift belongs to (server#373): that of its vehicle's
 * first own trip (not one any vehicle may run: another bus may), if one is
 * planned within NIGHT_PAUSE_S of the shift's start, else the date it started
 * on. So a shift started at 00:40 for a trip at 25:00 belongs to the day
 * before, one started at 23:50 for a trip at 00:10 to the next day. Trips over
 * before the shift had the vehicle (`since`, hadVehicleSince) were another
 * shift's (server#428, tripOverBefore).
 */
export function shiftServiceDay(shift: OpenShift, trips: Iterable<ShiftTrip>, timezone: string, since: Date): string {
  const latest = shift.startedAt.getTime() + NIGHT_PAUSE_S * 1000;
  let first: { at: number; day: string } | undefined;
  for (const t of trips) {
    if (!t.own) continue;
    const at = plannedStart(t.instance)?.getTime();
    if (at === undefined || at > latest) continue;
    // Over (or cancelled) before this shift had the vehicle.
    if (t.window.to < since || tripOverBefore(t, since)) continue;
    if (!first || at < first.at) first = { at, day: t.instance.serviceDate };
  }
  return first?.day ?? localDate(shift.startedAt, timezone);
}

/**
 * Whether a planned trip is still to come for the shift, while its window
 * has not closed. Midnight alone changes nothing (server#373):
 * - trips of the shift's service day (`day`, shiftServiceDay) or before,
 *   whatever the pause before them, also those after midnight (25:00);
 * - trips of a later service day (00:10) planned to start within
 *   NIGHT_PAUSE_S of the vehicle's last trip (or the shift's start, or `since`, when
 *   it came to the vehicle), or that may start before the planned shift's end, until
 *   that end. So a forgotten shift doesn't wait for the morning's first trip.
 */
export function tripLeftForShift(shift: OpenShift, trip: ShiftTrip, day: string, lastTripEndedAt: Date | null, now: Date, since: Date): boolean {
  if (trip.status !== 'planned' || now > trip.window.to) return false;
  if (trip.instance.serviceDate <= day) return true;
  if (shift.plannedEndAt !== null && now < shift.plannedEndAt && trip.window.from < shift.plannedEndAt) return true;
  const start = plannedStart(trip.instance);
  if (start === null) return false;
  const pauseMs = NIGHT_PAUSE_S * 1000;
  // Without a planned end its window lasts the whole day: it is not waited for that long.
  if (!trip.instance.timedEnd && now.getTime() > start.getTime() + pauseMs) return false;
  return start.getTime() - Math.max(since.getTime(), lastTripEndedAt?.getTime() ?? 0) <= pauseMs;
}

/** Why the shift should end now, or null to keep it open. */
export function shiftEndDue(shift: OpenShift, ctx: ShiftContext, settings: ShiftSettings): ShiftEndReason | null {
  const received = shift.receivedAt?.getTime() ?? 0;
  const now = ctx.now.getTime();
  // Started without signal: its phone gets time to send what it kept.
  if (now < received + settings.endMarginS * 1000) return null;
  // On a new bus since "Change bus": what its phone sends from before goes to the old one.
  const seen = Math.max(onVehicleSince(shift).getTime(), received, ctx.lastSeenAt?.getTime() ?? 0);
  if (ctx.uploading === true) return null;
  // Two shifts share the bus and only the other's phone sends: riders see
  // nothing of the bus until one is left, so the trips do not keep this one.
  if (ctx.otherPhoneSends === true && now - seen >= settings.idleEndS * 1000) return 'idle';
  if (ctx.tripRunning) return null;
  if (now - shift.startedAt.getTime() >= MAX_SHIFT_S * 1000) return 'too_long';
  // A phone may go quiet while parked between the morning and afternoon runs.
  if (ctx.tripLeft) return null;
  if (now - seen >= settings.idleEndS * 1000) return 'idle';
  const margin = settings.endMarginS * 1000;
  // Before the shift came to the bus, it was another shift's trip (server#428).
  if (ctx.lastTripEndedAt !== null && ctx.lastTripEndedAt >= ctx.vehicleSince && now >= ctx.lastTripEndedAt.getTime() + margin) {
    return 'after_last_trip';
  }
  if (shift.plannedEndAt !== null && now >= shift.plannedEndAt.getTime() + margin) return 'planned_end';
  return null;
}
