/**
 * Persistence boundary. `PgStore` (pg.ts) is the real one; tests use an
 * in-memory store with the same semantics.
 */
import type { I18nText, RecentPositionWrite, StartedBy, StopState, TripKind, TripStatus, VehiclePhase, Writes } from '../core/types.ts';

export interface OperatorRow {
  id: string;
  timezone: string;
  /** `operator.shift_end_margin_minutes` in seconds. */
  shiftEndMarginS: number;
  /** `operator.shift_idle_end_minutes` in seconds. */
  shiftIdleEndS: number;
}

export interface VehicleRow {
  id: string;
  operatorId: string;
  /** `vehicle.traccar_device_id`. */
  deviceId: string | null;
  /** `vehicle.sign_in_required`. */
  signInRequired: boolean;
  /** `vehicle_state.recorded_at`: the last position written, for deduplication after a restart. */
  lastFixAt: Date | null;
  /** `vehicle_state.phase`, or null without a row. */
  phase: VehiclePhase | null;
  /**
   * The newest position in `recent_position` (kept 48 hours), for restarts:
   * deduplication (vehicle_state is throttled) and the route matcher's
   * previous fix of an active trip.
   */
  lastPosition?: { at: Date; lon: number; lat: number } | null;
}

export interface ShapeRow {
  id: string;
  operatorId: string;
  /** [lon, lat] pairs. */
  coordinates: [number, number][];
  /** Geodesic length (PostGIS `ST_Length` on geography), metres. */
  lengthM: number;
}

export interface PatternRow {
  id: string;
  operatorId: string;
  routeId: string;
  shapeId: string | null;
}

export interface PatternStopRow {
  patternId: string;
  sequence: number;
  /** The stop (alerts match follows by stop); optional in test fixtures. */
  stopId?: string;
  lon: number;
  lat: number;
  distAlongShape: number | null;
  arrivalOffsetS: number;
  departureOffsetS: number;
}

/** A pattern as timetable-based alerts need it: no shape (server#167). */
export type TimetablePatternRow = Pick<PatternRow, 'id' | 'routeId'> & {
  /** The route's ref (server#174), from the timetable file. */
  routeRef?: string;
};

/** A pattern stop as timetable-based alerts need it: no coordinates or distance along a shape (server#167). */
export type TimetableStopRow = Pick<PatternStopRow, 'patternId' | 'sequence' | 'stopId' | 'arrivalOffsetS' | 'departureOffsetS'>;

export interface StopEventRow {
  sequence: number;
  state: StopState;
  arrivedAt: Date | null;
  departedAt: Date | null;
  passedAt: Date | null;
  eta: Date | null;
}

/** A planned stop of a live trip (`trip_instance_stop` with the stop's location). */
export interface PlannedStopRow {
  sequence: number;
  /** The stop (alerts match follows by stop); optional in test fixtures. */
  stopId?: string;
  lon: number;
  lat: number;
  plannedArrival: Date | null;
  plannedDeparture: Date | null;
  /** `any_order` (server#120): one of the last stops, served in any order. */
  anyOrder?: boolean;
}

export interface InstanceRow {
  id: string;
  operatorId: string;
  serviceDate: string;
  kind: TripKind;
  /** null for live trips. */
  tripId: string | null;
  /** null for a live trip without a pattern. */
  patternId: string | null;
  routeId: string | null;
  /** `trip.start_time`, seconds since the service day start; null for live trips. */
  startTimeS: number | null;
  /** Vehicle that runs (or ran) this instance: set when it starts, or by staff for one day. */
  vehicleId: string | null;
  /** The trip's default vehicle (`trip.vehicle_id`), used while the instance has none. */
  defaultVehicleId: string | null;
  status: TripStatus;
  startedBy: StartedBy;
  progressM: number;
  /** Fix time of the last accepted progress; once at the final stop, of the first position there (server#440). */
  progressAt: Date | null;
  lastConfirmedStopSequence: number | null;
  offRouteSince: Date | null;
  startedAt: Date | null;
  endedAt: Date | null;
  /** `trip_instance.run`: runs of the instance (server#9). */
  run: number;
  stopEvents: readonly StopEventRow[];
  /** Live trips: title, visible_until, created_at, not_before and planned stops (sorted by sequence; empty for scheduled trips). */
  title: I18nText | null;
  visibleUntil: Date | null;
  createdAt: Date;
  notBefore: Date | null;
  /** Live trips on a pattern: `trip_instance.planned_start` (server#355); null: none. */
  plannedStart: Date | null;
  /** A live trip that records the line of a pattern (route_recording, server#488); never changes. */
  recording?: boolean;
  plannedStops: readonly PlannedStopRow[];
}

