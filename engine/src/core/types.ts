import type { LocalPlane, Polyline, XY } from '../geo/plane.ts';
import type { ShiftSettings } from './shifts.ts';

export type StopState = 'upcoming' | 'approaching' | 'arrived' | 'departed' | 'passed';
export type TripStatus = 'planned' | 'active' | 'completed' | 'cancelled';
export type StartedBy = 'schedule' | 'driver';
export type TripKind = 'scheduled' | 'live';

/** Translatable text as stored in the database: language tag → string. */
export type I18nText = Record<string, string>;

/** Order of `stop_event_state` in the database enum. States only move forward. */
export const stopStateRank: Record<StopState, number> = {
  upcoming: 0,
  approaching: 1,
  arrived: 2,
  departed: 3,
  passed: 4,
};

export function isFinalStopState(s: StopState): boolean {
  return s === 'departed' || s === 'passed';
}

export interface Operator {
  id: string;
  timezone: string;
  plane: LocalPlane;
  /** When shifts end automatically (operator settings). */
  shift: ShiftSettings;
}

export interface Vehicle {
  id: string;
  operatorId: string;
  /** The vehicle's fixed device ID (`vehicle.traccar_device_id`: installed tracker, dedicated phone); null if it has none. */
  deviceId: string | null;
  /** True: positions only from the phone of an open shift; false: from `deviceId`. */
  signInRequired: boolean;
}

export interface PatternStop {
  sequence: number;
  /** The stop; alerts match follows by stop. Optional in test fixtures. */
  stopId?: string;
  /** Distance along the shape (m). */
  distM: number;
  /** Seconds from trip start. */
  arrivalOffsetS: number;
  departureOffsetS: number;
  /** Stop position in the operator's plane. */
  point: XY;
}

export interface Pattern {
  id: string;
  operatorId: string;
  routeId: string;
  shape: Polyline;
  /** The shape as [lon, lat] pairs, for the live API (server#263). */
  line?: readonly (readonly [number, number])[];
  /** Sorted by sequence, distM non-decreasing. */
  stops: readonly PatternStop[];
}

/** A planned stop of a live trip without a pattern (`trip_instance_stop`). */
export interface ItineraryStop {
  sequence: number;
  /** The stop; alerts match follows by stop. Optional in test fixtures. */
  stopId?: string;
  /** Stop position in the operator's plane. */
  point: XY;
  /** The stop's location (the plane can change between reloads). */
  lon: number;
  lat: number;
  plannedArrival: Date | null;
  plannedDeparture: Date | null;
  /** Straight-line distance from the first planned stop through all stops before (m): progress_m of a trip without a shape. */
  distM: number;
}

/** The planned stops of a live trip without a pattern, sorted by sequence (a tour itinerary). */
export interface Itinerary {
  stops: readonly ItineraryStop[];
  /** Index of the first of the last stops the bus serves in any order (server#120); undefined: all in order. */
  anyOrderFrom?: number;
}

/**
 * Where the stops in any order begin (`trip_instance_stop.any_order`): the
 * marked stops at the end of the plan, at least two, never the first stop.
 * Marks anywhere else count for nothing. Undefined: all stops in order.
 */
export function anyOrderStart(stops: readonly { anyOrder?: boolean }[]): number | undefined {
  let from = stops.length;
  while (from > 1 && stops[from - 1]?.anyOrder === true) from--;
  return stops.length - from >= 2 ? from : undefined;
}

/**
 * When the bus should have served all stops in any order: the latest of
 * their planned times. Which of them comes when is open, so none is late
 * before that.
 */
