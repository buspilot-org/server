/**
 * Replay harness: synthetic routes and tracks in metres, an in-memory store
 * with the same write semantics as PgStore, and a fake clock. Positions are
 * fed through Engine.handlePosition exactly as the HTTP endpoint does.
 */
import { AlertDispatcher, defaultAlertConfig, type AlertConfig } from '../../src/alerts/dispatcher.ts';
import type { AlertStore, DeliveryClaim, DeviceTarget, FollowNotice, FollowSet, PausePush, PushMessage, PushSender, SendResult, Subscription, TripObserver } from '../../src/alerts/types.ts';
import { NOTICE_PAGE } from '../../src/alerts/types.ts';
import { defaultThresholds, type Thresholds } from '../../src/config.ts';
import { Engine, type Clock, type PositionOutcome } from '../../src/core/engine.ts';
import { serviceTime } from '../../src/core/time.ts';
import type { I18nText, RecentPositionWrite, StopState, TripStatus, VehicleStateWrite, Writes } from '../../src/core/types.ts';
import { offDutyState, phaseHasPosition, stopStateRank } from '../../src/core/types.ts';
import { LocalPlane, Polyline, distance, type XY } from '../../src/geo/plane.ts';
import { silentLogger, type LogFields, type Logger } from '../../src/log.ts';
import type { RoadTimes } from '../../src/routing/road-times.ts';
import type { EndedShiftRow, InstanceRow, LeftBusRow, PersistResult, ShiftRow, SnapshotRows, Store, VehicleDeviceRow } from '../../src/store/store.ts';

export const TZ = 'Asia/Tokyo';
export const OPERATOR = 'op-1';
export const VEHICLE = 'veh-1';
export const DEVICE = '23273424';
export const VEHICLE_2 = 'veh-2';
export const DEVICE_2 = 'device-2';
/** A UUID: the live API's member endpoints take UUIDs only. */
export const ROUTE = '00000000-0000-4000-8000-0000000000a1';
export const PATTERN = 'pattern-1';
/** Origin of the test plane: Kobe. */
export const ORIGIN = { lon: 135.19, lat: 34.69 };

export class FakeClock implements Clock {
  #now: Date;
  constructor(start: Date) {
    this.#now = start;
  }
  now(): Date {
    return this.#now;
  }
  set(t: Date): void {
    this.#now = t;
  }
}

export interface StopTransition {
  tripInstanceId: string;
  sequence: number;
  state: StopState;
  at: Date;
}

export interface DeliveryRow extends DeliveryClaim {
  id: string;
  sentAt: Date | null;
  result: string;
}

/** In-memory Store with the same idempotent, forward-only semantics as PgStore. */
export class MemoryStore implements Store, AlertStore {
  rows: SnapshotRows;
  subscriptions: Subscription[] = [];
  /** follow_notice rows not pushed yet (pushedAt null) and pushed ones. */
  notices: (FollowNotice & { pushedAt: Date | null })[] = [];
  /** Pauses the database asks to push (server#260). */
  pausePushes: PausePush[] = [];
  /** Seconds until 21:00, which a claim returns. */
  pauseUntilNightS = 12 * 3600;
  deliveries: DeliveryRow[] = [];
  clearedTokens: string[] = [];
  failClaims = 0;
  vehicleState = new Map<string, NonNullable<Writes['vehicleState']>>();
  /** Fix times of all vehicle_state writes, in order. */
  vehicleStateWrites: Date[] = [];
  /** Vehicles whose stored state a tick cleared (windows closed), in order. */
  offDutyClears: string[] = [];
  transitions: StopTransition[] = [];
  /** Live trips released (put back to planned) by the engine, in order. */
  releases: string[] = [];
  etaWrites = 0;
  /** recent_position rows (by vehicle and fix time, as the primary key), in write order. */
  recentPositions: RecentPositionWrite[] = [];
  persistCalls = 0;
  failNext = 0;

  constructor(rows: SnapshotRows) {
    this.rows = rows;
  }

  loadSnapshot(): Promise<SnapshotRows> {
    const copy = structuredClone(this.rows);
    // As PgStore: blank stop events are not loaded (server#239), so a trip
    // that has not started gets the shared progress (server#323).
    for (const i of copy.instances) {
      i.stopEvents = i.stopEvents.filter((e) => !(e.state === 'upcoming' && e.eta === null && e.arrivedAt === null && e.departedAt === null && e.passedAt === null));
    }
    for (const v of copy.vehicles) {
      const vs = this.vehicleState.get(v.id);
      v.lastFixAt = vs?.recordedAt ?? null;
      v.phase = vs?.phase ?? null;
      const newest = this.recentPositions.filter((r) => r.vehicleId === v.id).sort((a, b) => b.fixTime.getTime() - a.fixTime.getTime())[0];
      v.lastPosition = newest ? { at: newest.fixTime, lon: newest.lon, lat: newest.lat } : null;
    }
    return Promise.resolve(copy);
  }