/** An active vehicle's own device (`vehicle.traccar_device_id`, `sign_in_required`), checked on every shift reload. */
export interface VehicleDeviceRow {
  id: string;
  deviceId: string | null;
  signInRequired: boolean;
}

/** A shift with a tracking phone that ended recently (server#348): its phone's late positions are still the shift's. */
export interface EndedShiftRow {
  id: string;
  operatorId: string;
  vehicleId: string;
  /** `shift.tracking_device_id`. */
  deviceId: string;
  startedAt: Date;
  endedAt: Date;
  /** `ended_how` is `automatic`: the engine ended it. */
  automatic?: boolean;
  /** When the shift last moved to this vehicle (shift_vehicle_change); null: it started on it. */
  vehicleSince?: Date | null;
}

/** A time a shift spent on a bus before a "Change bus" (private.shift_stretches). */
export interface LeftBusRow {
  shiftId: string;
  vehicleId: string;
  from: Date;
  to: Date;
}

/** An open shift (`shift` with `ended_at` null). */
export interface ShiftRow {
  id: string;
  operatorId: string;
  vehicleId: string;
  /** `shift.tracking_device_id`. */
  deviceId: string | null;
  startedAt: Date;
  /** `planned_shift.ends_at` of the plan it follows. */
  plannedEndAt: Date | null;
  /** Started without signal (`started_offline`): when the start arrived (`created_at`). */
  receivedAt?: Date | null;
  /** As for EndedShiftRow. */
  vehicleSince?: Date | null;
  /** The vehicle is active (a shift on an inactive vehicle routes no positions, but still ends automatically). */
  vehicleActive: boolean;
  /** Who is on the shift now (user, role, tracking), as one string: compared only, to tell staff streams of crew changes (server#286). */
  crewKey?: string;
}

/** A date range (YYYY-MM-DD, both ends included). */
export interface DateRange {
  start: string;
  end: string;
}

/** A service calendar with its exceptions (`service_calendar`, `calendar_exception`). */
export interface CalendarRow {
  id: string;
  /** Bit 0 = Monday … bit 6 = Sunday. */
  weekdays: number;
  startDate: string;
  endDate: string;
  skipNationalHolidays: boolean;
  added: DateRange[];
  removed: DateRange[];
}

/** A trip of an imported timetable (`trip`). */
export interface TimetableTripRow {
  id: string;
  patternId: string;
  /** Seconds since the service day start (< 48 h). */
  startTimeS: number;
  calendarId: string;
  /** The trip's ref (server#174), from the timetable file. */
  ref?: string;
}

/**
 * An imported operator's timetable for timetable-based alerts (server#94):
 * patterns, trips and service calendars, from which the engine works out
 * when a trip is at a stop without trip instances (server#93). Read from the
 * timetable file for the followed stops, one operator at a time (server#173,
 * server#211); only pattern stops at followed stops have a `stopId` (the
 * others give their times only).
 */
export interface ImportedTimetable {
  operatorId: string;
  timezone: string;
  patterns: readonly TimetablePatternRow[];
  patternStops: readonly TimetableStopRow[];
  trips: readonly TimetableTripRow[];
  calendars: readonly CalendarRow[];
  /** National holidays (YYYY-MM-DD) in the range of the calendars that skip them (imports never do: their files list holidays). */
  holidays: readonly string[];
  /**
   * A feed without rows (server#174): its stops, routes, patterns, trips
   * and calendars are keyed by ref (stops, routes, trips) or by a file key,
   * and their names come from the file: of the followed stops, and of the
   * routes. Absent while the feed's rows are in Postgres.
   */
  stopNames?: ReadonlyMap<string, Record<string, string>>;
  routes?: readonly { id: string; name: Record<string, string>; shortName: string | null }[];
}

export interface SnapshotRows {
  operators: OperatorRow[];
  /** Active vehicles. */
  vehicles: VehicleRow[];
  /** Open shifts (also on inactive vehicles: they still end automatically). */
  shifts: ShiftRow[];
  shapes: ShapeRow[];
  patterns: PatternRow[];
  patternStops: PatternStopRow[];
  instances: InstanceRow[];
}

