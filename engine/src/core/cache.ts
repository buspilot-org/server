/**
 * Builds the in-memory cache (engine.md, "Inputs": schedule and devices are
 * read from Supabase into memory) from database rows: shapes projected to
 * metres, pattern stops with their distance along the shape, trip instances
 * with their scheduled times, live trips with their planned stops.
 */
import type { LonLat, XY } from '../geo/plane.ts';
import { LocalPlane, Polyline, distance } from '../geo/plane.ts';
import type { InstanceRow, ShiftRow, SnapshotRows } from '../store/store.ts';
import type { OpenShift } from './shifts.ts';
import { dateInterner } from '../store/intern.ts';
import { serviceDayStart, serviceTime } from './time.ts';
import { anyOrderPlannedEnd, anyOrderStart } from './types.ts';
import type { Itinerary, ItineraryStop, Operator, Pattern, PatternStop, RecentFix, StopProgress, TripInstance, TripProgress, Vehicle } from './types.ts';

/** A stop without dist_along_shape is matched to a pass of the shape within this distance (m)… */
const STOP_MATCH_M = 100;
/** …among the passes at most this much farther than the closest (both sides of a street) (m)… */
const STOP_TIE_M = 15;

/**
 * …the one closest to where the schedule puts the stop: the remaining shape
 * shared out in proportion to the remaining scheduled time.
 */
function projectStop(shape: Polyline, point: XY, fromM: number, timeShare: number): number | null {
  const passes = shape.candidates(point, fromM, shape.length, STOP_MATCH_M);
  if (passes.length === 0) return shape.nearest(point, fromM, shape.length)?.m ?? null;
  const best = Math.min(...passes.map((c) => c.distance));
  const expected = fromM + timeShare * (shape.length - fromM);
  let chosen: number | null = null;
  for (const c of passes) {
    if (c.distance > best + STOP_TIE_M) continue;
    if (chosen === null || Math.abs(c.m - expected) < Math.abs(chosen - expected)) chosen = c.m;
  }
  return chosen;
}

export interface Cache {
  operators: Map<string, Operator>;
  /** Active vehicles, by ID. */
  vehicles: Map<string, Vehicle>;
  /** Open shifts as loaded with the snapshot (the engine reloads them more often). */
  shifts: OpenShift[];
  patterns: Map<string, Pattern>;
  /** As built; the engine keeps the rows on their own and clears this after a load (server#323). */
  instances: Map<string, { instance: TripInstance; row: InstanceRow }>;
  /** Patterns that could not be built (no shape, too few stops); their trips (scheduled or live) are ignored. */
  skippedPatterns: string[];
  /** Pattern stops without dist_along_shape (projected by the engine). */
  stopsWithoutDist: number;
  /**
   * Operators without shapes: their plane is placed around their live trips'
   * planned stops as loaded. A live trip with planned stops of theirs that
   * arrives later through the change log needs a full reload (server#283).
   */
  planeFromStops: Set<string>;
}

/** No recent fixes yet (shared, frozen; server#323). */
const NO_FIXES: readonly RecentFix[] = Object.freeze([]);