export function anyOrderPlannedEnd(stops: readonly { plannedArrival: Date | null; plannedDeparture: Date | null }[]): Date | null {
  let latest: Date | null = null;
  for (const s of stops) {
    const at = s.plannedArrival ?? s.plannedDeparture;
    if (at !== null && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

/**
 * The static part of a trip instance (from the schedule, or a live trip as
 * staff saved it). How the engine follows it:
 * - `pattern` set (scheduled trips, live trips on a pattern): the shape;
 * - else `itinerary` set (live trip with planned stops): the planned stops
 *   in order (itinerary.ts);
 * - neither (live trip without route or stops): position only.
 */
export interface TripInstance {
  id: string;
  operatorId: string;
  serviceDate: string;
  kind: TripKind;
  /** null for live trips. */
  tripId: string | null;
  routeId: string | null;
  pattern: Pattern | null;
  itinerary: Itinerary | null;
  /** Live trips: the title riders see. */
  title: I18nText | null;
  /** Live trips: riders see the trip (and get alerts) until then; the engine stops following it then. */
  visibleUntil: Date | null;
  /**
   * Scheduled trips: the scheduled start. Live trips: when the trip may
   * start: the first planned stop's time, or on a pattern the planned start
   * (server#355), if it has one (`timedStart`), else
   * when it was saved (not before its service day, nor its `notBefore`).
   */
  startAt: Date;
  /**
   * Scheduled trips: the scheduled arrival at the last stop. Live trips: the
   * last planned stop's time, or on a pattern the planned start plus its
   * running time, if it has one (`timedEnd`), else the end of the
   * service day.
   */
  endAt: Date;
  /** Live trips: startAt is the first planned stop's time, or the planned start on a pattern. */
  timedStart: boolean;
  /** Live trips: endAt is the last planned stop's time, or follows from the planned start on a pattern. */
  timedEnd: boolean;
  /**
   * Live trips: staff's earliest start (`trip_instance.not_before`, server#121).
   * The window opens no earlier; without planned times it is already in startAt.
   */
  notBefore: Date | null;
  /** A live trip that records the line of a pattern (recording.ts, server#488). */
  recording?: boolean;
}

/**
 * The trip runs to a schedule: a start time plus its pattern's offsets.
 * Every scheduled trip, and a live trip on a pattern with a planned start
 * (server#355), which the engine starts, times and announces as one.
 */
export function hasTimetable(i: Pick<TripInstance, 'pattern' | 'timedStart'>): boolean {
  return i.pattern !== null && i.timedStart;
}

/** The first stop of a trip with a pattern or planned stops; none for a position-only live trip. */
export function firstStop(i: Pick<TripInstance, 'pattern' | 'itinerary'>): PatternStop | ItineraryStop | undefined {
  return i.pattern?.stops[0] ?? i.itinerary?.stops[0];
}

export interface StopProgress {
  sequence: number;
  state: StopState;
  arrivedAt: Date | null;
  departedAt: Date | null;
  passedAt: Date | null;
  /** Last ETA written to the database. */
  eta: Date | null;
}

export interface PendingJump {
  /** Position of the first fix of the confirmation. */
  firstM: number;
  m: number;
  count: number;
  /** Fixes of the confirmation with the bus moving along the new section. */
  moving: number;
  at: Date;
  /** The held fixes, replayed into the stop state machine once confirmed (a stop dwell during the hold). */
  held: HeldFix[];
}

export interface HeldFix {
  m: number;
  speedKmh: number;
  at: Date;
}

/** A recent position of a trip, for the direction of movement (matcher.ts). */
export interface RecentFix {
  xy: XY;
  at: Date;
}

/** The changing part of a trip instance. Copied, changed and only kept once persisted. */
export interface TripProgress {
  status: TripStatus;
  vehicleId: string | null;
  startedBy: StartedBy;
  startedAt: Date | null;
  endedAt: Date | null;
  progressM: number;
  /** Fix time of the last accepted progress. */
  progressAt: Date | null;
  /** Fix time of the last position received during the trip (accepted or not). */
  lastFixAt: Date | null;
  /** Where that position was (operator plane), for the direction of movement. */
  lastFixXY: XY | null;
  /**
   * Recent positions of the trip (at most 15 s back, newest last), for the
   * direction of movement when fixes come close together. In memory only.
   */
  recentFixes: readonly RecentFix[];
  lastConfirmedStopSequence: number | null;
  /** Since when the bus has been more than offRouteM from the route (not yet off route). */
  awaySince: Date | null;
  /** Set while off route. */
  offRouteSince: Date | null;
  /**
   * A position not yet accepted: a large jump forward, or the first fixes
   * back on the route after being off route. Accepted after enough
   * consistent fixes.
   */
  pendingJump: PendingJump | null;
  /** The bus came within arrivedRadiusM of the final stop. */
  reachedFinalStop: boolean;
  /** Fix time when it first did (null: not yet, or unknown). */
  reachedFinalStopAt: Date | null;
  /**
   * The run of the trip instance (`trip_instance.run`, server#9): 0, one more
   * each time a live trip goes back to planned (released). Alerts are once
   * per run. The database keeps it; the engine only follows it.
   */
  run: number;
  /** Consecutive fixes away from the final stop after reaching it (itinerary: from the stop the bus is at). */
  finalLeaveCount: number;
  stops: readonly StopProgress[];
  /** Live trips without a pattern: matching state along the planned stops (itinerary.ts). */
  itinerary: ItineraryProgress | null;
}

/** Order-aware matching state of a trip that follows planned stops (no shape). */
export interface ItineraryProgress {
  /** The next stop (sequence) the bus has come near without stopping; null: none. */
  touchedSeq: number | null;
  /** When the bus was last near that stop (its `passed_at` if it drives on). */
  touchedAt: Date | null;
  /** The bus has been slow near this later stop since `since` (a skip being confirmed). */
  dwell: { sequence: number; since: Date } | null;
}

export interface TripRuntime {
  instance: TripInstance;
  /** Vehicle from the schedule (null = any vehicle of the operator). Live trips: the vehicle staff set. */
  scheduledVehicleId: string | null;
  progress: TripProgress;
}

/** A position, after parsing the OsmAnd request (osmand.ts). */
export interface PositionInput {
  deviceId: string;
  fixTime: Date;
  lon: number;
  lat: number;
  speedKmh: number;
  /** Degrees clockwise from north, 0 ≤ course < 360, or null. */
  course: number | null;
  accuracyM: number | null;
  valid: boolean;
}

// --- Writes --------------------------------------------------------------

/**
 * Where a vehicle is with respect to its trip windows (privacy windows,
 * engine/README.md): coordinates are stored only on_trip and after_trip.
 */
export type VehiclePhase = 'off_duty' | 'before_start' | 'at_start_stop' | 'on_trip' | 'after_trip';

/** The phases in which a vehicle's coordinates may be stored and shown. */
export function phaseHasPosition(p: VehiclePhase): boolean {
  return p === 'on_trip' || p === 'after_trip';
}

export interface VehicleStateWrite {
  vehicleId: string;
  operatorId: string;
  phase: VehiclePhase;
  /**
   * on_trip: the active trip; after_trip: the trip that ended; at_start_stop:
   * the trip waited for; before_start: the vehicle's own due trip, if any;
   * off_duty: null. Written only if the database agrees (PgStore); a phase
   * with a trip the database does not link is written as off_duty.
   */
  tripInstanceId: string | null;
  /** at_start_stop: the stop sequence of the trip's first stop (the stop identifies the place). */
  atStopSequence: number | null;
  /** Only on_trip and after_trip; null otherwise. */
  position: { lon: number; lat: number; speedKmh: number; heading: number | null; accuracyM: number | null } | null;
  /** Fix time: the last time the vehicle was seen. */
  recordedAt: Date;
  /** When the vehicle's last trip ended (as far as the engine knows); never moves backwards. */
  lastTripEndedAt: Date | null;
}

/** The same fix without anything a trip gives: off_duty, no trip, stop or coordinates. */
export function offDutyState(vs: VehicleStateWrite): VehicleStateWrite {
  return { ...vs, phase: 'off_duty', tripInstanceId: null, atStopSequence: null, position: null };
}

/** Clears the stored state of a vehicle whose windows all closed without a new position: off_duty, no coordinates. recorded_at stays. */
export interface VehicleOffDutyWrite {
  vehicleId: string;
  lastTripEndedAt: Date | null;
}

/**
 * A position whose coordinates may be kept (on_trip, after_trip), for
 * `recent_position` (48 hours: engine restarts and the trip track archive).
 */
export interface RecentPositionWrite {
  operatorId: string;
  vehicleId: string;
  fixTime: Date;
  /** The open shift whose phone sent it; null for a vehicle's fixed device. */
  shiftId: string | null;
  deviceId: string;
  phase: 'on_trip' | 'after_trip';
  tripInstanceId: string | null;
  lon: number;
  lat: number;
  speedKmh: number;
  heading: number | null;
  accuracyM: number | null;
}

export interface TripWrite {
  id: string;
  status: TripStatus;
  vehicleId: string | null;
  startedBy: StartedBy;
  progressM: number;
  progressAt: Date | null;
  lastConfirmedStopSequence: number | null;
  offRouteSince: Date | null;
  startedAt: Date | null;
  endedAt: Date | null;
}

export interface StopEventWrite {
  tripInstanceId: string;
  sequence: number;
  state: StopState;
  arrivedAt: Date | null;
  departedAt: Date | null;
  passedAt: Date | null;
}

export interface EtaWrite {
  tripInstanceId: string;
  sequence: number;
  /** null: no longer known (a stop in any order the bus turned away from). */
  eta: Date | null;
}

/** Everything one position (or one tick) changes; written in one transaction. */
export interface Writes {
  /**
   * The vehicle these changes come from. Trip, stop event and ETA writes only
   * apply to a trip instance this vehicle runs (or that no vehicle runs yet).
   */
  vehicleId: string;
  /**
   * A running live trip of this vehicle to put back to `planned` (a due
   * scheduled trip takes over, assigner.ts rule 5): no progress, no ETAs.
   * Applied first, only while it has reached no stop.
   */
  release: string | null;
  vehicleState: VehicleStateWrite | null;
  /** Ticks only: the vehicle's windows closed; clear its coordinates (off_duty). */
  vehicleOffDuty?: VehicleOffDutyWrite | null;
  /** Positions only, in the phases with coordinates; written before the trip row (the archive trigger reads it). */
  recentPosition?: RecentPositionWrite | null;
  trip: TripWrite | null;
  /** The trip write starts the trip (it was planned in memory): checked against the plan's days (server#182). */
  tripStarting?: boolean;
  stopEvents: StopEventWrite[];
  etas: EtaWrite[];
}

export function isEmpty(w: Writes): boolean {
  return w.release === null && w.vehicleState === null && (w.vehicleOffDuty ?? null) === null && (w.recentPosition ?? null) === null && w.trip === null && w.stopEvents.length === 0 && w.etas.length === 0;
}