  persist(input: Writes): Promise<PersistResult> {
    let w = input;
    this.persistCalls++;
    if (this.failNext > 0) {
      this.failNext--;
      return Promise.reject(new Error('simulated database failure'));
    }
    const v = w.vehicleId;
    // Same order and guards as PgStore: release, claim, vehicle state, stop events, ETAs, trip.
    let releaseApplied = false;
    let releasedRow: PersistResult['releasedRow'] = null;
    if (w.release !== null) {
      const row = this.instance(w.release);
      if (row.kind === 'live' && row.status === 'active' && row.vehicleId === v
        && row.stopEvents.every((e) => e.state === 'upcoming' || e.state === 'approaching')) {
        // run + 1: as the database's trip_instance_run trigger, which counts only this change (server#9).
        Object.assign(row, { status: 'planned', progressM: 0, progressAt: null, lastConfirmedStopSequence: null, offRouteSince: null, startedAt: null, endedAt: null, run: row.run + 1 });
        for (const e of row.stopEvents) e.eta = null;
        releaseApplied = true;
        this.releases.push(w.release);
      } else if (row.status === 'planned' && row.vehicleId === v && row.startedAt === null && row.progressM === 0
        && row.stopEvents.every((e) => e.state === 'upcoming' || e.state === 'approaching')) {
        releaseApplied = true;
      } else {
        releasedRow = { status: row.status, vehicleId: row.vehicleId };
        w = { ...w, trip: null, stopEvents: [], etas: [], recentPosition: null, vehicleState: w.vehicleState === null ? null : offDutyState(w.vehicleState) };
      }
    }
    if (w.trip && w.trip.status !== 'planned') {
      const row = this.instance(w.trip.id);
      if (row.vehicleId === null && row.status === 'planned') row.vehicleId = v;
    }
    const runs = (id: string): boolean => {
      const row = this.instance(id);
      return row.vehicleId === v && (row.status === 'planned' || row.status === 'active');
    };
    if (w.vehicleState) {
      this.vehicleStateWrites.push(w.vehicleState.recordedAt);
      const vs = w.vehicleState;
      const prev = this.vehicleState.get(vs.vehicleId);
      // As PgStore: the trip is linked only if the database agrees for the phase, else off_duty.
      const linked = (id: string): boolean => {
        const row = this.instance(id);
        if (vs.phase === 'on_trip') return runs(id);
        if (vs.phase === 'after_trip') return row.vehicleId === v;
        return row.status === 'planned' && (row.vehicleId === v || row.vehicleId === null);
      };
      const stored: VehicleStateWrite = vs.tripInstanceId !== null && !linked(vs.tripInstanceId) ? offDutyState(vs) : vs;
      // The database's checks (migration 20261129200000_privacy_windows).
      if (stored.position !== null && !phaseHasPosition(stored.phase)) throw new Error('vehicle_state: coordinates outside a window');
      if (stored.atStopSequence !== null && stored.phase !== 'at_start_stop') throw new Error('vehicle_state: stop outside at_start_stop');
      if (!prev || prev.recordedAt < vs.recordedAt) {
        const ended = [prev?.lastTripEndedAt, stored.lastTripEndedAt].filter((d): d is Date => d instanceof Date).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
        this.vehicleState.set(vs.vehicleId, { ...stored, lastTripEndedAt: ended });
      }
    }
    // As PgStore: only with the trip linked, once per vehicle and fix time.
    const rp = w.recentPosition ?? null;
    if (rp && rp.tripInstanceId !== null) {
      const row = this.instance(rp.tripInstanceId);
      const linked = rp.phase === 'on_trip' ? runs(rp.tripInstanceId) : row.vehicleId === v;
      if (!phaseHasPosition(rp.phase)) throw new Error('recent_position: coordinates outside a window');
      if (linked && !this.recentPositions.some((x) => x.vehicleId === v && x.fixTime.getTime() === rp.fixTime.getTime())) {
        this.recentPositions.push(rp);
      }
    }
    const off = w.vehicleOffDuty ?? null;
    if (off) {
      this.offDutyClears.push(off.vehicleId);
      const prev = this.vehicleState.get(off.vehicleId);
      if (prev && prev.phase !== 'off_duty') {
        const ended = [prev.lastTripEndedAt, off.lastTripEndedAt].filter((d): d is Date => d instanceof Date).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
        this.vehicleState.set(off.vehicleId, { ...offDutyState(prev), lastTripEndedAt: ended });
      }
    }
    for (const e of w.stopEvents) {
      if (!runs(e.tripInstanceId)) continue;
      const row = this.instance(e.tripInstanceId);
      let ev = row.stopEvents.find((x) => x.sequence === e.sequence);
      if (!ev) {
        // PgStore inserts a missing stop event (a live trip on a pattern gets them when it starts).
        ev = { sequence: e.sequence, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: null };
        // Rows are replaced, never changed in place (their lists may be shared, server#323).
        row.stopEvents = [...row.stopEvents, ev].sort((a, b) => a.sequence - b.sequence);
        if (e.state === 'upcoming') continue;
      }
      if (stopStateRank[ev.state] >= stopStateRank[e.state] || ev.state === 'departed' || ev.state === 'passed') continue;
      if (e.state === 'passed' && ev.arrivedAt !== null) continue;
      if (e.state === 'departed' && (ev.arrivedAt ?? e.arrivedAt) === null) continue;
      ev.state = e.state;
      ev.arrivedAt ??= e.arrivedAt;
      ev.departedAt ??= e.departedAt;
      ev.passedAt ??= e.passedAt;
      const at = e.state === 'arrived' ? e.arrivedAt : e.state === 'departed' ? e.departedAt : e.passedAt;
      this.transitions.push({ tripInstanceId: e.tripInstanceId, sequence: e.sequence, state: e.state, at: at ?? new Date(0) });
    }
    for (const e of w.etas) {
      if (!runs(e.tripInstanceId)) continue;
      const ev = this.instance(e.tripInstanceId).stopEvents.find((x) => x.sequence === e.sequence);
      if (ev && (ev.state === 'upcoming' || ev.state === 'approaching')) {
        ev.eta = e.eta;
        this.etaWrites++;
      }
    }
    let tripApplied = input.trip === null;
    if (w.trip) {
      const tr = w.trip;
      const row = this.instance(tr.id);
      tripApplied = row.status !== 'cancelled' && row.vehicleId === v;
      if (tripApplied) {
        const oldStatus = row.status;
        const rank: Record<TripStatus, number> = { planned: 0, active: 1, completed: 2, cancelled: 3 };
        if (rank[tr.status] > rank[row.status] && tr.status !== 'cancelled') row.status = tr.status;
        if (oldStatus === 'planned') row.startedBy = tr.startedBy;
        row.progressM = Math.max(row.progressM, tr.progressM);
        if (tr.progressAt && (!row.progressAt || tr.progressAt > row.progressAt)) row.progressAt = tr.progressAt;
        if (tr.lastConfirmedStopSequence !== null) {
          row.lastConfirmedStopSequence = Math.max(row.lastConfirmedStopSequence ?? -1, tr.lastConfirmedStopSequence);
        }
        if (oldStatus !== 'completed') row.offRouteSince = tr.offRouteSince;
        row.startedAt ??= tr.startedAt;
        row.endedAt ??= tr.endedAt;
      }
    }
    if (input.release === null) return Promise.resolve({ tripApplied });
    return Promise.resolve(releaseApplied ? { tripApplied, releaseApplied } : { tripApplied, releaseApplied, releasedRow });
  }

