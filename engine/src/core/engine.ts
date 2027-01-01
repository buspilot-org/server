/**
 * The engine: processes positions (engine.md, "Processing a position") and
 * periodic ticks, keeps the per-trip runtime state in memory and writes the
 * results through the store.
 *
 * Every change is computed on a copy of the runtime state, written in one
 * transaction, and only kept in memory once the write succeeded. If the write
 * fails, the phone resends the position and it is processed again from the
 * same state. Positions of one vehicle are processed one at a time, in order. A
 * trip that any vehicle of the operator may run can be touched from two
 * vehicles' queues; a change is only kept if the trip's state is still the
 * one it was computed from.
 */
import type { TripObserver } from '../alerts/types.ts';
import { NO_GATE, type LoadGate } from './load-gate.ts';
import type { Thresholds } from '../config.ts';
import type { LocalPlane, XY } from '../geo/plane.ts';
import { distance } from '../geo/plane.ts';
import type { RoadTimes } from '../routing/road-times.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { InstanceRow, PersistResult, Store, VehicleDeviceRow } from '../store/store.ts';
import type { DueTrip, StartStreak } from './assigner.ts';
import {
  activeTrip, atFinalStop, chooseStart, compareDue, evaluateStart, liveStartCandidates, nextTripFromFinalStop, ownScheduledDue, ownTimedLiveDue, plannedAfter, releasedProgress, scheduledInstance,
  startCandidates, startsTooEarly, takeoverEligible, tripWindow, windowOpen,
} from './assigner.ts';
import type { Cache } from './cache.ts';
import type { PositionCheck, Received, TripCheck } from './check.ts';
import { positionCheck, tripCheck } from './check.ts';
import { alignStops, buildCache, instanceFromRow, openShift, progressFromRow } from './cache.ts';
import { computeEtas, expectedProgressAt } from './eta.ts';
import { itineraryEtas, latestArrivals, undecidedStops, updateItinerary } from './itinerary.ts';
import { matchPosition } from './matcher.ts';
import { keepForLine } from './recording.ts';
import type { StopChange } from './stops.ts';
import { allStopsFinal, lastConfirmedStop, reachedEndAt, updateStops } from './stops.ts';
import type { LateTrip } from './late.ts';
import { advanceLateTrip, lateTripOf, SHIFT_END_WRITE_S, startLateTrip } from './late.ts';
import type { DeviceRouting, EndedShift, LeftBus, OpenShift, ShiftTrip } from './shifts.ts';
import { buildRouting, changedShiftOperators, defaultShiftSettings, hadVehicleSince, otherShiftOnBus, resolveDevice, sharedVehicles, shiftEndDue, shiftServiceDay, tripLeftForShift, tripOverBefore } from './shifts.ts';
import { secondsBetween } from './time.ts';
import type {
  TripInstance,
  TripStatus,
  PositionInput,
  StopEventWrite,
  TripProgress,
  TripRuntime,
  TripWrite,
  Vehicle,
  VehiclePhase,
  VehicleStateWrite,
  Writes,
} from './types.ts';
import { firstStop, hasTimetable, isEmpty, phaseHasPosition } from './types.ts';
import { MIN_DEVICE_ID_LENGTH } from '../osmand.ts';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/**
 * unknown_device: neither the phone of an open shift nor a vehicle's own
 * tracker; outside_shift: the phone of an open shift, but fixed before the
 * shift started; held: kept in memory while two shifts share the bus
 * (Engine.withheld).
 */
export type PositionOutcome = 'held' | 'unknown_device' | 'outside_shift' | 'duplicate' | 'invalid' | 'processed';

export interface EngineMetrics {
  positionsProcessed: number;
  /** Positions of a device that is neither in an open shift nor a vehicle without sign-in (shifts.ts). */
  positionsUnknownDevice: number;
  /** Positions of a shift's phone fixed before the shift started. */
  positionsOutsideShift: number;
  /** Positions of a shift's phone that arrived after the shift ended, fixed during it (server#348). */
  positionsLateShift: number;
  /** Positions kept back because two shifts shared the bus. */
  positionsHeld: number;
  /** Shifts the engine ended (after the last trip, the planned end, or without positions). */
  shiftsEndedAutomatically: number;
  /** Open shifts with a tracking phone. */
  trackingShifts: number;
  positionsDuplicate: number;
  positionsInvalid: number;
  positionsFailed: number;
  /** Changes not kept because another vehicle changed the same trip meanwhile. */
  concurrentTripUpdates: number;
  /** Trip starts not written because the operator's plan had no day left this month (server#182). */
  planRefusedStarts: number;
  lastPositionAt: string | null;
  lastReloadAt: string | null;
  lastShiftReloadAt: string | null;
}

/**
 * A vehicle waiting at the first stop of a trip before departure, inside the
 * trip's window (privacy windows, engine/README.md): the live API says "the
 * bus is at <first stop>", without coordinates.
 */
export interface AtStartStop {
  tripInstanceId: string;
  vehicleId: string;
  /** The trip's first stop (pattern stop or planned stop sequence). */
  sequence: number;
  /** First fix at the stop. */
  since: Date;
  /** Latest fix at the stop. */
  at: Date;
}

/** A vehicle at a first stop, with what decides how long its silence may count as a paused phone (#stillAtStart). */
interface WaitingVehicle extends AtStartStop {
  /** That first stop: a loop's next trip starts at the same one. */
  stopId: string | undefined;
  /** The device that sent the latest fix. */
  deviceId: string;
  /** At the latest fix it had stood long enough for the phone to pause (atStartStopStayS). */
  mayPause: boolean;
}

/** Where a vehicle has stayed (within STAY_RADIUS_M) since when, by the fixes of one device. In memory only; tick() drops it (STAY_KEPT_S). */
interface Stay {
  since: Date;
  /** Its latest fix. */
  at: Date;
  xy: XY;
  deviceId: string;
  /** At that fix it stood, and had been there long enough for the phone to pause (atStartStopStayS). */
  mayPause: boolean;
}

/** The vehicle's phase for one position (privacy windows). */
interface PhaseOf {
  phase: VehiclePhase;
  tripInstanceId: string | null;
  atStopSequence: number | null;
  /** at_start_stop: that stop. */
  stopId?: string;
}

/** A position kept back while two shifts share the bus. */
interface HeldPosition {
  p: PositionInput;
  /** null: the vehicle's own tracker. */
  shiftId: string | null;
}

interface StateWritten {
  vehicleId: string;
  at: Date;
  phase: VehiclePhase;
  tripInstanceId: string | null;
  atStopSequence: number | null;
  offRoute: boolean;
}

/** A trip state change waiting for the write: kept only if the trip still has `base`. */
interface PendingUpdate {
  base: TripProgress;
  next: TripProgress;
}

export class Engine {
  readonly #gate: Pick<LoadGate, 'run'>;
  readonly #store: Store;
  readonly #t: Thresholds;
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #observers: TripObserver[];
  /** Drive times by road for live trips without planned times (server#124); null: the straight line. */
  readonly #roads: RoadTimes | null;
  #cache: Cache | null = null;
  /**
   * The database row of each cached trip instance, which the change log
   * patches (server#283). The trip itself is in #trips; the cache's
   * `{ instance, row }` list is dropped after a load (server#323).
   */
  #rows = new Map<string, InstanceRow>();
  readonly #trips = new Map<string, TripRuntime>();
  readonly #lastFix = new Map<string, Date>();
  /** The last position received per vehicle, for the system check (check.ts); memory only. */
  readonly #received = new Map<string, Received>();
  /** The same per open shift. */
  readonly #receivedByShift = new Map<string, Received>();
  /** Vehicles two shifts share (sharedVehicles), and their positions until one shift is left. Memory only. */
  #shared: ReadonlySet<string> = new Set();
  readonly #held = new Map<string, HeldPosition[]>();
  /** Vehicles whose held positions are being processed. */
  readonly #draining = new Map<string, Promise<void>>();
  readonly #startedAt: Date;
  /** When the first load was through (it can take a while): positions are taken from then on. */
  #loadedAt: Date | null = null;
  /** Vehicles whose newest position arrived after its shift had ended, or was overtaken: known for the history, not live. */
  readonly #notLive = new Set<string>();
  /** The shift that sent the vehicle's last processed position. */
  readonly #lastFixShift = new Map<string, string | null>();
  /** The only open shift with a tracking phone, per vehicle. */
  #sole: ReadonlyMap<string, string> = new Map();
  /** Positions up to then are history: another phone's newer ones were processed before (#adopt). */
  readonly #historyUntil = new Map<string, Date>();
  /** Start streaks per vehicle, by trip instance. */
  readonly #streaks = new Map<string, Map<string, StartStreak>>();
  readonly #queues = new Map<string, Promise<unknown>>();
  /** Trip starts the database refused (another vehicle runs the trip), per vehicle and trip, until the next reload. */
  readonly #refused = new Set<string>();
  /**
   * Live trips the engine released (assigner.ts rule 5), with the start the
   * database row had: a reload whose snapshot still shows that start (read
   * before the release committed) is stale and ignored.
   */
  readonly #released = new Map<string, Date | null>();
  /** Releases the database refused while the trip still runs on the vehicle: not tried again until the next reload. */
  readonly #releaseRefused = new Set<string>();
  /**
   * Trips whose database row is truer than memory: a release whose write
   * failed (it may have committed), or a release refused because staff moved
   * the trip. The next reload takes their row as it is.
   */
  readonly #trustRow = new Set<string>();
  /**
   * A takeover whose write failed (it may have committed), by live trip: the
   * following positions send the same release and start again at once
   * (idempotent) instead of waiting for the start to be detected again, so
   * the released trip is never followed meanwhile. Until a write succeeds or
   * the next reload.
   */
  readonly #pendingTakeover = new Map<string, StartOption>();
  /** Terminal states taken from a refused release before any reload saw them: an older snapshot does not revive the trip. */
  readonly #endedSeen = new Map<string, TripStatus>();
  /** The last vehicle_state written per vehicle (throttling, and clearing it once its windows close). */
  readonly #stateWritten = new Map<string, StateWritten>();
  /** The last fix kept in recent_position per vehicle (server#246). */
  readonly #positionKept = new Map<string, { at: Date; xy: XY; phase: string; tripInstanceId: string | null }>();
  /** Vehicles at the first stop of a trip before departure, by vehicle. */
  readonly #atStart = new Map<string, WaitingVehicle>();
  /** How long each vehicle has stayed where it is, by vehicle (also before a trip's window opens). */
  readonly #stays = new Map<string, Stay>();
  /** Open shifts (shifts.ts), from the snapshot or the more frequent shift reload. */
  #shifts: OpenShift[] = [];
  /** Shifts with a phone that ended recently (shift reload, automatic ends): their late positions (server#348). */
  #endedShifts: EndedShift[] = [];
  /** Buses that shifts have left since (every reload): whose late positions count (server#420), and for which bus (server#423). */
  #leftBuses: LeftBus[] = [];
  /** Shifts this engine ended, by the shift load counter when it ended them: a load started before keeps them. */
  readonly #endedHere = new Map<string, number>();
  /** Trips followed with the late positions of ended shifts, or from buses shifts have left, by shift (server#374, server#423, late.ts). */
  readonly #lateTrips = new Map<string, LateTrip>();
  /** When a vehicle's last position was processed (not its fix time): a phone sending what it kept is not cut off (tick). */
  readonly #arrived = new Map<string, Date>();
  /** Device → vehicle routing from the cached vehicles and #shifts. */
  #routing: DeviceRouting = buildRouting([], []);
  /** Shift loads started / the newest applied: an older load never replaces a newer one. */
  #reloading: Promise<void> | null = null;
  /**
   * Told when a full reload starts and ends (core/replica.ts): rows the
   * change log applies meanwhile may be older than its snapshot's or be
   * overwritten by it, so they are read again afterwards (server#283).
   */
  reloadHooks: { started(): void; finished(ok: boolean): void } | null = null;
  #reloadRequests = 0;
  #shiftLoads = 0;
  #shiftLoadApplied = 0;
  readonly metrics: EngineMetrics = {
    positionsProcessed: 0,
    positionsUnknownDevice: 0,
    positionsOutsideShift: 0,
    positionsLateShift: 0,
    positionsHeld: 0,
    shiftsEndedAutomatically: 0,
    trackingShifts: 0,
    positionsDuplicate: 0,
    positionsInvalid: 0,
    positionsFailed: 0,
    concurrentTripUpdates: 0,
    planRefusedStarts: 0,
    lastPositionAt: null,
    lastReloadAt: null,
    lastShiftReloadAt: null,
  };

  constructor(opts: { store: Store; thresholds: Thresholds; clock?: Clock; log: Logger; observer?: TripObserver; observers?: TripObserver[]; loadGate?: Pick<LoadGate, 'run'>; roads?: RoadTimes | null }) {
    this.#store = opts.store;
    this.#gate = opts.loadGate ?? NO_GATE;
    this.#observers = [...(opts.observer ? [opts.observer] : []), ...(opts.observers ?? [])];
    this.#t = opts.thresholds;
    this.#roads = opts.roads ?? null;
    this.#clock = opts.clock ?? systemClock;
    this.#startedAt = this.#clock.now();
    this.#log = opts.log;
  }

  get loaded(): boolean {
    return this.#cache !== null;
  }

  /** Trip runtimes, for tests and health output. */
  get trips(): ReadonlyMap<string, TripRuntime> {
    return this.#trips;
  }