export interface PersistResult {
  tripApplied: boolean;
  /**
   * The release (if any) holds: the live trip is planned on this vehicle
   * (now, or already by an earlier attempt of the same position). When it
   * does not, only the vehicle state was written (no trip start, stop events
   * or ETAs in the same write) and `releasedRow` is the trip's state in the
   * database.
   */
  releaseApplied?: boolean;
  releasedRow?: { status: TripStatus; vehicleId: string | null } | null;
  /**
   * The trip start was not written because the operator's plan has no day
   * left this month (server#182): nothing of the trip (and no release) was
   * written, only the vehicle state, off duty.
   */
  planLimited?: boolean;
}

export interface Store {
  /**
   * Everything the engine caches: active vehicles, shapes, patterns and the
   * scheduled and live trip instances (any status, so cancellations and
   * completions made elsewhere are seen) on service dates around `now`.
   */
  loadSnapshot(now: Date): Promise<SnapshotRows>;
  /**
   * Writes one position's (or tick's) changes in one transaction. Idempotent.
   * `tripApplied` is false if the trip row was not updated because another
   * vehicle runs the trip, or it is cancelled (true when there was no trip write).
   */
  persist(writes: Writes): Promise<PersistResult>;
  /** Open shifts only (reloaded on every shift change, and more often than the snapshot). */
  loadShifts(): Promise<ShiftRow[]>;
  /** Shifts with a tracking phone that ended within ENDED_SHIFT_LATE_S (shifts.ts). */
  loadEndedShifts(): Promise<EndedShiftRow[]>;
  /** Buses that shifts left again with "Change bus", as far back as late positions of an ended shift may be from (server#420). */
  loadLeftBuses(): Promise<LeftBusRow[]>;
  /**
   * Every active vehicle's own device, loaded with the shifts: when one
   * changed (a bus phone connected or replaced in Office, server#50), the
   * engine reloads its snapshot at once.
   */
  loadVehicleDevices(): Promise<VehicleDeviceRow[]>;
  /**
   * Ends an open shift automatically (`ended_how = 'automatic'`) at `at`, and
   * its crew leave. Idempotent: false if it had ended already.
   */
  endShift(shiftId: string, at: Date): Promise<boolean>;
  /**
   * Moves the end of a shift the engine ended to `at` (server#374), only
   * later, never past now, the start of the phone's next shift, or the time
   * another shift had the bus, also if it has left again (server#420; not
   * one that had it only for SHORT_STAY_S); crew who left with the shift move too. Returns the new end, or
   * null if nothing changed (the driver's own end came meanwhile).
   */
  extendShift(shiftId: string, at: Date): Promise<Date | null>;
  /** Keeps a late position (recent_position) of a trip that is over, for its track (server#374). Changes nothing else. Idempotent. */
  keepLatePosition(position: RecentPositionWrite): Promise<void>;
  /** Creates trip instances and their stop events for today and tomorrow (operator-local). Returns the number created. */
  createTripInstances(now: Date): Promise<number>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** Who may ask for a vehicle's system check (server#31, src/http/staff.ts). */
export interface VehicleAccess {
  operatorId: string;
  /** The vehicle's open shift, if any; of several (one started without signal) the user's own, else the oldest. */
  openShiftId: string | null;
  /** Owners and editors of the operator, the crew of the open shift, and drivers set for the vehicle. */
  allowed: boolean;
}

export interface StaffStore {
  /** Null: no such vehicle. */
  vehicleAccess(userId: string, vehicleId: string): Promise<VehicleAccess | null>;
  /** The user is an owner or editor of the operator. */
  canEditOperator(userId: string, operatorId: string): Promise<boolean>;
}

/** One reading of a phone's health (server#35), already reduced to the known fields. */
export interface PhoneHealthEvent {
  /** Made by the phone, so a resent event is stored once. */
  id: string;
  at: Date;
  payload: {
    battery: { level?: number | undefined; charging: boolean; source: string; temperatureC?: number | undefined; health: string };
    warnings: string[];
  };
}

export interface PhoneHealthStore {
  /**
   * Stores the events (vehicle_event) under the bus the user's shift was on
   * at their time. Left out: events from outside a shift that this user drove
   * and this device tracked, from a shift that ended more than a day ago, from the future,
   * of a bus screen's shift, or of someone no longer on the staff. Idempotent. Returns how many were new.
   */
  keepPhoneHealth(userId: string, deviceId: string, events: readonly PhoneHealthEvent[]): Promise<number>;
}