  /** The options of the last loadSubscriptions call. */
  lastLoadOptions: { withoutPushTarget?: boolean } = {};

  loadSubscriptions(opts: { withoutPushTarget?: boolean } = {}): Promise<FollowSet> {
    this.lastLoadOptions = opts;
    return Promise.resolve({
      // As in the database: devices without a push target only in a dry run.
      subscriptions: structuredClone(this.subscriptions.filter((x) => opts.withoutPushTarget === true || x.pushToken !== '')),
      routes: [{ id: ROUTE, name: { ja: '朝便A', en: 'Morning route A' }, shortName: null }],
      followingDevices: this.#deviceTargets(),
    });
  }

  #deviceTargets(): DeviceTarget[] {
    return [...new Map(this.subscriptions.map((x) => [x.deviceId, { deviceId: x.deviceId, target: `${x.pushToken}|${x.language ?? ''}` }])).values()];
  }

  loadDeviceTargets(deviceIds: readonly string[]): Promise<DeviceTarget[]> {
    return Promise.resolve(this.#deviceTargets().filter((d) => deviceIds.includes(d.deviceId)));
  }

  loadNotices(): Promise<FollowNotice[]> {
    return Promise.resolve(structuredClone(this.notices.filter((n) => n.pushedAt === null && n.pushToken !== '').slice(0, NOTICE_PAGE)));
  }

  claimNotice(id: string): Promise<boolean> {
    const n = this.notices.find((x) => x.id === id);
    if (!n || n.pushedAt !== null) return Promise.resolve(false);
    n.pushedAt = new Date();
    return Promise.resolve(true);
  }

  loadPausePushes(): Promise<PausePush[]> {
    return Promise.resolve(structuredClone(this.pausePushes));
  }

  claimPausePush(deviceId: string, operatorId: string): Promise<number | null> {
    const i = this.pausePushes.findIndex((p) => p.deviceId === deviceId && p.operatorId === operatorId);
    if (i === -1) return Promise.resolve(null);
    this.pausePushes.splice(i, 1);
    return Promise.resolve(this.pauseUntilNightS);
  }

  claimDelivery(c: DeliveryClaim): Promise<string | null> {
    if (this.failClaims > 0) {
      this.failClaims--;
      return Promise.reject(new Error('simulated database failure'));
    }
    // As in the database: keyed by trip instance, and by trip and service
    // date (a live alert of a trip instance that runs a timetable trip too).
    const tripKey = (d: DeliveryClaim): string | null => {
      if (d.timetable) return `${d.timetable.tripId}:${d.timetable.serviceDate}`;
      const i = this.rows.instances.find((x) => x.id === d.tripInstanceId);
      return i?.tripId ? `${i.tripId}:${i.serviceDate}` : null;
    };
    const key = tripKey(c);
    // Live alerts once per run of the trip instance (server#9); the trip and service date key has no run.
    const same = (d: DeliveryClaim): boolean => (c.tripInstanceId !== null && d.tripInstanceId === c.tripInstanceId && (d.run ?? 0) === (c.run ?? 0))
      || (key !== null && tripKey(d) === key);
    const exists = this.deliveries.some((d) => d.subscriptionId === c.subscriptionId && same(d)
      && d.stopSequence === c.stopSequence && d.kind === c.kind);
    if (exists) return Promise.resolve(null);
    const id = `delivery-${this.deliveries.length + 1}`;
    this.deliveries.push({ ...c, id, sentAt: null, result: 'pending' });
    return Promise.resolve(id);
  }

  finishDelivery(id: string, sentAt: Date | null, result: string): Promise<void> {
    const d = this.deliveries.find((x) => x.id === id);
    if (d) {
      d.sentAt = sentAt;
      d.result = result;
    }
    return Promise.resolve();
  }

  clearPushToken(deviceId: string, token: string): Promise<void> {
    for (const s of this.subscriptions) {
      if (s.deviceId === deviceId && s.pushToken === token) s.pushToken = '';
    }
    this.subscriptions = this.subscriptions.filter((s) => s.pushToken !== '');
    this.clearedTokens.push(deviceId);
    return Promise.resolve();
  }

  /** Shifts the engine ended, in order. */
  endedShifts: { id: string; at: Date }[] = [];

  loadShifts(): Promise<ShiftRow[]> {
    return Promise.resolve(structuredClone(this.rows.shifts));
  }

  /** Shifts with a phone that ended recently (server#348); the test fills it. */
  endedShiftRows: EndedShiftRow[] = [];

  loadEndedShifts(): Promise<EndedShiftRow[]> {
    return Promise.resolve(structuredClone(this.endedShiftRows));
  }

  /** Buses that shifts have left since (server#420); the test fills it. */
  leftBuses: LeftBusRow[] = [];

  loadLeftBuses(): Promise<LeftBusRow[]> {
    return Promise.resolve(structuredClone(this.leftBuses));
  }

  /** The snapshot rows hold active vehicles only. */
  loadVehicleDevices(): Promise<VehicleDeviceRow[]> {
    return Promise.resolve(this.rows.vehicles.map((v) => ({ id: v.id, deviceId: v.deviceId, signInRequired: v.signInRequired })));
  }

  endShift(shiftId: string, at: Date): Promise<boolean> {
    const before = this.rows.shifts.length;
    const shift = this.rows.shifts.find((s) => s.id === shiftId);
    this.rows.shifts = this.rows.shifts.filter((s) => s.id !== shiftId);
    if (this.rows.shifts.length === before) return Promise.resolve(false);
    this.endedShifts.push({ id: shiftId, at });
    if (shift?.deviceId) {
      const { id, operatorId, vehicleId, deviceId, startedAt } = shift;
      this.endedShiftRows.push({ id, operatorId, vehicleId, deviceId, startedAt, endedAt: at, automatic: true });
    }
    return Promise.resolve(true);
  }

  /** Ends moved by late positions (server#374), in order. */
  movedEnds: { id: string; at: Date }[] = [];

  extendShift(shiftId: string, at: Date): Promise<Date | null> {
    const e = this.endedShiftRows.find((x) => x.id === shiftId);
    if (e?.automatic !== true || at <= e.endedAt) return Promise.resolve(null);
    e.endedAt = at;
    this.movedEnds.push({ id: shiftId, at });
    return Promise.resolve(at);
  }

  /** Late positions kept for the track of a trip that is over (also in recentPositions). */
  latePositions: RecentPositionWrite[] = [];

  keepLatePosition(rp: RecentPositionWrite): Promise<void> {
    if (this.failNext > 0) {
      this.failNext--;
      return Promise.reject(new Error('simulated database failure'));
    }
    const row = rp.tripInstanceId === null ? undefined : this.instance(rp.tripInstanceId);
    if (row?.status === 'completed' && row.vehicleId === rp.vehicleId
      && !this.recentPositions.some((x) => x.vehicleId === rp.vehicleId && x.fixTime.getTime() === rp.fixTime.getTime())) {
      this.recentPositions.push(rp);
      this.latePositions.push(rp);
    }
    return Promise.resolve();
  }

  createTripInstances(): Promise<number> {
    return Promise.resolve(0);
  }

  ping(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  instance(id: string): InstanceRow {
    const row = this.rows.instances.find((i) => i.id === id);
    if (!row) throw new Error(`no trip instance ${id}`);
    return row;
  }

  stopState(tripInstanceId: string, sequence: number): StopState | undefined {
    return this.instance(tripInstanceId).stopEvents.find((e) => e.sequence === sequence)?.state;
  }
}

export interface StopDef {
  sequence: number;
  /** Stop location in metres. */
  at: XY;
  arrivalOffsetS: number;
  departureOffsetS: number;
  /** Leave out to let the cache project the stop onto the shape. */
  distM?: number;
  /** The stop (default `stop-<sequence>`); a loop gives two sequences the same stop. */
  stopId?: string;
}

export interface TripDef {
  id: string;
  serviceDate: string;
  /** "HH:MM" local time. */
  start: string;
  vehicleId?: string | null;
}

export interface RouteDef {
  shape: XY[];
  stops: StopDef[];
  trips: TripDef[];
}

/** A live trip as staff save it (save_live_trip): on the test pattern, with planned stops, or neither. */
export interface LiveTripDef {
  id: string;
  serviceDate: string;
  /** Default: VEHICLE. */
  vehicleId?: string | null;
  /** On the test pattern (no planned stops then). */
  onPattern?: boolean;
  stops?: { sequence: number; at: XY; plannedArrival?: Date | null; plannedDeparture?: Date | null; stopId?: string; anyOrder?: boolean }[];
  title?: I18nText;
  visibleUntil?: Date | null;
  /** When it was saved. Default: the start of the Unix epoch (long before). */
  createdAt?: Date;
  /** trip_instance.not_before (server#121). */
  notBefore?: Date;
  /** trip_instance.planned_start, with onPattern (server#355). */
  plannedStart?: Date;
  routeId?: string | null;
  /** It records the line of a pattern (server#488). */
  recording?: boolean;
}

export function hhmm(s: string): number {
  const [h, m] = s.split(':').map(Number);
  return (h ?? 0) * 3600 + (m ?? 0) * 60;
}

/** Records sent messages; `script` answers the next sends (default: ok). */
export class FakeSender implements PushSender {
  readonly sent: (PushMessage & { at: Date })[] = [];
  readonly attempts: PushMessage[] = [];
  script: SendResult[] = [];
  readonly #clock: Clock;
  constructor(clock: Clock) {
    this.#clock = clock;
  }
  send(msg: PushMessage): Promise<SendResult> {
    this.attempts.push(msg);
    const res = this.script.shift() ?? { ok: true };
    if (res.ok) this.sent.push({ ...msg, at: this.#clock.now() });
    return Promise.resolve(res);
  }
  /** `kind@stop_sequence` of the sent messages, in order. */
  kinds(): string[] {
    return this.sent.map((m) => `${m.payload.data.kind ?? ''}@${m.payload.data.stop_sequence ?? ''}`);
  }
}

/**
 * A follow of the test route's stop `stop-<n>` (scope stop: any trip of
 * the route, which the device can see), with defaults.
 */
export function subscription(id: string, stopNumber: number, opts: Partial<Subscription> = {}): Subscription {
  return {
    id, operatorId: OPERATOR, deviceId: `device-of-${id}`, scope: 'stop', stopId: `stop-${stopNumber}`, tripId: null,
    tripInstanceId: null, stopSequence: null, audienceId: null, liveTripIds: new Set(), routeIds: new Set([ROUTE]), schedule: 'service_days', weekdays: null, onDate: null,
    trigger: 'minutes', triggerValue: 5, notifyPassed: false, mutedUntil: null, createdAtMs: 0,
    pushToken: `fid-${id}`, language: 'en', timezone: TZ, stopName: { ja: `停留所${stopNumber}`, en: `Stop ${stopNumber}` },
    ...opts,
  };
}

/** A follow of the planned stop `sequence` of a live trip. */
export function liveFollow(id: string, tripInstanceId: string, sequence: number, opts: Partial<Subscription> = {}): Subscription {
  return subscription(id, sequence, {
    scope: 'live_trip', stopId: `live-stop-${sequence}`, tripInstanceId, stopSequence: sequence, routeIds: new Set(), ...opts,
  });
}

/** A follow of every live trip of an audience at a stop (server#122): `liveTripIds` as the loader would give them. */
export function audienceFollow(id: string, stopId: string, liveTripIds: string[], opts: Partial<Subscription> = {}): Subscription {
  return subscription(id, 0, {
    scope: 'audience', stopId, audienceId: `audience-of-${id}`, liveTripIds: new Set(liveTripIds), routeIds: new Set(), ...opts,
  });
}

export class Scenario {
  readonly plane = new LocalPlane(ORIGIN);
  /** Course of the generated fixes: the direction of travel (set to null to send none). */
  sendCourse = true;
  readonly shape: Polyline;
  readonly store: MemoryStore;
  readonly clock: FakeClock;
  readonly def: RouteDef;
  readonly thresholds: Thresholds;
  readonly alertConfig: AlertConfig;
  readonly sender: FakeSender;
  /** Waits between send retries the dispatcher asked for (ms). */
  readonly sleeps: number[] = [];
  /** Alert dry run (ALERTS_DRY_RUN): the dispatcher gets no sender. Set by create(). */
  dryRun = false;
  /** What the dispatcher logged. */
  readonly logs: { level: string; msg: string; fields: LogFields }[] = [];
  readonly #log: Logger = {
    debug: (msg, fields = {}) => { this.logs.push({ level: 'debug', msg, fields }); },
    info: (msg, fields = {}) => { this.logs.push({ level: 'info', msg, fields }); },
    warn: (msg, fields = {}) => { this.logs.push({ level: 'warn', msg, fields }); },
    error: (msg, fields = {}) => { this.logs.push({ level: 'error', msg, fields }); },
  };
  alerts: AlertDispatcher;
  engine: Engine;
  /** More observers of the engine (e.g. the live hub); take effect at the next restart(). */
  readonly observers: TripObserver[] = [];
  /** Drive times by road (server#124); take effect at the next restart(). */
  roads: RoadTimes | null = null;

  private constructor(def: RouteDef, thresholds: Thresholds, alertConfig: Partial<AlertConfig>) {
    this.def = def;
    this.thresholds = thresholds;
    this.alertConfig = { ...defaultAlertConfig, staleAfterS: thresholds.staleAfterS, ...alertConfig };
    this.shape = new Polyline(def.shape);
    const ll = (p: XY): [number, number] => {
      const q = this.plane.toLonLat(p);
      return [q.lon, q.lat];
    };
    this.store = new MemoryStore({
      operators: [{ id: OPERATOR, timezone: TZ, shiftEndMarginS: 30 * 60, shiftIdleEndS: 120 * 60 }],
      // Installed trackers (no sign-in): positions as the vehicle's own device.
      vehicles: [
        { id: VEHICLE, operatorId: OPERATOR, deviceId: DEVICE, signInRequired: false, lastFixAt: null, phase: null },
        { id: VEHICLE_2, operatorId: OPERATOR, deviceId: DEVICE_2, signInRequired: false, lastFixAt: null, phase: null },
      ],
      shifts: [],
      shapes: [{ id: 'shape-1', operatorId: OPERATOR, coordinates: def.shape.map(ll), lengthM: this.shape.length }],
      patterns: [{ id: PATTERN, operatorId: OPERATOR, routeId: ROUTE, shapeId: 'shape-1' }],
      patternStops: def.stops.map((s) => {
        const [lon, lat] = ll(s.at);
        return {
          patternId: PATTERN, sequence: s.sequence, stopId: s.stopId ?? `stop-${s.sequence}`, lon, lat, distAlongShape: s.distM ?? null,
          arrivalOffsetS: s.arrivalOffsetS, departureOffsetS: s.departureOffsetS,
        };
      }),
      instances: def.trips.map((t) => ({
        id: t.id, operatorId: OPERATOR, serviceDate: t.serviceDate, kind: 'scheduled' as const, tripId: `trip-${t.id}`, patternId: PATTERN,
        routeId: ROUTE, title: null, visibleUntil: null, createdAt: new Date(0), notBefore: null, plannedStart: null, plannedStops: [],
        startTimeS: hhmm(t.start), vehicleId: null, defaultVehicleId: t.vehicleId === undefined ? VEHICLE : t.vehicleId,
        status: 'planned', startedBy: 'schedule', progressM: 0, progressAt: null, lastConfirmedStopSequence: null,
        offRouteSince: null, startedAt: null, endedAt: null, run: 0,
        stopEvents: def.stops.map((s) => ({ sequence: s.sequence, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: null })),
      })),
    });
    const first = def.trips[0];
    this.clock = new FakeClock(first ? serviceTime(first.serviceDate, 0, TZ) : new Date(0));
    this.sender = new FakeSender(this.clock);
    this.alerts = this.#newDispatcher();
    this.engine = this.#newEngine();
  }

  static async create(
    def: RouteDef,
    thresholds: Partial<Thresholds> = {},
    opts: { subscriptions?: Subscription[]; alerts?: Partial<AlertConfig>; dryRun?: boolean } = {},
  ): Promise<Scenario> {
    const s = new Scenario(def, { ...defaultThresholds, ...thresholds }, opts.alerts ?? {});
    if (opts.dryRun === true) {
      s.dryRun = true;
      s.alerts = s.#newDispatcher();
      s.engine = s.#newEngine();
    }
    s.store.subscriptions = opts.subscriptions ?? [];
    await s.alerts.reloadSubscriptions();
    await s.engine.reload();
    await s.alerts.idle();
    return s;
  }

  #newDispatcher(): AlertDispatcher {
    return new AlertDispatcher({
      store: this.store, sender: this.dryRun ? null : this.sender, clock: this.clock, log: this.#log, config: this.alertConfig,
      atStartStop: (id) => this.engine.atStartStop(id),
      sleep: (ms) => {
        this.sleeps.push(ms);
        return Promise.resolve();
      },
    });
  }

  #newEngine(): Engine {
    return new Engine({ store: this.store, thresholds: this.thresholds, clock: this.clock, log: silentLogger, observers: [this.alerts, ...this.observers], roads: this.roads });
  }

  /** Simulates an engine restart: a new engine (and dispatcher) that only knows what is in the store. */
  async restart(): Promise<void> {
    this.alerts = this.#newDispatcher();
    this.engine = this.#newEngine();
    await this.alerts.reloadSubscriptions();
    await this.engine.reload();
    await this.alerts.idle();
  }

  /** Reloads the cache as the periodic job does (picks up database changes). */
  async reload(): Promise<void> {
    await this.engine.reload();
    await this.alerts.idle();
  }

  /**
   * Adds a live trip to the database (as save_live_trip does: planned, with
   * an `upcoming` stop event per planned stop). Call reload() afterwards.
   */
  addLiveTrip(def: LiveTripDef): void {
    const stops = def.stops ?? [];
    this.store.rows.instances.push({
      id: def.id, operatorId: OPERATOR, serviceDate: def.serviceDate, kind: 'live', tripId: null,
      patternId: def.onPattern ? PATTERN : null, routeId: def.onPattern ? ROUTE : (def.routeId ?? null), startTimeS: null,
      vehicleId: def.vehicleId === undefined ? VEHICLE : def.vehicleId, defaultVehicleId: null, status: 'planned', startedBy: 'driver',
      progressM: 0, progressAt: null, lastConfirmedStopSequence: null, offRouteSince: null, startedAt: null, endedAt: null, run: 0,
      stopEvents: stops.map((p) => ({ sequence: p.sequence, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: null })),
      title: def.title ?? { ja: 'アウェー戦', en: 'Away game' }, visibleUntil: def.visibleUntil ?? null, createdAt: def.createdAt ?? new Date(0),
      notBefore: def.notBefore ?? null, plannedStart: def.plannedStart ?? null, recording: def.recording ?? false,
      plannedStops: stops.map((p) => {
        const ll = this.plane.toLonLat(p.at);
        return { sequence: p.sequence, stopId: p.stopId ?? `live-stop-${p.sequence}`, lon: ll.lon, lat: ll.lat, plannedArrival: p.plannedArrival ?? null, plannedDeparture: p.plannedDeparture ?? null, anyOrder: p.anyOrder ?? false };
      }),
    });
  }

  tripStart(tripId: string): Date {
    const t = this.def.trips.find((x) => x.id === tripId);
    if (!t) throw new Error(`no trip ${tripId}`);
    return serviceTime(t.serviceDate, hhmm(t.start), TZ);
  }

  /**
   * Feeds fixes in order; the clock is set to each fix time plus `latencyS`
   * (default 1 s; more simulates positions arriving late, i.e. stale).
   */
  async feed(fixes: readonly Fix[], opts: { tickEveryS?: number; latencyS?: number } = {}): Promise<PositionOutcome[]> {
    const out: PositionOutcome[] = [];
    let lastTick: Date | null = null;
    for (const f of fixes) {
      this.clock.set(new Date(f.t.getTime() + (opts.latencyS ?? 1) * 1000));
      const ll = this.plane.toLonLat(f.xy);
      out.push(await this.engine.handlePosition({
        deviceId: f.deviceId ?? DEVICE,
        fixTime: f.t,
        lon: ll.lon,
        lat: ll.lat,
        speedKmh: f.speedKmh,
        course: this.sendCourse ? (f.course ?? null) : null,
        accuracyM: 5,
        valid: true,
      }));
      await this.alerts.idle();
      if (opts.tickEveryS !== undefined && (!lastTick || f.t.getTime() - lastTick.getTime() >= opts.tickEveryS * 1000)) {
        await this.engine.tick();
        lastTick = f.t;
      }
    }
    return out;
  }

  /** Advances the clock and runs the periodic tick. */
  async tickAt(t: Date): Promise<void> {
    this.clock.set(t);
    await this.engine.tick();
  }

  state(tripId: string, sequence: number): StopState | undefined {
    return this.store.stopState(tripId, sequence);
  }

  states(tripId: string): Record<number, StopState> {
    return Object.fromEntries(this.store.instance(tripId).stopEvents.map((e) => [e.sequence, e.state]));
  }

  transitions(tripId: string): string[] {
    return this.store.transitions.filter((x) => x.tripInstanceId === tripId).map((x) => `${x.sequence}:${x.state}`);
  }
}