  /**
   * (Re)loads the cache from the database and merges it with the runtime
   * state:
   * - a trip not yet started in memory takes its database row as it is
   *   (a driver start, a vehicle assigned by staff);
   * - a trip cancelled or completed in the database is taken over;
   * - a trip running in memory keeps its memory state, which is at least as
   *   new as the database (every change is written before it is kept).
   * After a restart every trip starts from its database row.
   */
  async reload(): Promise<void> {
    // One reload at a time; a call while one runs gets one more run after it
    // (the running one may have read the database before the change that
    // asked for it, e.g. a bus phone replaced in Office), so an older
    // snapshot never overwrites a newer one.
    this.#reloadRequests++;
    if (this.#reloading) return this.#reloading;
    const hooks = this.reloadHooks;
    hooks?.started();
    this.#reloading = this.#reloadAll(hooks);
    return this.#reloading;
  }

  async #reloadAll(hooks: Engine['reloadHooks']): Promise<void> {
    let ok = false;
    try {
      for (;;) {
        const seen = this.#reloadRequests;
        await this.#gate.run(() => this.#reloadOnce());
        // A pass merged its snapshot: changes during it are read again, even if a later pass fails.
        ok = true;
        if (this.#reloadRequests === seen) break;
      }
    } finally {
      // In the same step as the last look at the requests: a call right after it must start a new reload, not join this one.
      this.#reloading = null;
      hooks?.finished(ok);
    }
  }

  async #reloadOnce(): Promise<void> {
    const load = ++this.#shiftLoads;
    const rows = await this.#store.loadSnapshot(this.#clock.now());
    // After the shifts, so no change of bus they know is missing (server#423).
    const left = await this.#store.loadLeftBuses();
    const cache = buildCache(rows);
    // The newest fix already processed per vehicle, for deduplication after a
    // restart: vehicle_state is throttled, so an active trip's progress_at
    // (also a processed fix) can be newer. Up to vehicleStateIntervalS (30 s)
    // of fixes that changed nothing written (no progress, no stop event), or
    // that came after the bus reached the final stop (server#440), can
    // still be processed again after a restart; that changes nothing either
    // (forward-only writes, exactly-once alert claims).
    const processed = new Map<string, Date>();
    const lastPositions = new Map<string, { at: Date; lon: number; lat: number }>();
    for (const v of rows.vehicles) {
      if (v.lastFixAt) processed.set(v.id, v.lastFixAt);
      // recent_position holds every kept fix (vehicle_state is throttled).
      const lp = v.lastPosition ?? null;
      if (lp) {
        lastPositions.set(v.id, lp);
        const known = processed.get(v.id);
        if (!known || known < lp.at) processed.set(v.id, lp.at);
      }
      // After a restart: what vehicle_state holds, so a vehicle whose windows
      // closed meanwhile gets its coordinates cleared by the next tick.
      if (v.lastFixAt && v.phase && !this.#stateWritten.has(v.id)) {
        this.#stateWritten.set(v.id, { vehicleId: v.id, at: v.lastFixAt, phase: v.phase, tripInstanceId: null, atStopSequence: null, offRoute: false });
        // On a trip, but its last position left no coordinates: it was a late one.
        if (v.phase === 'off_duty' && rows.instances.some((i) => i.status === 'active' && i.vehicleId === v.id)) this.#notLive.add(v.id);
      }
    }
    for (const r of rows.instances) {
      const prev = r.vehicleId === null ? undefined : processed.get(r.vehicleId);
      if (r.status === 'active' && r.vehicleId !== null && r.progressAt && (!prev || prev < r.progressAt)) processed.set(r.vehicleId, r.progressAt);
    }
    for (const [vehicleId, at] of processed) {
      const known = this.#lastFix.get(vehicleId);
      const until = this.#historyUntil.get(vehicleId);
      if (until !== undefined && at <= until) continue; // Another phone's (#adopt).
      if (!known || known < at) this.#lastFix.set(vehicleId, at);
    }
    const seen = new Set<string>();
    const loadedRows = new Map<string, InstanceRow>();
    for (const { instance, row } of cache.instances.values()) {
      seen.add(instance.id);
      loadedRows.set(instance.id, row);
      this.#mergeRow(instance, row, cache, lastPositions);
    }
    const tripInstances = cache.instances.size;
    cache.instances.clear();
    // Drop instances that left the snapshot (past service dates, inactive
    // routes), except trips still running in memory.
    for (const [id, tr] of this.#trips) {
      if (!seen.has(id) && tr.progress.status !== 'active') this.#trips.delete(id);
    }
    for (const streaks of this.#streaks.values()) {
      for (const id of streaks.keys()) if (this.#trips.get(id)?.progress.status !== 'planned') streaks.delete(id);
    }
    this.#refused.clear();
    this.#releaseRefused.clear();
    this.#pendingTakeover.clear();
    this.#cache = cache;
    this.#loadedAt ??= this.#clock.now();
    this.#rows = loadedRows;
    if (load > this.#shiftLoadApplied) this.#leftBuses = left;
    this.#applyShifts(load, cache.shifts);
    this.metrics.lastReloadAt = this.#clock.now().toISOString();
    this.#notify((o) => { o.tripsReloaded(this.#trips.values()); });
    if (cache.stopsWithoutDist > 0) {
      this.#log.warn('pattern stops without dist_along_shape are projected by the engine', { count: cache.stopsWithoutDist });
    }
    const ignored = [...cache.vehicles.values()].filter((v) => v.signInRequired && v.deviceId !== null).length;
    if (ignored > 0) {
      // Their own device is ignored outside shifts (shifts.ts): an installed
      // tracker needs sign_in_required = false.
      this.#log.warn('vehicles with a fixed device ID that require sign-in: the device is ignored outside shifts', { count: ignored });
    }
    const tooShort = [...cache.vehicles.values()].filter((v) => !v.signInRequired && v.deviceId !== null && v.deviceId.length < MIN_DEVICE_ID_LENGTH).length;
    if (tooShort > 0) {
      // Guessable: /v1/positions treats them as unknown (osmand.ts).
      this.#log.warn(`vehicles whose fixed device ID is shorter than ${MIN_DEVICE_ID_LENGTH} characters: /v1/positions ignores them`, { count: tooShort });
    }
    if (cache.skippedPatterns.length > 0) {
      this.#log.warn('patterns without shape or stops are ignored', { count: cache.skippedPatterns.length });
    }
    this.#log.info('cache loaded', {
      vehicles: cache.vehicles.size,
      openShifts: this.#shifts.length,
      patterns: cache.patterns.size,
      tripInstances,
    });
    this.#prepareRoads(this.#clock.now());
  }