export function buildCache(rows: SnapshotRows): Cache {
  const date = dateInterner();
  // One plane per operator, around all its shapes (an operator without
  // shapes: around its live trips' planned stops). Planned stops do not move
  // the plane of an operator with shapes: a far away game must not change
  // how its scheduled trips are matched.
  const pointsByOperator = new Map<string, LonLat[]>();
  const addPoint = (operatorId: string, p: LonLat): void => {
    const list = pointsByOperator.get(operatorId) ?? [];
    list.push(p);
    pointsByOperator.set(operatorId, list);
  };
  for (const s of rows.shapes) {
    for (const [lon, lat] of s.coordinates) addPoint(s.operatorId, { lon, lat });
  }
  const withShapes = new Set(pointsByOperator.keys());
  for (const i of rows.instances) {
    if (withShapes.has(i.operatorId)) continue;
    for (const p of i.plannedStops) addPoint(i.operatorId, { lon: p.lon, lat: p.lat });
  }
  const operators = new Map<string, Operator>();
  for (const o of rows.operators) {
    operators.set(o.id, {
      id: o.id, timezone: o.timezone, plane: LocalPlane.around(pointsByOperator.get(o.id) ?? []),
      shift: { endMarginS: o.shiftEndMarginS, idleEndS: o.shiftIdleEndS },
    });
  }

  const vehicles = new Map<string, Vehicle>();
  for (const v of rows.vehicles) {
    vehicles.set(v.id, { id: v.id, operatorId: v.operatorId, deviceId: v.deviceId, signInRequired: v.signInRequired });
  }

  const shapes = new Map(rows.shapes.map((s) => [s.id, s]));
  const stopsByPattern = new Map<string, typeof rows.patternStops>();
  for (const ps of rows.patternStops) {
    const list = stopsByPattern.get(ps.patternId) ?? [];
    list.push(ps);
    stopsByPattern.set(ps.patternId, list);
  }

  const patterns = new Map<string, Pattern>();
  const skippedPatterns: string[] = [];
  let missingDist = 0;
  for (const p of rows.patterns) {
    const op = operators.get(p.operatorId);
    const shapeRow = p.shapeId === null ? undefined : shapes.get(p.shapeId);
    const stopRows = (stopsByPattern.get(p.id) ?? []).sort((a, b) => a.sequence - b.sequence);
    if (!op || !shapeRow || shapeRow.coordinates.length < 2 || stopRows.length < 2) {
      skippedPatterns.push(p.id);
      continue;
    }
    const shape = new Polyline(
      shapeRow.coordinates.map(([lon, lat]) => op.plane.toXY({ lon, lat })),
      shapeRow.lengthM,
    );
    // Stops without dist_along_shape are projected onto the shape after the
    // previous stop (so a loop's second visit lands on the second pass). Where
    // two passes are about equally close (both directions of a street), the
    // schedule decides; a stop clearly on one side keeps its own pass.
    // Import or route setup should store dist_along_shape; this is a fallback.
    let prevDist = 0;
    let prevOffset = 0;
    const lastOffset = stopRows[stopRows.length - 1]?.arrivalOffsetS ?? 0;
    const stops: PatternStop[] = stopRows.map((r) => {
      const point = op.plane.toXY({ lon: r.lon, lat: r.lat });
      const timeShare = lastOffset > prevOffset ? (r.arrivalOffsetS - prevOffset) / (lastOffset - prevOffset) : 0;
      if (r.distAlongShape === null) missingDist++;
      let distM = r.distAlongShape ?? projectStop(shape, point, prevDist, timeShare) ?? prevDist;
      prevOffset = r.arrivalOffsetS;
      distM = Math.min(Math.max(distM, prevDist), shape.length);
      prevDist = distM;
      return { sequence: r.sequence, stopId: r.stopId, distM, arrivalOffsetS: r.arrivalOffsetS, departureOffsetS: r.departureOffsetS, point };
    });
    patterns.set(p.id, { id: p.id, operatorId: p.operatorId, routeId: p.routeId, shape, line: shapeRow.coordinates, stops });
  }

  const instances = new Map<string, { instance: TripInstance; row: InstanceRow }>();
  for (const r of rows.instances) {
    const op = operators.get(r.operatorId);
    if (!op) continue;
    const instance = r.kind === 'scheduled' ? scheduledInstance(r, op, patterns, date) : liveInstance(r, op, patterns, date);
    if (instance) instances.set(r.id, { row: r, instance });
  }

  const planeFromStops = new Set(rows.operators.map((o) => o.id).filter((id) => !withShapes.has(id)));
  return { operators, vehicles, shifts: rows.shifts.map(openShift), patterns, instances, skippedPatterns, stopsWithoutDist: missingDist, planeFromStops };
}