export interface Fix {
  t: Date;
  xy: XY;
  speedKmh: number;
  /** Direction of travel (degrees from north), as a GPS course. */
  course?: number | null;
  deviceId?: string;
}

/**
 * Builds a synthetic track: driving along the shape, dwelling, or driving
 * straight to points off the shape. One fix every `intervalS` seconds.
 */
export class Track {
  readonly fixes: Fix[] = [];
  #t: Date;
  #xy: XY;
  #m: number | null;
  readonly #shape: Polyline;
  readonly #intervalS: number;

  constructor(shape: Polyline, start: Date, opts: { startM?: number; startXY?: XY; intervalS?: number } = {}) {
    this.#shape = shape;
    this.#t = start;
    this.#intervalS = opts.intervalS ?? 5;
    this.#m = opts.startXY ? null : (opts.startM ?? 0);
    this.#xy = opts.startXY ?? shape.pointAt(this.#m ?? 0);
  }

  get time(): Date {
    return this.#t;
  }

  /** One fix. The course is the direction of travel at that moment (given), or the chord from the previous fix. */
  #emit(xy: XY, speedKmh: number, direction?: number): void {
    this.#t = new Date(this.#t.getTime() + this.#intervalS * 1000);
    const dx = xy.x - this.#xy.x;
    const dy = xy.y - this.#xy.y;
    const chord = dx !== 0 || dy !== 0 ? ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360 : null;
    const course = speedKmh > 0 ? (direction ?? chord) : null;
    this.#xy = xy;
    this.fixes.push({ t: this.#t, xy, speedKmh, course });
  }

  /** Drive along the shape to `toM` at a constant speed. Optional `noise(i)` offsets each fix. */
  drive(toM: number, speedKmh: number, noise?: (i: number) => XY): this {
    let m = this.#m ?? this.#shape.nearest(this.#xy)?.m ?? 0;
    const step = (speedKmh / 3.6) * this.#intervalS;
    let i = 0;
    while (m < toM - 1e-6) {
      m = Math.min(toM, m + step);
      const p = this.#shape.pointAt(m);
      const n = noise?.(i++) ?? { x: 0, y: 0 };
      // Like a GPS course: the direction of the street at this point.
      const direction = this.#shape.nearest(p, m - 0.5, m)?.bearing;
      this.#emit({ x: p.x + n.x, y: p.y + n.y }, speedKmh, direction);
    }
    this.#m = m;
    return this;
  }

  /** Stand still for `seconds`. */
  dwell(seconds: number): this {
    const n = Math.max(1, Math.round(seconds / this.#intervalS));
    for (let i = 0; i < n; i++) this.#emit(this.#xy, 0);
    return this;
  }

  /** Drive in a straight line to a point (off the shape). */
  goTo(target: XY, speedKmh: number): this {
    const start = this.#xy;
    const d = distance(start, target);
    const steps = Math.max(1, Math.ceil(d / ((speedKmh / 3.6) * this.#intervalS)));
    for (let i = 1; i <= steps; i++) {
      const f = i / steps;
      this.#emit({ x: start.x + (target.x - start.x) * f, y: start.y + (target.y - start.y) * f }, speedKmh);
    }
    this.#m = null;
    return this;
  }

  /** Jump back onto the shape at `m` (the next fix is there). */
  rejoin(m: number, speedKmh: number): this {
    this.#emit(this.#shape.pointAt(m), speedKmh);
    this.#m = m;
    return this;
  }

  /** No fixes for `seconds`. */
  gap(seconds: number): this {
    this.#t = new Date(this.#t.getTime() + seconds * 1000);
    return this;
  }

  /** Continue at an absolute time (e.g. waiting for a scheduled start). */
  waitUntil(t: Date): this {
    if (t > this.#t) this.#t = t;
    return this;
  }
}