  /** Asks ahead for the roads of trips that may run now (server#124), so that the first position finds them; nothing waits. */
  #prepareRoads(now: Date): void {
    if (this.#roads === null) return;
    for (const tr of this.#trips.values()) {
      const itin = tr.instance.itinerary;
      if (itin !== null && (tr.progress.status === 'planned' || tr.progress.status === 'active') && windowOpen(tr, now, this.#t)) this.#roads.prepare(itin.stops);
    }
  }

  /**
   * Trip instance rows from the change log (server#283): the same merge as a
   * reload, for these instances only, so a cancellation, a vehicle change or
   * a new trip takes effect at once. `removed`: instances deleted or out of
   * the cache's window (a trip still running in memory stays, as on a
   * reload). Observers hear of the changed trips (tripsChanged). Returns
   * false, changing nothing, when only a full reload will do: no cache yet,
   * or a live trip with planned stops of an operator without shapes (its
   * plane is placed around the planned stops as loaded).
   */
  applyInstanceRows(rows: readonly InstanceRow[], removed: readonly string[]): boolean {
    const cache = this.#cache;
    if (!cache) return false;
    for (const row of rows) {
      if (row.kind !== 'live' || row.plannedStops.length === 0 || !cache.planeFromStops.has(row.operatorId)) continue;
      const prev = this.#rows.get(row.id);
      if (!prev || !samePlannedStops(prev, row)) return false;
    }
    const changed: TripRuntime[] = [];
    const gone: string[] = [];
    const drop = (id: string): void => {
      this.#rows.delete(id);
      const tr = this.#trips.get(id);
      if (tr && tr.progress.status !== 'active') {
        this.#trips.delete(id);
        gone.push(id);
      } else if (tr) {
        changed.push(tr);
      }
    };
    for (const row of rows) {
      const instance = instanceFromRow(cache, row);
      if (!instance) { drop(row.id); continue; }
      this.#rows.set(row.id, row);
      this.#applyRow(instance, row, cache);
      const tr = this.#trips.get(row.id);
      if (tr) changed.push(tr);
    }
    for (const id of removed) drop(id);
    for (const streaks of this.#streaks.values()) {
      for (const id of streaks.keys()) if (this.#trips.get(id)?.progress.status !== 'planned') streaks.delete(id);
    }
    if (changed.length > 0 || gone.length > 0) this.#notify((o) => { o.tripsChanged?.(changed, gone); });
    return true;
  }

  /**
   * One row from the change log: merged only when it says something memory
   * does not know (a status, vehicle or run of its own, other stops, or a
   * row to trust after a failed write). Most rows are the engine's own
   * writes coming back; merging those would replace the progress object
   * under a position being processed, which then loses its update.
   */
  #applyRow(instance: TripInstance, row: InstanceRow, cache: Cache): void {
    const existing = this.#trips.get(instance.id);
    const mem = existing?.progress;
    const scheduledVehicleId = row.vehicleId ?? row.defaultVehicleId;
    if (existing && mem && !this.#trustRow.has(instance.id) && row.status === mem.status && row.vehicleId === mem.vehicleId
      && row.run === mem.run && alignStops(mem, row, instance, existing.instance) === mem) {
      existing.instance = instance;
      existing.scheduledVehicleId = scheduledVehicleId;
      // What #mergeRow would clear for this row.
      if (row.status !== 'planned' && row.status !== 'active') this.#endedSeen.delete(instance.id);
      const releasedFrom = this.#released.get(instance.id);
      if (releasedFrom !== undefined && (row.status !== 'active' || row.startedAt?.getTime() !== releasedFrom?.getTime())) this.#released.delete(instance.id);
      return;
    }
    this.#mergeRow(instance, row, cache, new Map());
  }

  /** The cached database row of a trip instance (the change log patches it, server#283). */
  instanceRow(id: string): InstanceRow | undefined {
    return this.#rows.get(id);
  }

  /**
   * Refused starts and releases are tried again, and a pending takeover is
   * dropped: what used to happen at every cache reload, which the change log
   * makes rare (server#283).
   */
  expireRefusals(): void {
    this.#refused.clear();
    this.#releaseRefused.clear();
    this.#pendingTakeover.clear();
  }

  /**
   * A trip's progress from its row (cache.ts), with when the bus reached the
   * final stop: progress_at, once its progress is there (tripWrite). The
   * stop's own times may be later, and from the next driver's phone: an
   * arrival needs a slow position (server#440).
   */
  #progressFromRow(row: InstanceRow, instance: TripInstance): TripProgress {
    const p = progressFromRow(row, instance);
    const last = instance.pattern?.stops.at(-1);
    if (last === undefined || p.startedAt === null || p.progressAt === null || p.progressM < last.distM - this.#t.arrivedRadiusM) return p;
    // The earlier of the two: before server#440 progress_at moved on with every position.
    const arrivedAt = p.stops.at(-1)?.arrivedAt ?? null;
    return { ...p, reachedFinalStop: true, reachedFinalStopAt: arrivedAt !== null && arrivedAt < p.progressAt ? arrivedAt : p.progressAt };
  }

  /**
   * Merges one instance's database row with its runtime state, for a reload
   * and for the change log (server#283):
   * - a trip not yet started in memory takes its database row as it is;
   * - a trip cancelled or completed in the database is taken over;
   * - a trip running in memory keeps its memory state, which is at least as
   *   new as the database (every change is written before it is kept).
   */
  #mergeRow(instance: TripInstance, row: InstanceRow, cache: Cache, lastPositions: ReadonlyMap<string, { at: Date; lon: number; lat: number }>): void {
    const scheduledVehicleId = row.vehicleId ?? row.defaultVehicleId;
    const existing = this.#trips.get(instance.id);
    if (!existing) {
      const progress = this.#progressFromRow(row, instance);
      // After a restart: the last fix of the vehicle, not only the last accepted one.
      const vehicleFix = progress.vehicleId === null ? undefined : this.#lastFix.get(progress.vehicleId);
      if (progress.status === 'active' && vehicleFix && (!progress.lastFixAt || vehicleFix > progress.lastFixAt)) progress.lastFixAt = vehicleFix;
      // ... and where it was (recent_position), so the course from the
      // movement since the previous fix works across the restart.
      const lp = progress.vehicleId === null ? undefined : lastPositions.get(progress.vehicleId);
      const plane = cache.operators.get(instance.operatorId)?.plane;
      if (progress.status === 'active' && progress.lastFixXY === null && lp && plane && progress.lastFixAt && lp.at >= progress.lastFixAt) {
        progress.lastFixXY = plane.toXY(lp);
      }
      this.#trips.set(instance.id, { instance, scheduledVehicleId, progress });
      return;
    }
    const before = existing.instance;
    existing.instance = instance;
    existing.scheduledVehicleId = scheduledVehicleId;
    const mem = existing.progress;
    if (this.#trustRow.delete(instance.id)) {
      existing.progress = this.#progressFromRow(row, instance);
      this.#released.delete(instance.id);
      this.#endedSeen.delete(instance.id);
      return;
    }
    const ended = this.#endedSeen.get(instance.id);
    if (ended !== undefined) {
      if (row.status === 'planned' || row.status === 'active') return; // An older snapshot: memory is newer.
      this.#endedSeen.delete(instance.id);
    }
    const releasedFrom = this.#released.get(instance.id);
    if (releasedFrom !== undefined && (row.status !== 'active' || row.startedAt?.getTime() !== releasedFrom?.getTime())) {
      this.#released.delete(instance.id);
    }
    const staleRelease = mem.status === 'planned' && releasedFrom !== undefined && row.status === 'active'
      && row.vehicleId === mem.vehicleId && row.startedAt?.getTime() === releasedFrom?.getTime();
    if (staleRelease) {
      // Read before the release committed: memory is newer.
      existing.progress = alignStops(mem, { ...row, status: 'planned', startedAt: null, progressM: 0 }, instance, before);
    } else if (mem.status === 'active' && row.run > mem.run) {
      // Released (and maybe started again) elsewhere, e.g. by another
      // engine: this run is over, the database's is the trip (server#9).
      existing.progress = this.#progressFromRow(row, instance);
      this.#log.warn('trip run taken over from the database', { tripInstanceId: instance.id, run: row.run });
    } else if (mem.status === 'planned' || mem.status === 'cancelled') {
      // Take the row only if it changed, so a trip start being written
      // right now is not discarded by a stale copy.
      if (row.status !== mem.status || row.vehicleId !== mem.vehicleId) existing.progress = this.#progressFromRow(row, instance);
      else existing.progress = alignStops(mem, row, instance, before);
    } else if (mem.status === 'active' && (row.status === 'cancelled' || row.status === 'completed')) {
      existing.progress = { ...existing.progress, status: row.status, endedAt: row.endedAt ?? existing.progress.endedAt };
      this.#log.info('trip ended in the database', { tripInstanceId: instance.id, status: row.status });
    } else if (
      mem.status === 'active' && row.vehicleId !== null && row.vehicleId !== mem.vehicleId
      && (row.status === 'active' || row.status === 'planned')
    ) {
      // (A planned row without a vehicle is only an older snapshot of a
      // start being written right now: memory is newer.)
      // The database disagrees about who runs the trip (a staff assignment
      // or driver start elsewhere, or a lost race): the database wins.
      existing.progress = this.#progressFromRow(row, instance);
      this.#log.warn('trip taken over from the database', { tripInstanceId: instance.id, status: row.status });
    } else if (mem.status === 'active' && instance.kind === 'live' && row.vehicleId === null && row.status === 'active') {
      // Staff took the vehicle off a running live trip (save_live_trip
      // with "any vehicle"): the trip is released; the vehicle is free.
      existing.progress = this.#progressFromRow(row, instance);
      this.#log.warn('live trip released by staff', { tripInstanceId: instance.id });
    } else if (mem.status === 'active') {
      // A live trip's planned stops can change while it runs.
      existing.progress = alignStops(mem, row, instance, before);
    }
    // Runs only go up here (server#9): a run the database counted is taken;
    // one counted here first (a release the snapshot predates) is kept.
    // (The #trustRow path above takes the row's run as it is: after a
    // write that failed, the row says whether the release counted.)
    if (existing.progress.run < row.run) existing.progress = { ...existing.progress, run: row.run };
  }

  /**
   * Reloads the open shifts only (on a shift change notification and
   * periodically), so a phone tracks as soon as its shift starts and stops
   * when it ends.
   */
  async reloadShifts(): Promise<void> {
    const load = ++this.#shiftLoads;
    const [rows, devices, ended] = await Promise.all([this.#store.loadShifts(), this.#store.loadVehicleDevices(), this.#store.loadEndedShifts()]);
    // After the shifts, so no change of bus they know is missing: a position from before it would be lost (server#423).
    const left = await this.#store.loadLeftBuses();
    if (load > this.#shiftLoadApplied) {
      // A shift this engine ended while the load ran is not in its rows yet.
      const loaded = new Set(ended.map((e) => e.id));
      const keep = this.#endedShifts.filter((e) => !loaded.has(e.id) && (this.#endedHere.get(e.id) ?? 0) >= load);
      for (const [id, at] of this.#endedHere) if (at < load) this.#endedHere.delete(id);
      this.#endedShifts = [...ended.map((e) => ({ ...e })), ...keep];
      this.#leftBuses = left;
    }
    // A shift on an active vehicle the snapshot does not have yet (created
    // after the last reload), or a vehicle whose own device changed (a bus
    // phone connected or replaced in Office, server#50): reload everything,
    // so the new phone tracks now and a replaced one stops.
    if (this.#cache && (rows.some((r) => r.vehicleActive && !this.#cache?.vehicles.has(r.vehicleId)) || this.#devicesChanged(devices))) {
      try {
        await this.reload();
        return;
      } catch (err) {
        // The snapshot failed (it is retried at the next shift reload): the
        // shifts loaded here still take effect.
        this.#applyShifts(load, rows.map(openShift));
        throw err;
      }
    }
    this.#applyShifts(load, rows.map(openShift));
    this.metrics.lastShiftReloadAt = this.#clock.now().toISOString();
  }

  /** True if an active vehicle's own device differs from the snapshot (or a vehicle came or went). */
  #devicesChanged(devices: readonly VehicleDeviceRow[]): boolean {
    const vehicles = this.#cache?.vehicles;
    if (!vehicles) return false;
    if (devices.length !== vehicles.size) return true;
    return devices.some((d) => {
      const v = vehicles.get(d.id);
      return !v || v.deviceId !== d.deviceId || v.signInRequired !== d.signInRequired;
    });
  }

  #applyShifts(load: number, shifts: OpenShift[]): void {
    if (load > this.#shiftLoadApplied) {
      const changed = changedShiftOperators(this.#shifts, shifts);
      this.#shiftLoadApplied = load;
      const before = this.#shifts;
      this.#shifts = shifts;
      this.#updateShared(before);
      if (changed.length > 0) {
        for (const o of this.#observers) {
          try {
            o.shiftsChanged?.(changed);
          } catch (err) {
            this.#log.error('shift observer failed', { error: errorMessage(err) });
          }
        }
      }
    }
    this.#rebuildRouting();
  }

  /**
   * Two open shifts whose phones track share the vehicle: one was started
   * without signal and reached the server after the other (vehicle-app#186).
   * Nobody knows which phone is on the bus, so riders get no live data of it
   * (no position, no arrival times; the timetable stays), rather than a
   * position that may be wrong. From the moment the second shift is known
   * until one is left.
   *
   * Also while the newest position of the vehicle is one that arrived late,
   * for the trip history: until the next live one.
   */
  withheld(vehicleId: string): boolean {
    return this.#shared.has(vehicleId) || this.#notLive.has(vehicleId);
  }

  /** After the open shifts changed (`before`: as they were). */
  #updateShared(before: readonly OpenShift[]): void {
    const prev = this.#shared;
    this.#shared = sharedVehicles(this.#shifts);
    const open = new Set(this.#shifts.map((s) => s.id));
    for (const id of this.#receivedByShift.keys()) if (!open.has(id)) this.#receivedByShift.delete(id);
    for (const vehicleId of this.#shared) if (!prev.has(vehicleId)) this.#hideVehicle(vehicleId);
    const sole = new Map<string, string>();
    for (const s of this.#shifts) {
      if (s.deviceId === null || this.#shared.has(s.vehicleId)) continue;
      sole.set(s.vehicleId, s.id);
      if (s.receivedAt && this.#sole.get(s.vehicleId) !== s.id) void this.#enqueue(s.vehicleId, () => { this.#adopt(s); return Promise.resolve(); });
    }
    this.#sole = sole;
    for (const vehicleId of prev) {
      if (this.#shared.has(vehicleId)) continue;
      this.#log.info('one shift left on the vehicle', { vehicleId });
      this.#keepHeldOf(vehicleId, before);
      void this.#drain(vehicleId).catch((err: unknown) => {
        this.#log.error('held positions not processed yet; tried again', { vehicleId, error: errorMessage(err) });
      });
      this.#liveChanged(vehicleId);
    }
  }

  /**
   * A shift started without signal is now the only one on the bus, and its
   * phone may still send positions older than the newest one of the driver
   * before (a phone left on in the depot, say). They count, as history, if
   * no trip ran on the bus since the shift started; else the other phone
   * was on the bus, and they stay duplicates.
   */
  #adopt(shift: OpenShift): void {
    const id = shift.vehicleId;
    const last = this.#lastFix.get(id);
    const by = this.#lastFixShift.get(id);
    if (last === undefined || by === undefined || by === shift.id || last <= shift.startedAt) return;
    for (const { progress: p } of this.#trips.values()) {
      if (p.vehicleId === id && p.startedAt !== null && (p.lastFixAt ?? p.endedAt ?? p.startedAt) > shift.startedAt) return;
    }
    this.#historyUntil.set(id, last);
    this.#lastFix.delete(id);
    this.#lastFixShift.delete(id);
    this.#streaks.delete(id);
  }

  /** Riders' views of the vehicle's trip are built again. */
  #liveChanged(vehicleId: string): void {
    const trip = activeTrip(this.#trips.values(), vehicleId);
    if (trip) this.#notify((o) => { o.tripUpdated({ instance: trip.instance, progress: trip.progress, etas: new Map(), fixAt: NOT_LIVE }); });
  }

  #hideVehicle(vehicleId: string): void {
    // Once one shift is left: what was known before may be the other phone's.
    this.#notLive.add(vehicleId);
    this.#log.info('two shifts share the vehicle: no live data of it', { vehicleId });
    this.#notify((o) => o.vehicleCleared?.(vehicleId));
    const waiting = this.#atStart.get(vehicleId);
    if (waiting) {
      this.#atStart.delete(vehicleId);
      this.#notifyAtStart(waiting.tripInstanceId);
    }
    // Its stored coordinates go too: riders with the map may read them.
    void this.#enqueue(vehicleId, () => this.#clearStored(vehicleId, () => this.#shared.has(vehicleId))).catch((err: unknown) => {
      this.#log.error('stored position not cleared yet; tried again', { vehicleId, error: errorMessage(err) });
    });
    this.#liveChanged(vehicleId);
  }

  /**
   * Which held positions count, now that one shift is left on the vehicle
   * (or the last of them ended): all of that shift's and of the vehicle's
   * own tracker; of the others only those from before it started.
   */
  #keepHeldOf(vehicleId: string, before: readonly OpenShift[]): void {
    const held = this.#held.get(vehicleId);
    if (!held) return;
    const endOf = (id: string): number => this.#endedShifts.find((e) => e.id === id)?.endedAt.getTime() ?? 0;
    const left = this.#shifts.find((s) => s.vehicleId === vehicleId && s.deviceId !== null)
      ?? before.filter((s) => s.vehicleId === vehicleId && s.deviceId !== null).sort((a, b) => endOf(b.id) - endOf(a.id))[0];
    this.#held.set(vehicleId, held
      .filter((h) => h.shiftId === null || h.shiftId === left?.id || (left !== undefined && h.p.fixTime < left.startedAt))
      .sort((a, b) => a.p.fixTime.getTime() - b.p.fixTime.getTime()));
  }