export function openShift(r: ShiftRow): OpenShift {
  return {
    id: r.id, operatorId: r.operatorId, vehicleId: r.vehicleId, deviceId: r.deviceId, startedAt: r.startedAt, plannedEndAt: r.plannedEndAt,
    receivedAt: r.receivedAt ?? null, vehicleSince: r.vehicleSince ?? null, crewKey: r.crewKey ?? '',
  };
}

/** The trip instance of a row, with the cache's operators and patterns; null if its operator or pattern is not loaded (server#283). */
export function instanceFromRow(cache: Pick<Cache, 'operators' | 'patterns'>, r: InstanceRow): TripInstance | null {
  const op = cache.operators.get(r.operatorId);
  if (!op) return null;
  return r.kind === 'scheduled' ? scheduledInstance(r, op, cache.patterns) : liveInstance(r, op, cache.patterns);
}

/** Equal start and end times share one Date within a load (store/intern.ts); a single trip keeps its own. */
type Dates = <T extends Date | null>(value: T) => T;
const ownDates: Dates = (value) => value;

function scheduledInstance(r: InstanceRow, op: Operator, patterns: ReadonlyMap<string, Pattern>, date: Dates = ownDates): TripInstance | null {
  const pattern = r.patternId === null ? undefined : patterns.get(r.patternId);
  if (!pattern || r.startTimeS === null) return null;
  const startAt = date(serviceTime(r.serviceDate, r.startTimeS, op.timezone));
  return {
    id: r.id, operatorId: r.operatorId, serviceDate: r.serviceDate, kind: 'scheduled', tripId: r.tripId,
    routeId: pattern.routeId, pattern, itinerary: null, title: null, visibleUntil: null,
    startAt, endAt: date(patternEnd(pattern, startAt)), timedStart: true, timedEnd: true, notBefore: null,
  };
}

/**
 * A live trip: on a pattern (followed like a scheduled trip, with a planned
 * start also timed like one, server#355), with planned
 * stops (an itinerary), or neither (position only). Its window (assigner.ts,
 * tripWindow): from the first to the last planned time if it has any, else
 * from when it was saved (not before its service day) to the end of its
 * service day; never before staff's earliest start (not_before).
 */
function liveInstance(r: InstanceRow, op: Operator, patterns: ReadonlyMap<string, Pattern>, date: Dates = ownDates): TripInstance | null {
  let pattern: Pattern | null = null;
  if (r.patternId !== null) {
    pattern = patterns.get(r.patternId) ?? null;
    if (pattern === null) return null;
  }
  const itinerary = pattern === null && r.plannedStops.length > 0 ? buildItinerary(r, op) : null;
  // The first stop's time opens the window, the last stop's closes it; a
  // plan timed only in between (or not at all) uses the day instead.
  const stops = itinerary?.stops ?? [];
  const first = stops[0];
  const last = stops[stops.length - 1];
  let firstTime = first?.plannedDeparture ?? first?.plannedArrival ?? null;
  let lastTime = last?.plannedArrival ?? last?.plannedDeparture ?? null;
  // Stops in any order: which one is served last is not known, so the latest of their times.
  if (itinerary?.anyOrderFrom !== undefined) lastTime = anyOrderPlannedEnd(stops.slice(itinerary.anyOrderFrom));
  if (pattern !== null && r.plannedStart !== null) {
    firstTime = r.plannedStart;
    lastTime = patternEnd(pattern, r.plannedStart);
  }
  const dayStart = serviceDayStart(r.serviceDate, op.timezone);
  // Without a first planned time: from when it was saved, not before its
  // day nor staff's earliest start (server#121).
  const startAt = date(firstTime ?? new Date(Math.max(dayStart.getTime(), r.createdAt.getTime(), r.notBefore?.getTime() ?? 0)));
  const endAt = date(lastTime ?? serviceTime(r.serviceDate, 24 * 3600, op.timezone));
  return {
    id: r.id, operatorId: r.operatorId, serviceDate: r.serviceDate, kind: 'live', tripId: null,
    routeId: pattern?.routeId ?? r.routeId, pattern, itinerary, title: r.title, visibleUntil: r.visibleUntil,
    startAt, endAt, timedStart: firstTime !== null, timedEnd: lastTime !== null, notBefore: r.notBefore,
    recording: r.recording === true,
  };
}