  /** The vehicle's stored state loses its coordinates (off duty), if `still` holds. */
  async #clearStored(vehicleId: string, still: (w: StateWritten) => boolean): Promise<void> {
    const cur = this.#stateWritten.get(vehicleId);
    if (!cur || cur.phase === 'off_duty' || !still(cur)) return;
    const lastTripEndedAt = this.#lastTripEnded(vehicleId, new Map());
    await this.#store.persist({
      vehicleId, release: null, vehicleState: null, vehicleOffDuty: { vehicleId, lastTripEndedAt }, trip: null, stopEvents: [], etas: [],
    });
    this.#stateWritten.set(vehicleId, { ...cur, phase: 'off_duty', tripInstanceId: null, atStopSequence: null, offRoute: false });
    this.#notify((o) => o.vehicleCleared?.(vehicleId));
  }

  #hold(vehicleId: string, h: HeldPosition): PositionOutcome {
    const list = this.#held.get(vehicleId) ?? [];
    list.push(h);
    // A whole day of one phone fits. Beyond that the oldest go.
    if (list.length > MAX_HELD) list.shift();
    this.#held.set(vehicleId, list);
    this.metrics.positionsHeld++;
    return 'held';
  }

  /** Processes the held positions, oldest first; those that arrive meanwhile wait their turn. After a failed write the tick tries again. */
  #drain(vehicleId: string): Promise<void> {
    const running = this.#draining.get(vehicleId);
    if (running || !this.#held.has(vehicleId)) return running ?? Promise.resolve();
    const run = this.#enqueue(vehicleId, async () => {
      try {
        for (;;) {
          const list = this.#held.get(vehicleId) ?? [];
          const next = list[0];
          const vehicle = this.#vehicleById(vehicleId);
          if (this.#shared.has(vehicleId)) return;
          if (!next || !vehicle) {
            this.#held.delete(vehicleId);
            return;
          }
          // Of a shift that has ended, or has left this bus since.
          const late = next.shiftId !== null && !this.#shifts.some((s) => s.id === next.shiftId && s.vehicleId === vehicleId);
          await this.#process(vehicle, next.p, next.shiftId, late);
          const i = list.indexOf(next); // -1: dropped meanwhile (MAX_HELD).
          if (i >= 0) list.splice(i, 1);
        }
      } finally {
        this.#draining.delete(vehicleId);
      }
    });
    this.#draining.set(vehicleId, run);
    return run;
  }

  #rebuildRouting(): void {
    this.#routing = buildRouting(this.#cache?.vehicles.values() ?? [], this.#shifts, this.#endedShifts, this.#clock.now(), this.#leftBuses);
    this.metrics.trackingShifts = this.#routing.shiftsByDevice.size;
  }

  /** Open shifts, for tests and health output. */
  get openShifts(): readonly OpenShift[] {
    return this.#shifts;
  }

  /**
   * Changes whenever open shifts are loaded (a shift reload or a snapshot):
   * answers worked out from shifts and their crews may be stale then
   * (the staff endpoints' access cache, server#249).
   */
  get shiftsVersion(): number {
    return this.#shiftLoadApplied;
  }

  /**
   * The vehicle a device sends for: the vehicle of the device's open
   * shift, else a vehicle without sign-in whose own device it is
   * (shifts.ts). Other devices are not Buspilot vehicles (now).
   */
  vehicleForDevice(deviceId: string): Vehicle | undefined {
    const r = resolveDevice(this.#routing, deviceId);
    return r.kind === 'none' ? undefined : r.vehicle;
  }

  /** The device's positions may be used: it sends for a vehicle now, or for a shift that ended recently (server#348). */
  knowsDevice(deviceId: string): boolean {
    return this.vehicleForDevice(deviceId) !== undefined || this.#routing.endedByDevice.has(deviceId);
  }

  /** The engine takes positions of this shift's phone: it is open, or ended within a day. */
  followsShift(shiftId: string, vehicleId: string): boolean {
    return [...this.#shifts, ...this.#endedShifts].some((s) => s.id === shiftId && s.vehicleId === vehicleId);
  }

  /** An active vehicle the engine follows, by ID. */
  vehicle(vehicleId: string): Vehicle | undefined {
    return this.#cache?.vehicles.get(vehicleId);
  }

  /** The operator's active vehicles the engine follows. */
  vehiclesOf(operatorId: string): Vehicle[] {
    return [...(this.#cache?.vehicles.values() ?? [])].filter((v) => v.operatorId === operatorId);
  }

  /** A pattern's shape as [lon, lat] pairs (server#263); undefined for an unknown pattern or one without a shape. */
  patternLine(patternId: string): readonly (readonly [number, number])[] | undefined {
    return this.#cache?.patterns.get(patternId)?.line;
  }

  /** True if the operator's own (Office) timetable is loaded: imported operators are not in the cache (server#173). */
  hasOperator(operatorId: string): boolean {
    return this.#cache?.operators.has(operatorId) ?? false;
  }

  /** The operator's time zone, if loaded. */
  operatorTimezone(operatorId: string): string | undefined {
    return this.#cache?.operators.get(operatorId)?.timezone;
  }

  /** System check (check.ts): the last position received for the vehicle and the trip it runs now or next. */
  vehicleCheck(vehicle: Vehicle, openShiftId: string | null): { position: PositionCheck; trip: TripCheck } | null {
    const timezone = this.operatorTimezone(vehicle.operatorId);
    if (timezone === undefined) return null;
    const now = this.#clock.now();
    const waiting = this.#atStart.get(vehicle.id);
    const waitingAt = waiting && this.#stillAtStart(waiting, now) ? waiting.stopId : undefined;
    return {
      position: positionCheck((openShiftId === null ? undefined : this.#receivedByShift.get(openShiftId)) ?? this.#received.get(vehicle.id), openShiftId, now, this.#t.staleAfterS),
      trip: tripCheck(this.#trips.values(), vehicle, now, timezone, this.#t, waitingAt),
    };
  }

  /** Counts a dropped position of a device that is not a Buspilot vehicle. Nothing else is kept. */
  noteUnknownDevice(): void {
    this.metrics.positionsUnknownDevice++;
  }

  /** Counts a position of a known device dropped before processing (no usable fix, too old). */
  noteInvalidPosition(): void {
    this.metrics.positionsInvalid++;
  }

  /**
   * Processes one position. Unknown devices are dropped at once; nothing
   * about them (not even the device ID) is logged or stored.
   * Rejects if the write fails, so the caller can answer with an error and
   * the phone resends the position.
   */
  async handlePosition(p: PositionInput): Promise<PositionOutcome> {
    const r = resolveDevice(this.#routing, p.deviceId, p.fixTime);
    if (r.kind === 'none') {
      return this.#notOfAShift(p.deviceId);
    }
    const vehicle = r.vehicle;
    const shiftId = r.kind === 'shift' ? r.shift.id : null;
    if (r.kind === 'ended_shift' || r.kind === 'after_automatic_end' || r.kind === 'left_bus') {
      const { shift } = r;
      // The phone of an open shift reached Buspilot, with a position from a bus the shift has left.
      if (this.#shifts.some((s) => s.id === shift.id)) this.#receivedByShift.set(shift.id, { receivedAt: this.#clock.now(), fixAt: p.fixTime, shiftId: shift.id });
      if (otherShiftOnBus(shift, p.fixTime, { open: this.#shifts, ended: this.#endedShifts, left: this.#leftBuses })) return this.#notOfAShift(p.deviceId);
      return this.#enqueue(vehicle.id, () => this.#processLate(vehicle, p, shift, r.kind));
    } else {
      // The phone reached Buspilot (system check), also for a duplicate (the
      // SDK's heartbeat repeats the last fix). Not for a shift that has ended.
      const received: Received = { receivedAt: this.#clock.now(), fixAt: p.fixTime, shiftId };
      this.#received.set(vehicle.id, received);
      if (shiftId !== null) this.#receivedByShift.set(shiftId, received);
      if (this.#shared.has(vehicle.id) || this.#held.has(vehicle.id)) return this.#hold(vehicle.id, { p, shiftId });
    }
    return this.#enqueue(vehicle.id, () => this.#process(vehicle, p, shiftId));
  }

  /** Counts a position that belongs to no shift: of a phone on a shift now, or of one that is not. */
  #notOfAShift(deviceId: string): PositionOutcome {
    if (this.#routing.shiftsByDevice.has(deviceId)) {
      this.metrics.positionsOutsideShift++;
      return 'outside_shift';
    }
    this.noteUnknownDevice();
    return 'unknown_device';
  }

  /**
   * One position of a shift that has ended, or from a bus the shift has left
   * (`shift` is its stay there, server#423): for the trip history only.
   * During the shift (server#348) it runs the vehicle's trips as if it had
   * arrived in time, without times for riders or alerts. If the engine ended
   * the shift, it may also belong to a trip whose window closed before the
   * position arrived (server#374, late.ts); so may one from during any ended shift.
   */
  async #processLate(vehicle: Vehicle, p: PositionInput, shift: EndedShift, kind: 'ended_shift' | 'after_automatic_end' | 'left_bus'): Promise<PositionOutcome> {
    const during = kind !== 'after_automatic_end';
    const outcome = during ? await this.#process(vehicle, p, shift.id, true) : null;
    if (outcome === 'invalid') return outcome;
    const kept = (during || shift.automatic === true) && await this.#followLateTrip(vehicle, p, shift, kind === 'left_bus', outcome === 'processed');
    if (during || kept) this.metrics.positionsLateShift++;
    if (kept) return 'processed';
    return outcome ?? this.#notOfAShift(p.deviceId);
  }

  /**
   * Follows the trip the shift's vehicle was on when its window closed, on a
   * copy, with one late position. If the bus was still on that trip, the
   * position is kept for the track and the shift's end moves. Once the
   * driver's own end has replaced the engine's, positions up to it are still
   * kept, and the end stays. False: the position does not show that.
   */
  async #followLateTrip(vehicle: Vehicle, p: PositionInput, resolved: EndedShift, leftBus: boolean, processed: boolean): Promise<boolean> {
    const t = this.#t;
    const at = p.fixTime;
    // As loaded now: its end may have moved, or the driver's own end replaced it. A stay on a bus it has left is over.
    const shift = leftBus ? resolved : this.#endedShifts.find((e) => e.id === resolved.id);
    const plane = this.#cache?.operators.get(vehicle.operatorId)?.plane;
    if (!shift || (shift.automatic !== true && at > shift.endedAt) || !plane || !p.valid || secondsBetween(this.#clock.now(), at) > t.maxFutureFixS) return false;
    const trip = lateTripOf(this.#trips.values(), vehicle.id, at, t);
    if (!trip) return false;
    const known = this.#lateTrips.get(shift.id);
    // Changed on a copy, kept once the writes succeeded (a failed one is sent again).
    if (known?.tripInstanceId === trip.instance.id && known.finished) return false;
    const l: LateTrip = known?.tripInstanceId === trip.instance.id ? { ...known } : startLateTrip(shift.id, vehicle.id, trip);
    if (l.progress.lastFixAt !== null && at <= l.progress.lastFixAt) return false;
    const xy = plane.toXY(p);
    const copy: TripRuntime = { ...trip, progress: l.progress };
    const r = trip.instance.pattern !== null
      ? this.#followShape(copy, { ...l.progress }, xy, at, p, false)
      : this.#followItinerary(copy, { ...l.progress }, xy, at, p, null);
    const onTrip = advanceLateTrip(l, r.progress, at, t.tripWindowAfterS);
    // Inside the trip's window #process has kept it already.
    const keep = onTrip && !(processed && windowOpen(trip, at, t));
    const due = trip.instance.recording === true
      ? keepForLine(p, l.keptXY === null ? null : distance(l.keptXY, xy), l.finished, t)
      : l.finished || l.keptAt === null || secondsBetween(l.keptAt, at) >= t.recentPositionIntervalS;
    if (keep && due) {
      await this.#store.keepLatePosition({
        operatorId: vehicle.operatorId, vehicleId: vehicle.id, fixTime: at, shiftId: shift.id, deviceId: p.deviceId,
        phase: 'on_trip', tripInstanceId: trip.instance.id,
        lon: p.lon, lat: p.lat, speedKmh: p.speedKmh, heading: p.course, accuracyM: p.accuracyM,
      });
      l.keptAt = at;
      l.keptXY = xy;
    }
    if (l.finished || (l.endAt !== null && secondsBetween(l.endWritten ?? shift.endedAt, l.endAt) >= SHIFT_END_WRITE_S)) await this.#moveShiftEnd(l);
    this.#lateTrips.set(shift.id, l);
    return onTrip;
  }

  /** Writes the shift's end as its late positions show it, if that is later. */
  async #moveShiftEnd(l: LateTrip): Promise<void> {
    const shift = this.#endedShifts.find((e) => e.id === l.shiftId);
    if (shift?.automatic !== true || l.endAt === null || l.endAt <= (l.endWritten ?? shift.endedAt)) return;
    const end = l.endAt;
    const endedAt = end > shift.endedAt ? await this.#store.extendShift(l.shiftId, end) : null;
    l.endWritten = end;
    if (endedAt === null) return;
    this.#endedShifts = this.#endedShifts.map((e) => (e.id === l.shiftId ? { ...e, endedAt } : e));
    this.#endedHere.set(l.shiftId, this.#shiftLoads);
    this.#rebuildRouting();
    this.#log.info('shift end moved by late positions', { shiftId: l.shiftId, vehicleId: l.vehicleId });
  }

  /**
   * Periodic job: completes active trips whose window has closed (engine.md,
   * "Close stale trip instances"), even if their vehicle stopped sending,
   * and trips at their final stop whose drive has ended (server#235) or
   * where the bus waits for its next trip (server#551).
   */
  async tick(): Promise<void> {
    const now = this.#clock.now();
    const jobs: Promise<unknown>[] = [];
    const closeReason = (tr: TripRuntime): 'window_closed' | 'drive_ended_at_final_stop' | 'next_trip_from_final_stop' | null => {
      if (tr.progress.status !== 'active' || tr.progress.vehicleId === null) return null;
      if (!windowOpen(tr, now, this.#t)) return this.#catchingUp(tr, now) ? null : 'window_closed';
      if (this.#driveEndedAtFinalStop(tr)) return 'drive_ended_at_final_stop';
      return this.#nextFromFinalStop(tr, now) ? 'next_trip_from_final_stop' : null;
    };
    for (const tr of this.#trips.values()) {
      const vehicleId = tr.progress.vehicleId;
      if (vehicleId === null || closeReason(tr) === null) continue;
      jobs.push(this.#enqueue(vehicleId, async () => {
        const base = tr.progress;
        const reason = closeReason(tr);
        if (reason === null) return;
        const following = reason === 'next_trip_from_final_stop' ? this.#nextFromFinalStop(tr, now) : undefined;
        const next = complete(base, now);
        const res = await this.#store.persist({ vehicleId, release: null, vehicleState: null, trip: tripWrite(tr, next), stopEvents: [], etas: [] });
        if (!res.tripApplied) {
          // Not this vehicle's trip any more: take the database's state.
          tr.progress = { ...base, status: 'completed', endedAt: now };
          return;
        }
        this.#commit(tr, { base, next });
        this.#log.info('trip completed', { tripInstanceId: tr.instance.id, reason });
        if (following) this.#waitFromFinalStop(vehicleId, following, base.stops.at(-1)?.arrivedAt ?? null, now);
      }));
    }
    // Privacy windows: a vehicle whose windows all closed without a new
    // position (the phone stopped sending, or the trip ended long ago) loses
    // its stored coordinates now. Queued after the completions above.
    // Stored coordinates go as soon as no trip or after-trip window holds
    // them, even while another trip of the vehicle is due (its window gives
    // no right to coordinates); other phases once no window is open at all.
    // Also what should be gone since two shifts share the vehicle, if that
    // write failed (#hideVehicle).
    const mustClear = (w: StateWritten): boolean => w.phase !== 'off_duty'
      && (this.withheld(w.vehicleId)
        || (phaseHasPosition(w.phase) ? !this.#positionWindowOpen(w.vehicleId, now) : !this.#anyWindowOpen(w.vehicleId, now)));
    for (const [vehicleId, w] of this.#stateWritten) {
      if (!mustClear(w)) continue;
      jobs.push(this.#enqueue(vehicleId, () => this.#clearStored(vehicleId, mustClear)));
    }
    this.#roads?.keepOnly((id) => this.#trips.get(id)?.progress.status === 'active');
    this.#prepareRoads(now);
    this.#endShifts(now, jobs);
    for (const vehicleId of this.#held.keys()) if (!this.#shared.has(vehicleId)) jobs.push(this.#drain(vehicleId));
    for (const [shiftId, l] of this.#lateTrips) {
      if (![...this.#endedShifts, ...this.#shifts].some((e) => e.id === shiftId)) this.#lateTrips.delete(shiftId);
      else if (l.endAt !== null) {
        jobs.push(this.#enqueue(l.vehicleId, async () => {
          const cur = this.#lateTrips.get(shiftId);
          if (cur) await this.#moveShiftEnd(cur);
        }));
      }
    }
    // "At the first stop" goes once its last fix no longer counts or the trip is no longer planned.
    for (const [vehicleId, a] of this.#atStart) {
      if (this.#stillAtStart(a, now)) continue;
      this.#atStart.delete(vehicleId);
      this.#notifyAtStart(a.tripInstanceId);
    }
    // Where a bus stood is kept only while its phone sends for it, and not long after its last fix.
    for (const [vehicleId, stay] of this.#stays) {
      if (secondsBetween(stay.at, now) > STAY_KEPT_S || this.vehicleForDevice(stay.deviceId)?.id !== vehicleId) this.#stays.delete(vehicleId);
    }
    const results = await Promise.allSettled(jobs);
    for (const r of results) {
      if (r.status === 'rejected') this.#log.error('tick failed', { error: errorMessage(r.reason) });
    }
  }

  /**
   * Ends open shifts that are due (shifts.ts, shiftEndDue): `ended_how =
   * 'automatic'`. Queued per vehicle and decided again there, so a position
   * that starts a trip meanwhile keeps the shift open.
   */
  #endShifts(now: Date, jobs: Promise<unknown>[]): void {
    const due = (shift: OpenShift): ReturnType<typeof shiftEndDue> => {
      const op = this.#cache?.operators.get(shift.operatorId);
      return shiftEndDue(shift, this.#shiftContext(shift, now, op?.timezone ?? 'Asia/Tokyo'), op?.shift ?? defaultShiftSettings);
    };
    for (const shift of this.#shifts) {
      if (due(shift) === null) continue;
      jobs.push(this.#enqueue(shift.vehicleId, async () => {
        if (!this.#shifts.some((s) => s.id === shift.id)) return;
        const reason = due(shift);
        if (reason === null) return;
        const ended = await this.#store.endShift(shift.id, now);
        const before = this.#shifts;
        this.#shifts = this.#shifts.filter((s) => s.id !== shift.id);
        // Its phone may still send positions it could not send before (no signal).
        if (ended && shift.deviceId !== null) {
          const endedAt = new Date(Math.max(now.getTime(), shift.startedAt.getTime()));
          this.#endedShifts = [...this.#endedShifts.filter((e) => e.id !== shift.id),
            { id: shift.id, operatorId: shift.operatorId, vehicleId: shift.vehicleId, deviceId: shift.deviceId, startedAt: shift.startedAt, endedAt, vehicleSince: shift.vehicleSince ?? null, automatic: true }];
          this.#endedHere.set(shift.id, this.#shiftLoads);
        }
        this.#rebuildRouting();
        this.#updateShared(before);
        if (ended) {
          this.metrics.shiftsEndedAutomatically++;
          this.#log.info('shift ended automatically', { shiftId: shift.id, vehicleId: shift.vehicleId, reason });
        }
      }));
    }
  }

  /**
   * A trip of a bus that needs a sign-in, at its final stop, whose drive has
   * ended: no shift that had the bus when it reached the final stop still
   * has it (the crew ended the drive there or changed to another bus, or the
   * engine ended the shift). The phone of that drive stopped sharing, so the bus will
   * never be seen leaving the final stop (server#235). Positions of a new
   * drive started right after, or of a shift that came with "Change bus"
   * (server#436), do not keep it open. Buses without sign-in
   * complete when they leave it, as before.
   */
  #driveEndedAtFinalStop(tr: TripRuntime): boolean {
    const p = tr.progress;
    if (!p.reachedFinalStop || p.vehicleId === null || p.reachedFinalStopAt === null) return false;
    if (this.#cache?.vehicles.get(p.vehicleId)?.signInRequired !== true) return false;
    const reachedAt = p.reachedFinalStopAt.getTime();
    return !this.#shifts.some((s) => s.vehicleId === p.vehicleId && hadVehicleSince(s, this.#leftBuses).getTime() <= reachedAt);
  }

  /** The bus's next trip, if the bus stands at this trip's final stop and that one starts there (nextTripFromFinalStop). */
  #nextFromFinalStop(tr: TripRuntime, now: Date): TripRuntime | undefined {
    if (!atFinalStop(tr.progress)) return undefined;
    const vehicle = this.#vehicleById(tr.progress.vehicleId ?? '');
    // Two shifts on the bus: nobody knows yet which phone is the bus's.
    if (!vehicle || this.withheld(vehicle.id) || this.#held.has(vehicle.id)) return undefined;
    // Positions kept without signal, or while the engine was down, still come in: the bus may have left long ago, they will tell.
    const arrived = this.#arrived.get(vehicle.id);
    const last = this.#lastFix.get(vehicle.id);
    if (arrived === undefined && secondsBetween(this.#loadedAt ?? now, now) < CATCHING_UP_S) return undefined;
    if (arrived && last && secondsBetween(arrived, now) < CATCHING_UP_S && secondsBetween(last, arrived) > this.#t.staleAfterS) return undefined;
    // A live trip with planned times goes first, and would start at once wherever the bus is.
    if (ownTimedLiveDue(this.#trips.values(), vehicle, now, this.#t, (x) => this.#refused.has(`${vehicle.id}:${x.instance.id}`)).length > 0) return undefined;
    return nextTripFromFinalStop(tr, this.#ownDue(vehicle, now), now, this.#t);
  }

  /**
   * The finished trip is over, and the bus waits where it ended: "at the
   * first stop" of its next trip from now on, not only with the next
   * position. A paused phone sends that one up to 15 minutes later.
   */
  #waitFromFinalStop(vehicleId: string, next: TripRuntime, arrivedAt: Date | null, now: Date): void {
    const stay = this.#stays.get(vehicleId);
    const first = firstStop(next.instance);
    // A second shift may have come onto the bus while this was written (#hideVehicle).
    if (!stay || !first || this.withheld(vehicleId)) return;
    const waiting: WaitingVehicle = {
      tripInstanceId: next.instance.id, vehicleId, sequence: first.sequence, stopId: first.stopId, since: arrivedAt ?? stay.since, at: stay.at,
      deviceId: stay.deviceId, mayPause: stay.mayPause,
    };
    if (!this.#stillAtStart(waiting, now)) return;
    this.#atStart.set(vehicleId, waiting);
    this.#notifyAtStart(next.instance.id);
  }

  /** The due scheduled trips of this vehicle, without those the database refused it. */
  #ownDue(vehicle: Vehicle, at: Date): TripRuntime[] {
    return ownScheduledDue(this.#trips.values(), vehicle, at, this.#t, (x) => this.#refused.has(`${vehicle.id}:${x.instance.id}`));
  }

  /** The vehicle's phone is sending what it kept without signal, and has not come to the end of the trip's window yet. */
  #catchingUp(tr: TripRuntime, now: Date): boolean {
    const vehicleId = tr.progress.vehicleId ?? '';
    const arrived = this.#arrived.get(vehicleId);
    const last = this.#lastFix.get(vehicleId);
    return arrived !== undefined && last !== undefined && secondsBetween(arrived, now) < CATCHING_UP_S && windowOpen(tr, last, this.#t);
  }

  /** The shift's phone is sending positions it kept without signal. */
  #uploading(shiftId: string, now: Date): boolean {
    const r = this.#receivedByShift.get(shiftId);
    return r !== undefined && secondsBetween(r.receivedAt, now) < CATCHING_UP_S && secondsBetween(r.fixAt, r.receivedAt) > this.#t.staleAfterS;
  }

  #shiftContext(shift: OpenShift, now: Date, timezone: string): Parameters<typeof shiftEndDue>[1] {
    const vehicleId = shift.vehicleId;
    const trips: ShiftTrip[] = [];
    for (const tr of this.#trips.values()) {
      if (tr.instance.operatorId !== shift.operatorId) continue;
      // Its own trips, and trips any vehicle of the operator may run.
      const runner = tr.progress.vehicleId ?? tr.scheduledVehicleId;
      if (runner !== null && runner !== vehicleId) continue;
      trips.push({ instance: tr.instance, window: tripWindow(tr, this.#t), status: tr.progress.status, endedAt: tr.progress.endedAt, reachedEndAt: reachedEndAt(tr.progress), own: runner !== null });
    }
    // The pause before the next trip counts from the bus's last trip, whoever ran it.
    const busTripEndedAt = this.#lastTripEnded(vehicleId, new Map());
    const vehicleSince = hadVehicleSince(shift, this.#leftBuses);
    const day = shiftServiceDay(shift, trips, timezone, vehicleSince);
    return {
      now,
      vehicleSince,
      // On a shared bus each shift counts by its own phone.
      lastSeenAt: this.#shared.has(vehicleId)
        // When it was heard, not what it said: it may be sending positions of hours ago.
        ? this.#receivedByShift.get(shift.id)?.receivedAt ?? this.#startedAt
        : this.#lastFix.get(vehicleId) ?? null,
      uploading: this.#shared.has(vehicleId) && this.#uploading(shift.id, now),
      otherPhoneSends: this.#shared.has(vehicleId) && this.#shifts.some((s) => s.vehicleId === vehicleId && s.id !== shift.id
        && (this.#receivedByShift.get(s.id)?.receivedAt ?? this.#startedAt) > (this.#receivedByShift.get(shift.id)?.receivedAt ?? this.#startedAt)),
      tripRunning: activeTrip(this.#trips.values(), vehicleId) !== undefined,
      lastTripEndedAt: this.#lastTripEnded(vehicleId, new Map(), vehicleSince),
      tripLeft: trips.some((t) => tripLeftForShift(shift, t, day, busTripEndedAt, now, vehicleSince)),
    };
  }

  #notifyAtStart(tripInstanceId: string): void {
    const tr = this.#trips.get(tripInstanceId);
    if (tr) this.#notify((o) => o.atStartStopChanged?.(tr.instance));
  }

  #vehicleById(vehicleId: string): Vehicle | undefined {
    return this.#routing.vehiclesById.get(vehicleId);
  }

  /** Whether a window that allows coordinates is open: the running trip's, or after a trip the vehicle ran. */
  #positionWindowOpen(vehicleId: string, at: Date): boolean {
    const active = activeTrip(this.#trips.values(), vehicleId);
    if (active && windowOpen(active, at, this.#t)) return true;
    return this.#endedTrip(vehicleId, at, new Map()) !== undefined;
  }

  /** Whether any window of the vehicle is open (also a due trip's, which allows no coordinates). */
  #anyWindowOpen(vehicleId: string, at: Date): boolean {
    if (this.#positionWindowOpen(vehicleId, at)) return true;
    const vehicle = this.#vehicleById(vehicleId);
    return vehicle !== undefined && this.#dueTrips(vehicle, at, new Map()).length > 0;
  }

  /**
   * The trip this vehicle ran most recently whose window is still open
   * (after_trip), if any: until the trip's window closes, and never longer
   * than tripWindowAfterS after it ended (a live trip without a planned end
   * has a window to the end of its service day).
   */
  #endedTrip(vehicleId: string, at: Date, updates: ReadonlyMap<TripRuntime, PendingUpdate>): TripRuntime | undefined {
    let found: { tr: TripRuntime; endedAt: number } | undefined;
    for (const tr of this.#trips.values()) {
      const p = updates.get(tr)?.next ?? tr.progress;
      if (p.vehicleId !== vehicleId || p.startedAt === null || (p.status !== 'completed' && p.status !== 'cancelled')) continue;
      if (!windowOpen(p === tr.progress ? tr : { ...tr, progress: p }, at, this.#t)) continue;
      const endedAt = (p.endedAt ?? at).getTime();
      if (at.getTime() > endedAt + this.#t.tripWindowAfterS * 1000) continue;
      if (!found || endedAt > found.endedAt) found = { tr, endedAt };
    }
    return found?.tr;
  }

  /**
   * Planned trips this vehicle may start now (window open): its own live
   * trips, then scheduled trips set for it (and its live trips with a planned
   * start on a pattern), then scheduled trips any vehicle may run; within
   * each in the order of compareDue.
   */
  #dueTrips(vehicle: Vehicle, at: Date, updates: ReadonlyMap<TripRuntime, PendingUpdate>): TripRuntime[] {
    const ranked: DueTrip[] = [];
    for (const tr of this.#trips.values()) {
      const p = updates.get(tr)?.next ?? tr.progress;
      if (p.status !== 'planned' || tr.instance.operatorId !== vehicle.operatorId) continue;
      if (this.#refused.has(`${vehicle.id}:${tr.instance.id}`)) continue;
      let rank: number;
      if (tr.instance.kind === 'live') {
        if (p.vehicleId !== vehicle.id) continue;
        rank = hasTimetable(tr.instance) ? 1 : 0;
      } else {
        const v = p.vehicleId ?? tr.scheduledVehicleId;
        if (v !== null && v !== vehicle.id) continue;
        rank = v === null ? 2 : 1;
      }
      if (!windowOpen(p === tr.progress ? tr : { ...tr, progress: p }, at, this.#t)) continue;
      ranked.push({ tr, rank });
    }
    ranked.sort(compareDue(at));
    return ranked.map((x) => x.tr);
  }

  /** When the vehicle's last trip ended, as far as memory knows; with `since`, without trips over before it (tripOverBefore). */
  #lastTripEnded(vehicleId: string, updates: ReadonlyMap<TripRuntime, PendingUpdate>, since?: Date): Date | null {
    let last: Date | null = null;
    for (const tr of this.#trips.values()) {
      const p = updates.get(tr)?.next ?? tr.progress;
      if (p.vehicleId !== vehicleId || p.startedAt === null || p.endedAt === null) continue;
      if (p.status !== 'completed' && p.status !== 'cancelled') continue;
      if (since && tripOverBefore({ endedAt: p.endedAt, reachedEndAt: reachedEndAt(p) }, since)) continue;
      if (!last || p.endedAt > last) last = p.endedAt;
    }
    return last;
  }

  /**
   * The vehicle's phase for this position (privacy windows, engine/README.md):
   * on a trip; after a trip it ran, until that trip's window closes; before
   * a due trip (at its first stop or not); or off duty.
   */
  #phaseOf(
    vehicle: Vehicle, xy: XY, at: Date, activeId: string | null, updates: ReadonlyMap<TripRuntime, PendingUpdate>,
  ): PhaseOf {
    if (activeId !== null) return { phase: 'on_trip', tripInstanceId: activeId, atStopSequence: null };
    // At the next trip's first stop wins over after_trip (back-to-back
    // trips: a loop's last stop is the next trip's first stop).
    const due = this.#dueTrips(vehicle, at, updates);
    const waiting = this.#atStart.get(vehicle.id);
    for (const tr of due) {
      const first = firstStop(tr.instance);
      if (!first) continue;
      // Leaving takes AT_START_EXIT_MARGIN_M more (GPS jitter at the edge of the radius).
      const radius = this.#t.atStartStopM + (waiting !== undefined && waiting.stopId === first.stopId ? AT_START_EXIT_MARGIN_M : 0);
      if (distance(xy, first.point) <= radius) {
        return { phase: 'at_start_stop', tripInstanceId: tr.instance.id, atStopSequence: first.sequence, stopId: first.stopId };
      }
    }
    const ended = this.#endedTrip(vehicle.id, at, updates);
    if (ended) return { phase: 'after_trip', tripInstanceId: ended.instance.id, atStopSequence: null };
    if (due.length > 0) {
      // Linked only to a trip of this vehicle: one any vehicle may run says nothing about this one.
      const own = due.find((tr) => ((updates.get(tr)?.next ?? tr.progress).vehicleId ?? tr.scheduledVehicleId) === vehicle.id);
      return { phase: 'before_start', tripInstanceId: own?.instance.id ?? null, atStopSequence: null };
    }
    return { phase: 'off_duty', tripInstanceId: null, atStopSequence: null };
  }

  /** Active trips whose vehicle has sent no position for staleAfterS (engine.md: ETAs uncertain). */
  staleTrips(): string[] {
    const now = this.#clock.now();
    const out: string[] = [];
    for (const tr of this.#trips.values()) {
      if (tr.progress.status !== 'active' || tr.progress.vehicleId === null) continue;
      const last = this.#lastFix.get(tr.progress.vehicleId);
      if (!last || secondsBetween(last, now) > this.#t.staleAfterS) out.push(tr.instance.id);
    }
    return out;
  }

  /**
   * The vehicle waiting at the first stop of this planned trip, if one is
   * and its last fix there still counts (#stillAtStart). Several vehicles may
   * wait for a trip any vehicle may run: the latest fix wins.
   */
  atStartStop(tripInstanceId: string): AtStartStop | undefined {
    const now = this.#clock.now();
    let found: AtStartStop | undefined;
    for (const a of this.#atStart.values()) {
      if (a.tripInstanceId !== tripInstanceId || !this.#stillAtStart(a, now)) continue;
      if (!found || a.at > found.at) found = a;
    }
    return found;
  }

  /**
   * Whether a vehicle last seen at a planned trip's first stop still counts
   * as waiting there: for staleAfterS after its last fix, and for
   * atStartStopPausedS if the silence can be the phone's stop detection
   * (vehicle-app#197). The phone does not say that it paused, so that is
   * taken from what is known: the bus had stood long enough for a pause at
   * its last fix, the phone still sends for this vehicle (its shift is open
   * and was not moved to another bus), and the trip is still due for it.
   */
  #stillAtStart(a: WaitingVehicle, now: Date): boolean {
    const tr = this.#trips.get(a.tripInstanceId);
    if (tr?.progress.status !== 'planned') return false;
    const silentS = secondsBetween(a.at, now);
    if (silentS <= this.#t.staleAfterS) return true;
    if (silentS > this.#t.atStartStopPausedS || !a.mayPause) return false;
    if (this.vehicleForDevice(a.deviceId)?.id !== a.vehicleId) return false;
    const runner = tr.progress.vehicleId ?? tr.scheduledVehicleId;
    return (runner === null || runner === a.vehicleId) && windowOpen(tr, now, this.#t);
  }

  /** Observers (alerts, live API) must never fail position processing or a reload. */
  #notify(call: (o: TripObserver) => void): void {
    for (const o of this.#observers) {
      try {
        call(o);
      } catch (err) {
        this.#log.error('trip observer failed', { error: errorMessage(err) });
      }
    }
  }

  #enqueue<T>(vehicleId: string, job: () => Promise<T>): Promise<T> {
    const prev = this.#queues.get(vehicleId) ?? Promise.resolve();
    const run = prev.then(job, job);
    const tail = run.catch(() => undefined);
    this.#queues.set(vehicleId, tail);
    void tail.then(() => {
      if (this.#queues.get(vehicleId) === tail) this.#queues.delete(vehicleId);
    });
    return run;
  }

  #commit(tr: TripRuntime, u: PendingUpdate): void {
    // A trip that has not started shares one progress object per pattern
    // (server#323): a reload during the write that finds its row still
    // untouched gives it the same object back, and the update is kept. That
    // is right, as the base it was made from is unchanged.
    if (tr.progress !== u.base) {
      this.metrics.concurrentTripUpdates++;
      this.#log.warn('trip changed concurrently; update not kept in memory', { tripInstanceId: tr.instance.id });
      return;
    }
    tr.progress = u.next;
  }

  /**
   * `ended`: the shift has ended; the position is for the trip history only,
   * never for riders' times or alerts. So are those another phone overtook (#adopt).
   */
  async #process(vehicle: Vehicle, p: PositionInput, shiftId: string | null, ended = false): Promise<PositionOutcome> {
    const t = this.#t;
    const until = this.#historyUntil.get(vehicle.id);
    const late = ended || (until !== undefined && p.fixTime <= until);
    const last = this.#lastFix.get(vehicle.id);
    if (last && p.fixTime <= last) {
      this.metrics.positionsDuplicate++;
      return 'duplicate';
    }
    if (!p.valid || secondsBetween(this.#clock.now(), p.fixTime) > t.maxFutureFixS) {
      this.metrics.positionsInvalid++;
      return 'invalid';
    }
    const cache = this.#cache;
    const operator = cache?.operators.get(vehicle.operatorId);
    if (!operator) throw new Error('operator of a known vehicle is missing from the cache');

    const at = p.fixTime;
    const xy = operator.plane.toXY(p);
    const updates = new Map<TripRuntime, PendingUpdate>();
    let streaks: Map<string, StartStreak> | null = null;
    const writes: Writes = { vehicleId: vehicle.id, release: null, vehicleState: null, trip: null, stopEvents: [], etas: [] };
    const logs: LogLine[] = [];
    let etas: ReadonlyMap<number, Date> = new Map();
    let latest: ReadonlyMap<number, Date> | undefined;

    // 1. Trip assignment.
    let trip = activeTrip(this.#trips.values(), vehicle.id);
    let progress: TripProgress | null = null;
    let justStarted = false;
    if (trip && !windowOpen(trip, at, t)) {
      const done = complete(trip.progress, at);
      writes.trip = tripWrite(trip, done);
      updates.set(trip, { base: trip.progress, next: done });
      logs.push(['trip completed', { tripInstanceId: trip.instance.id, reason: 'window_closed' }]);
      trip = undefined;
    }
    // A live trip started too early (no first planned time, no stop reached)
    // gives the vehicle back to a due scheduled trip once the bus actually
    // starts it (the same start detection as without a live trip), or, with
    // no scheduled trip due, at once to a due timed live trip (assigner.ts
    // rule 6).
    let released: TripRuntime | null = null;
    let takeover: StartOption | undefined;
    let takeoverStreaks: Map<string, StartStreak> | null = null;
    if (trip && !this.#releaseRefused.has(trip.instance.id) && takeoverEligible(trip)) {
      const own = this.#ownDue(vehicle, at);
      const pending = this.#pendingTakeover.get(trip.instance.id);
      if (pending !== undefined && pending.trip.progress.status === 'planned') {
        takeover = pending;
      } else {
        const s = new Map<string, StartStreak>();
        if (own.length > 0) takeover = this.#evaluateStarts(own, this.#streaks.get(vehicle.id), s, xy, at, p.speedKmh);
        // A due timed live trip takes over unless the bus is on its way to
        // start a due scheduled trip (a start streak on its route).
        const timedLive = !takeover && s.size === 0
          ? ownTimedLiveDue(this.#trips.values(), vehicle, at, t, (x) => this.#refused.has(`${vehicle.id}:${x.instance.id}`))
          : [];
        if (timedLive.length > 0) takeover = this.#evaluateStarts(timedLive, this.#streaks.get(vehicle.id), s, xy, at, p.speedKmh);
        if (own.length > 0 || timedLive.length > 0) {
          streaks = s;
          takeoverStreaks = s;
        }
      }
      // Staff set an earliest start after the trip started (too early): it
      // goes back to planned and starts again then (assigner.ts rule 7).
      const tooEarly = !takeover && trip.instance.notBefore !== null && trip.instance.notBefore > at;
      if (tooEarly || takeover) {
        writes.release = trip.instance.id;
        updates.set(trip, { base: trip.progress, next: releasedProgress(trip.progress) });
        logs.push(takeover
          ? ['live trip released for a due trip', {
              tripInstanceId: trip.instance.id, vehicleId: vehicle.id, forTripInstanceId: takeover.trip.instance.id, forKind: takeover.trip.instance.kind,
            }]
          : ['live trip released before its earliest start', { tripInstanceId: trip.instance.id, vehicleId: vehicle.id }]);
        released = trip;
        trip = undefined;
      }
    }
    if (trip) {
      progress = { ...trip.progress };
    } else if (writes.trip === null) {
      const started = this.#startTrip(vehicle, xy, at, p.speedKmh, takeover);
      streaks = started.streaks;
      if (started.trip) {
        trip = started.trip;
        progress = started.progress;
        writes.stopEvents.push(...started.stopEvents);
        logs.push(...started.logs);
        justStarted = true;
      }
    }

    // 2.–4. Match, stop states, ETAs.
    if (trip && progress) {
      const before = trip.progress;
      const r = trip.instance.pattern !== null
        ? this.#followShape(trip, progress, xy, at, p, justStarted)
        : trip.instance.itinerary !== null
          ? this.#followItinerary(trip, progress, xy, at, p, late ? null : operator.plane)
          : { progress, changes: [], etas: new Map<number, Date>(), logs: [] };
      progress = r.progress;
      if (!late) {
        etas = r.etas;
        latest = r.latest;
      }
      logs.push(...r.logs);
      // One write per change, in order (a replayed dwell can arrive and
      // depart a stop within one fix).
      for (const c of r.changes) {
        const s = progress.stops.find((x) => x.sequence === c.sequence);
        if (!s) continue;
        writes.stopEvents.push(stopEventWrite(trip.instance.id, {
          ...s,
          state: c.to,
          departedAt: c.to === 'departed' ? s.departedAt : null,
          passedAt: c.to === 'passed' ? s.passedAt : null,
        }));
        logs.push(['stop event', { tripInstanceId: trip.instance.id, stopSequence: c.sequence, state: c.to }]);
      }
      if (allStopsFinal(progress.stops)) {
        progress = complete(progress, at);
        etas = new Map();
        logs.push(['trip completed', { tripInstanceId: trip.instance.id, reason: 'last_stop' }]);
      } else {
        progress.stops = progress.stops.map((s) => {
          // Earlier times are out of date once the bus is known to be further on.
          if (late) {
            if (s.eta === null) return s;
            writes.etas.push({ tripInstanceId: trip.instance.id, sequence: s.sequence, eta: null });
            return { ...s, eta: null };
          }
          const eta = etas.get(s.sequence);
          if (eta === undefined) {
            // The bus turned away from a stop in any order: its time is open again.
            if (s.eta === null || r.undecided?.includes(s.sequence) !== true) return s;
            writes.etas.push({ tripInstanceId: trip.instance.id, sequence: s.sequence, eta: null });
            return { ...s, eta: null };
          }
          if (s.eta !== null && Math.abs(secondsBetween(s.eta, eta)) < t.etaWriteThresholdS) return s;
          writes.etas.push({ tripInstanceId: trip.instance.id, sequence: s.sequence, eta });
          return { ...s, eta };
        });
      }

      // At the last stop: notes that the bus stands at the first stop of its
      // next trip, so that one starts as soon as the bus pulls away (server#551).
      if (atFinalStop(before) && !justStarted) {
        streaks = new Map();
        this.#evaluateStarts(plannedAfter(trip, this.#ownDue(vehicle, at)), this.#streaks.get(vehicle.id), streaks, xy, at, p.speedKmh);
      }

      updates.set(trip, { base: before, next: progress });
      if (justStarted || tripChanged(before, progress)) writes.trip = tripWrite(trip, progress);
      if (justStarted) writes.tripStarting = true;
    }

    const activeId = trip && progress?.status === 'active' ? trip.instance.id : null;
    // Privacy windows: coordinates only on a trip and after it until its
    // window closes; before departure only "at the first stop"; off duty
    // only when the vehicle was last seen.
    const ph = this.#phaseOf(vehicle, xy, at, activeId, updates);
    // vehicle_state is for the admin console: at most every
    // vehicleStateIntervalS (offDutyStateIntervalS off duty), at once when
    // the phase, the trip, the off-route state changes, or when the vehicle
    // comes back after being stale.
    // A late position leaves no coordinates there: riders with the map may read them.
    const shown: PhaseOf = late ? { phase: 'off_duty', tripInstanceId: null, atStopSequence: null } : ph;
    const offRoute = shown.phase === 'on_trip' && progress?.offRouteSince != null;
    const written = this.#stateWritten.get(vehicle.id);
    const interval = shown.phase === 'off_duty' ? t.offDutyStateIntervalS : t.vehicleStateIntervalS;
    const stateDue = !written
      || secondsBetween(written.at, at) >= interval
      || written.phase !== shown.phase
      || written.tripInstanceId !== shown.tripInstanceId
      || written.atStopSequence !== shown.atStopSequence
      || written.offRoute !== offRoute
      || (last !== undefined && secondsBetween(last, at) > t.staleAfterS)
      // With stop changes it costs nothing extra, and recorded_at then
      // covers the fix after a restart.
      || writes.stopEvents.length > 0;
    if (stateDue) {
      const state: VehicleStateWrite = {
        vehicleId: vehicle.id,
        operatorId: vehicle.operatorId,
        phase: shown.phase,
        tripInstanceId: shown.tripInstanceId,
        atStopSequence: shown.atStopSequence,
        position: phaseHasPosition(shown.phase)
          ? { lon: p.lon, lat: p.lat, speedKmh: p.speedKmh, heading: p.course, accuracyM: p.accuracyM }
          : null,
        recordedAt: at,
        lastTripEndedAt: this.#lastTripEnded(vehicle.id, updates),
      };
      writes.vehicleState = state;
    }
    // Positions whose coordinates may be kept go to recent_position (48
    // hours): engine restarts and the trip track archive. At most every
    // recentPositionIntervalS per vehicle (server#246), at once when the
    // phase or the trip changes or the fix reached a stop. Late fixes (a
    // phone's offline queue) count by their distance in time either way.
    // A drive that records a line keeps what the line needs (recording.ts).
    const kept = this.#positionKept.get(vehicle.id);
    const keepNow = !kept || kept.phase !== ph.phase || kept.tripInstanceId !== ph.tripInstanceId || writes.stopEvents.length > 0;
    const recording = ph.phase === 'on_trip' && ph.tripInstanceId !== null && this.#trips.get(ph.tripInstanceId)?.instance.recording === true;
    const positionDue = recording
      ? keepForLine(p, kept ? distance(kept.xy, xy) : null, keepNow, t)
      : keepNow || Math.abs(secondsBetween(kept.at, at)) >= t.recentPositionIntervalS;
    if (positionDue && (ph.phase === 'on_trip' || ph.phase === 'after_trip')) {
      writes.recentPosition = {
        operatorId: vehicle.operatorId, vehicleId: vehicle.id, fixTime: at, shiftId, deviceId: p.deviceId,
        phase: ph.phase, tripInstanceId: ph.tripInstanceId,
        lon: p.lon, lat: p.lat, speedKmh: p.speedKmh, heading: p.course, accuracyM: p.accuracyM,
      };
    }

    let tripApplied = true;
    let releaseApplied = true;
    let releasedRow: PersistResult['releasedRow'] = null;
    let planLimited = false;
    if (!isEmpty(writes)) {
      try {
        const res = await this.#store.persist(writes);
        tripApplied = res.tripApplied;
        releaseApplied = res.releaseApplied ?? false;
        releasedRow = res.releasedRow ?? null;
        planLimited = res.planLimited ?? false;
      } catch (err) {
        this.metrics.positionsFailed++;
        // The release may have committed with only the acknowledgement lost.
        // A retry of this position finds it released (idempotent); a reload
        // before any retry takes the row as it is.
        if (writes.release !== null) {
          this.#trustRow.add(writes.release);
          if (takeover) this.#pendingTakeover.set(writes.release, takeover);
        }
        throw err;
      }
    }
    // The trip the database linked this fix to (vehicle_state.trip_instance_id).
    const linkedTrip = !tripApplied && writes.trip?.id === activeId ? null : activeId;
    // The trip compared next time is the one the engine assigned (not what the
    // database linked), so a refused trip write does not force a write per fix.
    if (writes.vehicleState) {
      this.#stateWritten.set(vehicle.id, { vehicleId: vehicle.id, at, phase: shown.phase, tripInstanceId: shown.tripInstanceId, atStopSequence: shown.atStopSequence, offRoute });
    }
    // A refused release or a plan limit writes no position (the store drops it).
    if (writes.recentPosition && (writes.release === null || releaseApplied) && !planLimited) {
      this.#positionKept.set(vehicle.id, { at, xy, phase: ph.phase, tripInstanceId: ph.tripInstanceId });
    }
    if (released !== null) this.#pendingTakeover.delete(released.instance.id);
    const releaseRefused = released !== null && !releaseApplied;
    if (releaseRefused && released) {
      // The database did not take the release, and nothing of a trip start
      // was written with it. A trip that ended or moved to another vehicle
      // meanwhile is taken over from the database at once; otherwise memory
      // keeps its state.
      if (planLimited) {
        // The scheduled trip's plan has no day left: the live trip runs on.
        this.metrics.planRefusedStarts++;
        this.#log.info('trip start refused by plan: no day left this month', { tripInstanceId: writes.trip?.id ?? null, vehicleId: vehicle.id });
      } else {
        this.#log.warn('live trip release not applied', { tripInstanceId: released.instance.id, vehicleId: vehicle.id });
      }
      const row = releasedRow;
      const id = released.instance.id;
      if (row && (row.status === 'cancelled' || row.status === 'completed')) {
        released.progress = { ...released.progress, status: row.status, endedAt: released.progress.endedAt ?? at };
        this.#endedSeen.set(id, row.status);
        this.#trustRow.delete(id);
      } else if (row && row.vehicleId !== vehicle.id) {
        // Moved to another vehicle (or to "any vehicle"): nothing of this
        // vehicle's run stays; the next reload takes the row as it is.
        // Not a release in the database: the same run (server#9).
        released.progress = { ...releasedProgress(released.progress), status: row.status, vehicleId: row.vehicleId, run: released.progress.run };
        this.#trustRow.add(id);
      } else {
        this.#releaseRefused.add(id);
        this.#trustRow.delete(id);
      }
      const progress = released.progress;
      this.#notify((o) => { o.tripUpdated({ instance: released.instance, progress, etas: new Map(), fixAt: late ? NOT_LIVE : at }); });
      // The scheduled start was not written: keep its streak, so it starts
      // with the next position as it would have without the live trip.
      if (takeoverStreaks !== null) streaks = takeoverStreaks;
    } else if (released && releaseApplied) {
      this.#released.set(released.instance.id, released.progress.startedAt);
      this.#trustRow.delete(released.instance.id);
    }
    if (late) this.#notLive.add(vehicle.id);
    // A second shift may have come onto the bus while this one was saved (#hideVehicle).
    else if (!this.#shared.has(vehicle.id)) this.#notLive.delete(vehicle.id);
    if (!late) this.#historyUntil.delete(vehicle.id);
    for (const [tr, u] of updates) {
      // A refused release keeps nothing of this position's trip changes.
      if (releaseRefused) break;
      if (!tripApplied && writes.trip?.id === tr.instance.id && planLimited) {
        // The operator's plan has no day left this month: the trip stays
        // planned. Tried again after the next reload.
        this.metrics.planRefusedStarts++;
        this.#log.info('trip start refused by plan: no day left this month', { tripInstanceId: tr.instance.id, vehicleId: vehicle.id });
        this.#refused.add(`${vehicle.id}:${tr.instance.id}`);
        continue;
      }
      if (!tripApplied && writes.trip?.id === tr.instance.id) {
        // Another vehicle runs this trip (or it was cancelled): the database
        // did not take the change, so memory does not either. The next
        // reload brings the database's state.
        this.metrics.concurrentTripUpdates++;
        this.#log.warn('trip write not applied; change not kept', { tripInstanceId: tr.instance.id, vehicleId: vehicle.id });
        if (tr.progress.status === 'planned') this.#refused.add(`${vehicle.id}:${tr.instance.id}`);
        continue;
      }
      this.#commit(tr, u);
      // Alerts only from a state that was written and kept. A released live
      // trip is announced as planned (no alerts are due for it then).
      if ((tr === trip || tr === released) && tr.progress === u.next) {
        const progress = tr.progress;
        const tripEtas = tr === released ? new Map<number, Date>() : etas;
        const tripLatest = tr === released ? undefined : latest;
        this.#notify((o) => {
          o.tripUpdated({ instance: tr.instance, progress, etas: tripEtas, fixAt: late ? NOT_LIVE : at, ...(tripLatest === undefined ? {} : { latest: tripLatest }) });
        });
      }
    }
    if (streaks !== null) this.#streaks.set(vehicle.id, streaks);
    else this.#streaks.delete(vehicle.id);
    this.#lastFix.set(vehicle.id, at);
    this.#lastFixShift.set(vehicle.id, shiftId);
    this.#arrived.set(vehicle.id, this.#clock.now());
    if (!late) this.#updateAtStart(vehicle.id, ph, at, p.deviceId, this.#noteStay(vehicle.id, xy, p));
    if (ph.phase === 'on_trip' && !late) {
      // Only a position on a trip reaches the live API (it shows it only
      // for that trip, active, on route and fresh).
      const fix = {
        vehicleId: vehicle.id, operatorId: vehicle.operatorId, tripInstanceId: linkedTrip,
        lon: p.lon, lat: p.lat, speedKmh: p.speedKmh, heading: p.course, accuracyM: p.accuracyM, at,
      };
      this.#notify((o) => o.vehicleUpdated?.(fix));
    } else {
      this.#notify((o) => o.vehicleCleared?.(vehicle.id));
    }
    this.metrics.positionsProcessed++;
    this.metrics.lastPositionAt = at.toISOString();
    for (const [msg, fields] of logs) this.#log.info(msg, fields);
    return 'processed';
  }

  /** Notes how long the vehicle has stayed where it is; true once its phone may have paused after this fix. */
  #noteStay(vehicleId: string, xy: XY, p: PositionInput): boolean {
    const prev = this.#stays.get(vehicleId);
    const stay: Stay = prev?.deviceId === p.deviceId && distance(prev.xy, xy) <= STAY_RADIUS_M
      ? { ...prev, at: p.fixTime }
      : { since: p.fixTime, at: p.fixTime, xy, deviceId: p.deviceId, mayPause: false };
    stay.mayPause = p.speedKmh < this.#t.arrivedMaxSpeedKmh && secondsBetween(stay.since, p.fixTime) >= this.#t.atStartStopStayS;
    this.#stays.set(vehicleId, stay);
    return stay.mayPause;
  }

  /** Keeps the "at the first stop" state of a vehicle; tells observers when it starts, ends or moves to another trip. */
  #updateAtStart(vehicleId: string, ph: PhaseOf, at: Date, deviceId: string, mayPause: boolean): void {
    const prev = this.#atStart.get(vehicleId);
    if (ph.phase !== 'at_start_stop' || ph.tripInstanceId === null || ph.atStopSequence === null) {
      if (!prev) return;
      this.#atStart.delete(vehicleId);
      this.#notifyAtStart(prev.tripInstanceId);
      return;
    }
    const same = prev?.tripInstanceId === ph.tripInstanceId && prev.sequence === ph.atStopSequence;
    const now = this.#clock.now();
    const counted = prev !== undefined && this.#stillAtStart(prev, now);
    const next: WaitingVehicle = {
      tripInstanceId: ph.tripInstanceId, vehicleId, sequence: ph.atStopSequence, stopId: ph.stopId,
      since: prev !== undefined && prev.stopId === ph.stopId ? prev.since : at, at, deviceId, mayPause,
    };
    this.#atStart.set(vehicleId, next);
    // A fix after a gap in which it no longer counted (or late fixes that show a long stay) shows it again: tell listeners then too.
    if (!same || (!counted && this.#stillAtStart(next, now))) {
      if (prev && !same) this.#notifyAtStart(prev.tripInstanceId);
      this.#notifyAtStart(ph.tripInstanceId);
    }
  }

  /**
   * Which of the candidates the bus starts with this position, if any.
   * Records each candidate's start streak in `streaks`. `before`: the trip the
   * vehicle has just ended, if any (startsTooEarly).
   */
  #evaluateStarts(
    cands: readonly TripRuntime[], prevStreaks: ReadonlyMap<string, StartStreak> | undefined, streaks: Map<string, StartStreak>,
    xy: XY, at: Date, speedKmh: number, before?: TripRuntime,
  ): StartOption | undefined {
    const options: StartOption[] = [];
    for (const cand of cands) {
      if (cand.instance.pattern === null) {
        options.push({ trip: cand, startM: 0, streak: null });
        continue;
      }
      const ev = evaluateStart(cand, prevStreaks?.get(cand.instance.id) ?? null, xy, at, speedKmh, this.#t);
      if (ev.streak) streaks.set(cand.instance.id, ev.streak);
      if (ev.startM !== null) options.push({ trip: cand, startM: ev.startM, streak: ev.streak });
    }
    // Trips on a schedule: the nearest planned time; other live trips: the earliest due (candidates come sorted).
    const first = options[0];
    if (first && !hasTimetable(first.trip.instance)) return first;
    const chosen = chooseStart(options, at);
    return chosen && startsTooEarly(chosen, before, at, this.#t) ? undefined : chosen;
  }

  /**
   * Starts a trip for a vehicle without a running one (assigner.ts):
   * a due live trip of the vehicle first, else a trip on a schedule (a
   * scheduled one, or a live one with a planned start). A live
   * trip on a pattern starts like a scheduled trip (on the first part of
   * the route, moving); one with planned stops or neither starts at once
   * (staff planned it for this vehicle; its stops are only reached in order).
   * A takeover starts the scheduled trip it detected.
   */
  #startTrip(vehicle: Vehicle, xy: XY, at: Date, speedKmh: number, takeover?: StartOption): {
    trip: TripRuntime | null; progress: TripProgress | null; streaks: Map<string, StartStreak>;
    stopEvents: StopEventWrite[]; logs: LogLine[];
  } {
    const t = this.#t;
    const prevStreaks = this.#streaks.get(vehicle.id);
    const streaks = new Map<string, StartStreak>();
    const refused = (tr: TripRuntime): boolean => this.#refused.has(`${vehicle.id}:${tr.instance.id}`);
    const before = this.#endedTrip(vehicle.id, at, new Map());
    const evaluate = (cands: TripRuntime[]): StartOption | undefined =>
      this.#evaluateStarts(cands.filter((c) => !refused(c)), prevStreaks, streaks, xy, at, speedKmh, before);
    // A takeover starts the scheduled trip it detected (assigner.ts rule 5).
    const chosen = takeover
      ?? evaluate(liveStartCandidates(this.#trips.values(), vehicle, at, t, refused))
      ?? evaluate(startCandidates(this.#trips.values(), vehicle, at, t));
    if (!chosen) return { trip: null, progress: null, streaks, stopEvents: [], logs: [] };
    streaks.clear();
    const trip = chosen.trip;
    const live = trip.instance.kind === 'live';
    const progress: TripProgress = {
      ...trip.progress,
      status: 'active',
      vehicleId: vehicle.id,
      startedBy: live ? trip.progress.startedBy : 'schedule',
      startedAt: at,
      progressM: Math.max(trip.progress.progressM, chosen.startM),
      progressAt: at,
      lastFixAt: at,
      lastFixXY: xy,
      recentFixes: [{ xy, at }],
      awaySince: null,
      offRouteSince: null,
      pendingJump: null,
    };
    const stopEvents: StopEventWrite[] = [];
    const logs: LogLine[] = [];
    // A live trip on a pattern has no stop events yet (scheduled trips and
    // planned stops get them in the database): created with the start.
    if (live && trip.instance.pattern !== null) {
      for (const s of progress.stops) if (s.state === 'upcoming') stopEvents.push(stopEventWrite(trip.instance.id, s));
    }
    // The bus stood at the first stop before pulling away: it was arrived there.
    const firstSeq = trip.instance.pattern?.stops[0]?.sequence;
    const since = chosen.streak?.atFirstStopSince ?? null;
    if (since !== null) {
      progress.stops = progress.stops.map((s) => (s.sequence === firstSeq && s.state === 'upcoming' ? { ...s, state: 'arrived', arrivedAt: since } : s));
      const first = progress.stops.find((s) => s.sequence === firstSeq);
      if (first?.state === 'arrived') {
        stopEvents.push(stopEventWrite(trip.instance.id, first));
        logs.push(['stop event', { tripInstanceId: trip.instance.id, stopSequence: first.sequence, state: 'arrived' }]);
      }
    }
    logs.push(['trip started', { tripInstanceId: trip.instance.id, vehicleId: vehicle.id, kind: trip.instance.kind }]);
    return { trip, progress, streaks, stopEvents, logs };
  }

  /** A trip with a shape (scheduled, or live on a pattern): route matcher, stop state machine, ETA v1. */
  #followShape(trip: TripRuntime, start: TripProgress, xy: XY, at: Date, p: PositionInput, justStarted: boolean): FollowResult {
    const t = this.#t;
    const pattern = trip.instance.pattern;
    if (pattern === null) throw new Error('followShape needs a pattern');
    const before = trip.progress;
    const timed = scheduledInstance({ ...trip, progress: start });
    let progress = start;
    let m: number | null;
    const changes: StopChange[] = [];
    const logs: LogLine[] = [];
    if (justStarted) {
      m = progress.progressM;
    } else {
      const { m: matched, confirmedHeld, ...state } = matchPosition(
        pattern.shape, progress, { xy, at, speedKmh: p.speedKmh, course: p.course }, expectedProgressAt(timed, at), t,
      );
      m = matched;
      const progressBefore = progress.progressM;
      progress = { ...progress, ...state, stops: progress.stops };
      // Fixes held for confirmation (e.g. a stop dwell) count now, in order.
      let heldProgress = progressBefore;
      const lastStop = pattern.stops[pattern.stops.length - 1];
      for (const h of confirmedHeld) {
        heldProgress = Math.max(heldProgress, h.m);
        if (lastStop && h.m >= lastStop.distM - t.arrivedRadiusM) {
          progress.reachedFinalStop = true;
          progress.reachedFinalStopAt ??= h.at;
        }
        const r = updateStops(pattern.stops, progress.stops, { m: h.m, progressM: heldProgress, speedKmh: h.speedKmh, at: h.at, leftFinalStop: false }, t);
        progress.stops = r.stops;
        changes.push(...r.changes);
      }
      if (before.offRouteSince === null && progress.offRouteSince !== null) {
        logs.push(['off route', { tripInstanceId: trip.instance.id }]);
      } else if (before.offRouteSince !== null && progress.offRouteSince === null) {
        logs.push(['back on route', { tripInstanceId: trip.instance.id }]);
      }
    }

    const finalStop = pattern.stops[pattern.stops.length - 1];
    if (finalStop && m !== null && m >= finalStop.distM - t.arrivedRadiusM) {
      progress.reachedFinalStop = true;
      progress.reachedFinalStopAt ??= at;
    }
    if (progress.reachedFinalStop && finalStop !== undefined) {
      progress.finalLeaveCount = distance(xy, finalStop.point) > t.finalLeaveM ? progress.finalLeaveCount + 1 : 0;
    }
    const leftFinalStop = progress.finalLeaveCount >= t.finalLeaveFixes;

    const current = updateStops(pattern.stops, progress.stops, {
      m, progressM: progress.progressM, speedKmh: p.speedKmh, at, leftFinalStop,
    }, t);
    changes.push(...current.changes);
    progress.stops = current.stops;
    progress.lastConfirmedStopSequence = lastConfirmedStop(current.stops);
    const etas = progress.offRouteSince === null && !allStopsFinal(current.stops)
      ? computeEtas(timed, current.stops, progress.progressM, at, t)
      : new Map<number, Date>();
    return { progress, changes, etas, logs };
  }

  /** A live trip with planned stops and no shape (itinerary.ts). `plane`: of a live position, to look up times by road; null: a late one, which gives no times. */
  #followItinerary(trip: TripRuntime, start: TripProgress, xy: XY, at: Date, p: PositionInput, plane: LocalPlane | null): FollowResult {
    const itin = trip.instance.itinerary;
    if (itin === null) throw new Error('followItinerary needs planned stops');
    const r = updateItinerary(itin, {
      stops: start.stops,
      itinerary: start.itinerary ?? { touchedSeq: null, touchedAt: null, dwell: null },
      leaveCount: start.finalLeaveCount,
      progressM: start.progressM,
    }, { xy, at, speedKmh: p.speedKmh, prevXY: start.lastFixXY }, this.#t);
    const progress: TripProgress = {
      ...start,
      stops: r.stops,
      itinerary: r.itinerary,
      finalLeaveCount: r.leaveCount,
      progressM: r.progressM,
      progressAt: at,
      lastFixAt: at,
      lastFixXY: xy,
      recentFixes: [],
      lastConfirmedStopSequence: lastConfirmedStop(r.stops),
    };
    const etas = allStopsFinal(r.stops) ? new Map<number, Date>() : itineraryEtas(itin, r.stops, xy, at, this.#t, plane && this.#roads?.trip(trip.instance.id, plane));
    if (itin.anyOrderFrom === undefined) return { progress, changes: r.changes, etas, logs: [] };
    return {
      progress, changes: r.changes, etas, logs: [],
      undecided: undecidedStops(itin, r.stops, this.#t), latest: latestArrivals(itin, r.stops, xy, at, this.#t),
    };
  }
}

type LogLine = [string, Record<string, string | number>];

interface StartOption {
  trip: TripRuntime;
  startM: number;
  streak: StartStreak | null;
}

interface FollowResult {
  progress: TripProgress;
  changes: StopChange[];
  etas: ReadonlyMap<number, Date>;
  logs: LogLine[];
  /** Stops in any order still open, their order not decided: those without an ETA in `etas` have none. */
  undecided?: readonly number[];
  /** Until when the bus is at each of them (latestArrivals). */
  latest?: ReadonlyMap<number, Date>;
}

/** The fix time observers get for a change that says nothing about where the bus is now: no alert goes out for it. */
const NOT_LIVE = new Date(0);

/** Most positions held per vehicle while two shifts share it. */
const MAX_HELD = 20_000;

/** A phone is still sending kept positions if the last one arrived within this time (s). */
const CATCHING_UP_S = 60;

/** "At the first stop" ends only this far beyond atStartStopM (m), so GPS jitter at the edge does not flip it. */
const AT_START_EXIT_MARGIN_M = 25;

/** A vehicle stays where it is while its fixes are within this distance (m) of the first one there (GPS jitter, moving up in a bay). */
const STAY_RADIUS_M = 100;

/** A stay is forgotten this long after its last fix (s): a paused phone's next position may come late, a later visit is a new stay. */
const STAY_KEPT_S = 3600;

function complete(progress: TripProgress, at: Date): TripProgress {
  return { ...progress, status: 'completed', endedAt: at, pendingJump: null };
}

function tripChanged(a: TripProgress, b: TripProgress): boolean {
  return a.status !== b.status
    || a.vehicleId !== b.vehicleId
    || a.progressM !== b.progressM
    || a.lastConfirmedStopSequence !== b.lastConfirmedStopSequence
    || (a.offRouteSince?.getTime() ?? null) !== (b.offRouteSince?.getTime() ?? null);
}

function tripWrite(tr: TripRuntime, p: TripProgress): TripWrite {
  return {
    id: tr.instance.id,
    status: p.status,
    vehicleId: p.vehicleId,
    startedBy: p.startedBy,
    progressM: p.progressM,
    // Once at the final stop, when it got there: kept for a restart (#progressFromRow).
    progressAt: p.reachedFinalStopAt ?? p.progressAt,
    lastConfirmedStopSequence: p.lastConfirmedStopSequence,
    offRouteSince: p.offRouteSince,
    startedAt: p.startedAt,
    endedAt: p.endedAt,
  };
}

function stopEventWrite(tripInstanceId: string, s: TripProgress['stops'][number]): StopEventWrite {
  return {
    tripInstanceId,
    sequence: s.sequence,
    state: s.state,
    arrivedAt: s.arrivedAt,
    departedAt: s.departedAt,
    passedAt: s.passedAt,
  };
}

/** The same planned stops (sequence, stop and position): an itinerary built again would be the same. */
function samePlannedStops(a: InstanceRow, b: InstanceRow): boolean {
  return a.plannedStops.length === b.plannedStops.length && a.plannedStops.every((p, i) => {
    const q = b.plannedStops[i];
    return q !== undefined && q.sequence === p.sequence && q.stopId === p.stopId && q.lon === p.lon && q.lat === p.lat;
  });
}