/** The arrival at the pattern's last stop of a trip that starts at `start`. */
function patternEnd(pattern: Pattern, start: Date): Date {
  return new Date(start.getTime() + (pattern.stops[pattern.stops.length - 1]?.arrivalOffsetS ?? 0) * 1000);
}

function buildItinerary(r: InstanceRow, op: Operator): Itinerary {
  let distM = 0;
  let prev: XY | null = null;
  const planned = [...r.plannedStops].sort((a, b) => a.sequence - b.sequence);
  const anyOrderFrom = anyOrderStart(planned);
  const stops: ItineraryStop[] = planned.map((p) => {
    const point = op.plane.toXY({ lon: p.lon, lat: p.lat });
    if (prev !== null) distM += distance(prev, point);
    prev = point;
    return { sequence: p.sequence, stopId: p.stopId, point, lon: p.lon, lat: p.lat, plannedArrival: p.plannedArrival, plannedDeparture: p.plannedDeparture, distM };
  });
  return anyOrderFrom === undefined ? { stops } : { stops, anyOrderFrom };
}

/** The stops of a trip instance in order (pattern or planned stops; none for a position-only live trip). */
export function tripStops(inst: TripInstance): readonly { sequence: number; stopId?: string }[] {
  return inst.pattern?.stops ?? inst.itinerary?.stops ?? [];
}

/** The stop sequences of a trip instance in order (pattern or planned stops; none for a position-only live trip). */
export function stopSequences(inst: TripInstance): number[] {
  if (inst.pattern) return inst.pattern.stops.map((s) => s.sequence);
  return inst.itinerary?.stops.map((s) => s.sequence) ?? [];
}

/**
 * A stop nothing has happened at yet, one per sequence number, shared by
 * every trip (server#318: a planned trip's stops were most of the Engine's
 * memory). Stop states are replaced, never changed in place; frozen, so a
 * change in place would throw.
 */
const blankStops = new Map<number, StopProgress>();
function blankStop(sequence: number): StopProgress {
  let stop = blankStops.get(sequence);
  if (!stop) {
    stop = Object.freeze({ sequence, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: null });
    blankStops.set(sequence, stop);
  }
  return stop;
}

/**
 * Shared by every trip on a pattern that has not started (server#323): its
 * blank stops, and the whole progress of a scheduled trip whose row is still
 * as created. Most trips in the cache are such trips. Progress is replaced,
 * never changed in place (frozen: a change in place would throw).
 */
const blankByPattern = new WeakMap<Pattern, { stops: readonly StopProgress[]; progress: TripProgress | null }>();
function patternBlanks(pattern: Pattern): { stops: readonly StopProgress[]; progress: TripProgress | null } {
  let b = blankByPattern.get(pattern);
  if (!b) {
    b = { stops: Object.freeze(pattern.stops.map((s) => blankStop(s.sequence))), progress: null };
    blankByPattern.set(pattern, b);
  }
  return b;
}

/** A row still as created: planned, started by the schedule, no vehicle, no run, no progress, no stop events. */
function untouched(row: InstanceRow): boolean {
  return row.status === 'planned' && row.vehicleId === null && row.startedBy === 'schedule' && row.startedAt === null && row.endedAt === null
    && row.progressM === 0 && row.progressAt === null && row.lastConfirmedStopSequence === null && row.offRouteSince === null
    && row.run === 0 && row.stopEvents.length === 0;
}

/** Trip progress as stored in the database (after a restart or for a new instance). */
export function progressFromRow(row: InstanceRow, instance: TripInstance): TripProgress {
  const pattern = instance.pattern;
  if (pattern !== null && instance.itinerary === null && untouched(row)) {
    const b = patternBlanks(pattern);
    b.progress ??= Object.freeze(buildProgress(row, instance, b.stops));
    return b.progress;
  }
  const stops = pattern !== null && row.stopEvents.length === 0 ? patternBlanks(pattern).stops : null;
  return buildProgress(row, instance, stops);
}

function buildProgress(row: InstanceRow, instance: TripInstance, blank: readonly StopProgress[] | null): TripProgress {
  const bySeq = new Map(row.stopEvents.map((e) => [e.sequence, e]));
  const sequences = stopSequences(instance);
  const lastSeq = sequences[sequences.length - 1];
  const lastEvent = lastSeq === undefined ? undefined : bySeq.get(lastSeq);
  return {
    status: row.status,
    vehicleId: row.vehicleId,
    startedBy: row.startedBy,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    progressM: row.progressM,
    progressAt: row.progressAt,
    lastFixAt: row.progressAt,
    lastFixXY: null,
    // Shared until the first fix: recent fixes are replaced, never added to.
    recentFixes: NO_FIXES,
    lastConfirmedStopSequence: row.lastConfirmedStopSequence,
    awaySince: row.offRouteSince,
    offRouteSince: row.offRouteSince,
    pendingJump: null,
    reachedFinalStop: instance.pattern !== null && lastEvent?.state === 'arrived',
    reachedFinalStopAt: instance.pattern !== null && lastEvent?.state === 'arrived' ? lastEvent.arrivedAt : null,
    run: row.run,
    finalLeaveCount: 0,
    // Stop events are created with the trip instance (scheduled trips,
    // planned stops); fall back to `upcoming` for any that are missing (a
    // live trip on a pattern: the engine creates them when it starts).
    stops: blank ?? sequences.map((sequence) => {
      const e = bySeq.get(sequence);
      if (!e) return blankStop(sequence);
      return {
        sequence,
        state: e.state,
        arrivedAt: e.arrivedAt,
        departedAt: e.departedAt,
        passedAt: e.passedAt,
        eta: e.eta,
      };
    }),
    itinerary: instance.itinerary === null ? null : { touchedSeq: null, touchedAt: null, dwell: null },
  };
}

/**
 * After a reload of a trip whose stops changed (staff edited a live trip's
 * planned stops): keeps the memory state of stops still planned at the same
 * place, takes the database's state for new or moved ones and drops
 * removed ones. A stop inserted before the one the bus has reached is
 * closed by the matcher with the next arrival or departure (itinerary.ts).
 */
export function alignStops(progress: TripProgress, row: InstanceRow, instance: TripInstance, before: TripInstance): TripProgress {
  const sequences = stopSequences(instance);
  // Compared by location, not plane coordinates: the plane of an operator
  // without shapes moves with the planned stops in the snapshot.
  const stopOf = (inst: TripInstance, q: number): { lon: number; lat: number } | undefined => inst.itinerary?.stops.find((s) => s.sequence === q);
  const moved = (q: number): boolean => {
    const a = stopOf(before, q);
    const b = stopOf(instance, q);
    return a !== undefined && b !== undefined && (Math.abs(a.lon - b.lon) > 1e-5 || Math.abs(a.lat - b.lat) > 1e-5);
  };
  const same = sequences.length === progress.stops.length && sequences.every((q, i) => progress.stops[i]?.sequence === q && !moved(q));
  if (same && (instance.itinerary === null) === (progress.itinerary === null)) return progress;
  const fromRow = progressFromRow(row, instance);
  const mem = new Map(progress.stops.map((s) => [s.sequence, s]));
  const stops = fromRow.stops.map((s) => (moved(s.sequence) ? s : mem.get(s.sequence) ?? s));
  const keep = (q: number | null | undefined): q is number => q !== null && q !== undefined && sequences.includes(q) && !moved(q);
  const it = progress.itinerary;
  const itinerary = instance.itinerary === null ? null : {
    touchedSeq: keep(it?.touchedSeq) ? it.touchedSeq : null,
    touchedAt: keep(it?.touchedSeq) ? it.touchedAt : null,
    dwell: keep(it?.dwell?.sequence) ? it.dwell : null,
  };
  return { ...progress, stops, itinerary };
}
