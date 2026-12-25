/**
 * The JSON the live API returns (format version 1, documented in the
 * README, "Live API"). Built from memory on every request: the directory
 * (names, schedule, access), the engine's trip state and the latest vehicle
 * fixes.
 *
 * Privacy rules (engine.md "Live API", privacy-and-access.md):
 * - nothing the viewer may not see: routes, trips and stops by the same
 *   rules as the database's RLS (access.ts);
 * - the bus position only at map level, only while the trip is active, the
 *   bus on route and its position fresh, and only from the trip the engine
 *   linked the fix to;
 * - before departure only that the bus is at the trip's first stop (the
 *   stop, never coordinates), inside the trip window (privacy windows);
 * - stop locations only where public.stop_location would return them;
 * - never history: only the current state and the times of today's stop
 *   events.
 */
import { anyOrderPlannedEnd } from '../core/types.ts';
import { addDays } from '../alerts/timetable.ts';
import type { I18nText } from '../alerts/types.ts';
import type { AtStartStop } from '../core/engine.ts';
import { localDate, serviceTime } from '../core/time.ts';
import type { StopState, TripRuntime, TripStatus } from '../core/types.ts';
import type { StopEventRow } from '../store/store.ts';
import type { Directory, PlannedVisit } from './directory.ts';
import type { PublisherSource } from './publisher-views.ts';
import type { NoticeView } from '../publisher-rt/notices.ts';
import { publisherArrivals, publisherTripNear, publisherTripView } from './publisher-views.ts';
import type { Attribution, Level, LiveInstanceRow, LiveRouteRow, LiveStopRow, VehicleFix } from './types.ts';

export const FORMAT_VERSION = 1;

/** At most this many visits in a stop view. */
export const MAX_STOP_VISITS = 50;

export interface Viewer {
  /** auth.uid() of a signed-in user; null for visitors (public endpoints). */
  uid: string | null;
  /**
   * false: the viewer's follows are not read (route views, server#311): a
   * stop gets no location just because the viewer follows it, and the
   * audience-follow branch of stop access is left out. The follower gets
   * those locations from the `me` topic. Default true.
   */
  follows?: boolean;
}

/**
 * Which part of a route view (server#311):
 * - `all`: every trip of the day, stops only for those around now (server#298);
 * - `live`: only the trips around now, with their stops: what streams and
 *   route channels carry;
 * - `day`: every trip of the day without stops and without the fields that
 *   change by the second (DayTripView), over HTTP, to join with `live`.
 */
export type RoutePart = 'all' | 'live' | 'day';

export const ROUTE_PARTS: readonly RoutePart[] = ['all', 'live', 'day'];

export interface ViewContext {
  dir: Directory;
  /** The engine's state of a scheduled trip it follows. */
  runtime(tripInstanceId: string): TripRuntime | undefined;
  /** The latest processed fix of a vehicle. */
  fix(vehicleId: string): VehicleFix | undefined;
  /** The vehicle waiting at a planned trip's first stop, fresh (Engine.atStartStop). */
  atStartStop(tripInstanceId: string): AtStartStop | undefined;
  /** Riders get no live data of the vehicle: two shifts share it, or what is known arrived late (Engine.withheld). */
  withheld?(vehicleId: string): boolean;
  /** An Office pattern's shape as [lon, lat] pairs (Engine.patternLine, server#263). */
  patternLine?(patternId: string): readonly (readonly [number, number])[] | undefined;
  /** False until the engine has loaded its timetables: no line is known yet (503, not 404). */
  linesLoaded?(): boolean;
  /** Publishers' live data for imported routes (server#47); undefined: off. */
  publisher?: PublisherSource;
  now: Date;
  staleAfterS: number;
  /**
   * Route views list only trips around now (server#298): planned trips
   * starting within this time, trips ended this long ago. Undefined: the
   * whole service day.
   */
  routeWindowS?: number;
}

export type AccessName = 'eta' | 'map';

export interface RouteRef {
  id: string;
  /** Imported routes only: stable id `<feed key>:<GTFS id>` (server#171). */
  ref?: string;
  slug: string | null;
  name: I18nText;
  shortName: string | null;
  color: string | null;
  textColor: string | null;
}

export interface OperatorRef {
  id: string;
  /** Imported operators only: the feed's stable key (server#171). */
  feedKey?: string;
  slug: string;
  name: I18nText;
  /** Imported operators only: publisher, licence, "as of" (server#46). Riders must see it with the data. */
  attribution?: Attribution;
}

export interface StopRef {
  id: string;
  /** Imported stops only: stable id `<feed key>:<GTFS id>` (server#171). */
  ref?: string;
  slug: string | null;
  name: I18nText;
  /** [lon, lat], only if the viewer may see this stop on a map. */
  location: [number, number] | null;
}

export interface StopVisitView {
  sequence: number;
  /** null: the viewer may see the trip's stop times but not this stop (as RLS: stop_event without stop). */
  stop: StopRef | null;
  state: StopState;
  /** From the schedule (scheduled trips) or the plan (live trips). */
  scheduledArrival: string | null;
  scheduledDeparture: string | null;
  /** Expected arrival while the bus has not reached the stop and the trip is active. */
  eta: string | null;
  arrivedAt: string | null;
  departedAt: string | null;
  passedAt: string | null;
  /** Only with a publisher's live data (server#47): the bus does not stop here today. */
  skipped?: true;
  /**
   * Only on the last stops of a live trip that the bus serves in any order
   * (server#120). `scheduledArrival` is then only where the stop stands in
   * the plan, and `eta` is null until the bus is on its way to it.
   */
  anyOrder?: true;
}

export interface VehicleView {
  lon: number;
  lat: number;
  /** Degrees clockwise from north, or null. */
  heading: number | null;
  speedKmh: number;
  accuracyM: number | null;
  recordedAt: string;
}

export interface TripView {
  id: string;
  kind: 'scheduled' | 'live';
  status: TripStatus;
  serviceDate: string;
  routeId: string | null;
  /**
   * The timetable's trip (as in the catalog and the area files), so a client
   * finds the live state of a bus it knows from there (server#113). Null for
   * live trips, and where the viewer may not see the pattern.
   */
  tripId: string | null;
  access: AccessName;
  /** Headsign (scheduled trips) or title (live trips). */
  headsign: I18nText | null;
  scheduledStart: string | null;
  scheduledEnd: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** The engine follows this trip (scheduled trips today; live trips later): stop states, ETAs and position are live. */
  tracked: boolean;
  /** Active and more than `staleAfterS` without a position: ETAs are uncertain, no position. */
  stale: boolean;
  /** Time of the vehicle's latest position (active tracked trips), without the position itself. */
  lastSeenAt: string | null;
  /** Active and off route: no position, ETAs held. */
  offRoute: boolean;
  /** ETA − scheduled arrival at the next stop (s), active trips only. */
  delayS: number | null;
  /** Map level, active, on route and fresh only; otherwise null. */
  vehicle: VehicleView | null;
  /**
   * Planned trips only: the bus is at the trip's first stop (`sequence`, see
   * `stops`) since `since`, inside the trip window. No coordinates; every
   * access level.
   */
  atStartStop: { sequence: number; since: string } | null;
  stops: StopVisitView[];
}

/**
 * A trip in a route view: its stops are left out for trips outside the
 * window around now (server#298); their status and times are there, the
 * stops come from the catalog.
 */
export type RouteTripView = Omit<TripView, 'stops'> & { stops?: StopVisitView[] };

/**
 * A trip in the day list of a route (server#311): what changes only when
 * the trip's status does. Stops, position, ETAs and delay are in the `live`
 * part, for the trips around now.
 */
export type DayTripView = Pick<TripView, 'id' | 'kind' | 'status' | 'serviceDate' | 'routeId' | 'tripId' | 'access' | 'headsign'
  | 'scheduledStart' | 'scheduledEnd' | 'startedAt' | 'endedAt' | 'tracked'>;

export interface RouteView {
  v: number;
  generatedAt: string;
  /** Only for the `live` part (server#311); the whole view has none. */
  part?: 'live';
  operator: OperatorRef;
  route: RouteRef;
  access: AccessName;
  /**
   * Today's trips (operator time zone) and active ones, by start; stops only
   * around now (server#298). `live`: only the trips around now.
   */
  trips: RouteTripView[];
  /** Imported routes only: the publisher's own notices that count now (server#91); left out without one, and in the `day` part. */
  notices?: NoticeView[];
}

/** The `day` part of a route view (server#311): every trip of the day, as DayTripView. */
export type DayRouteView = Omit<RouteView, 'part' | 'trips' | 'notices'> & { part: 'day'; trips: DayTripView[] };

export interface TripOnlyView {
  v: number;
  generatedAt: string;
  operator: OperatorRef;
  route: RouteRef | null;
  trip: TripView;
}

export interface StopArrivalView {
  tripInstanceId: string;
  /** As TripView.tripId; only runs of imported trips with their publisher's live data (server#47). */
  tripId?: string;
  kind: 'scheduled' | 'live';
  tripStatus: TripStatus;
  routeId: string | null;
  headsign: I18nText | null;
  sequence: number;
  state: StopState;
  scheduledArrival: string | null;
  scheduledDeparture: string | null;
  eta: string | null;
  arrivedAt: string | null;
  departedAt: string | null;
  passedAt: string | null;
  /** As StopVisitView.anyOrder. */
  anyOrder?: true;
  /** As StopVisitView.skipped. */
  skipped?: true;
  tracked: boolean;
  stale: boolean;
  offRoute: boolean;
  delayS: number | null;
  /** Planned trip, this visit is its first stop and the bus is there now (TripView.atStartStop). */
  atStartStop: boolean;
}

export interface StopView {
  v: number;
  generatedAt: string;
  operator: OperatorRef;
  stop: StopRef;
  /** Routes of the visits below. */
  routes: RouteRef[];
  /** Today's visits of trips the viewer may see (a loop visits twice), by time; at most MAX_STOP_VISITS. */
  arrivals: StopArrivalView[];
  /** As RouteView.notices, about the routes at this stop that the viewer may see. */
  notices?: NoticeView[];
}

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);
export const round = (x: number, digits: number): number => {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
};

function accessName(level: Level): AccessName {
  return level >= 2 ? 'map' : 'eta';
}

function operatorRef(ctx: ViewContext, operatorId: string): OperatorRef | null {
  const o = ctx.dir.operators.get(operatorId);
  if (!o) return null;
  const out: OperatorRef = { id: o.id, slug: o.slug, name: o.name };
  if (o.feedKey !== undefined) out.feedKey = o.feedKey;
  if (o.attribution) out.attribution = o.attribution;
  return out;
}

export function routeRef(r: LiveRouteRow): RouteRef {
  const out: RouteRef = { id: r.id, slug: r.slug, name: r.name, shortName: r.shortName, color: r.color, textColor: r.textColor };
  if (r.ref !== undefined) out.ref = r.ref;
  return out;
}

/**
 * The stop as the viewer may see it: null if RLS hides the stop row itself
 * (stop_access 0: e.g. a live trip on a pattern the viewer's route access
 * does not cover), the location only where stop_location shows it.
 */
function stopRef(ctx: ViewContext, viewer: Viewer, stop: LiveStopRow, cache?: Map<string, StopRef | null>): StopRef | null {
  const cached = cache?.get(stop.id);
  if (cached !== undefined) return cached;
  let ref: StopRef | null = null;
  const follows = viewer.follows !== false;
  if (ctx.dir.access.stopAccess(viewer.uid, stop.id, ctx.now, follows) >= 1) {
    const visible = ctx.dir.access.stopLocationVisible(viewer.uid, stop.id, ctx.now, follows);
    ref = { id: stop.id, slug: stop.slug, name: stop.name, location: visible ? [round(stop.lon, 6), round(stop.lat, 6)] : null };
    if (stop.ref !== undefined) ref.ref = stop.ref;
  }
  cache?.set(stop.id, ref);
  return ref;
}

/** The trip's status: the engine's, unless the database already ended it (cancelled by staff). */
export function statusOf(ctx: ViewContext, i: LiveInstanceRow): TripStatus {
  const rt = ctx.runtime(i.id)?.progress.status;
  if (rt === undefined || i.status === 'cancelled' || i.status === 'completed') return i.status;
  return rt;
}

/** A trip on a later service date (operator time zone). */
export function isFuture(ctx: ViewContext, i: LiveInstanceRow): boolean {
  const tz = ctx.dir.operators.get(i.operatorId)?.timezone ?? 'Asia/Tokyo';
  return i.serviceDate > localDate(ctx.now, tz);
}

/** How long after its planned end a trip of yesterday's service day is still shown (ms): a late bus may still start. */
const YESTERDAY_LATE_MS = 30 * 60_000;

/**
 * Today's trips (operator-local service date), active ones, and those of
 * yesterday's service day still to come or cancelled until they would be
 * over: a trip at 25:00 stays after midnight (server#373).
 */
export function isCurrent(ctx: ViewContext, i: LiveInstanceRow, status: TripStatus): boolean {
  if (status === 'active') return true;
  const tz = ctx.dir.operators.get(i.operatorId)?.timezone ?? 'Asia/Tokyo';
  const today = localDate(ctx.now, tz);
  if (i.serviceDate === today) return true;
  if ((status !== 'planned' && status !== 'cancelled') || i.serviceDate !== addDays(today, -1)) return false;
  const end = plannedEnd(ctx, i, tz);
  return end !== null && ctx.now.getTime() <= end + YESTERDAY_LATE_MS;
}

/** The latest planned time of the trip (ms), if it has any. */
function plannedEnd(ctx: ViewContext, i: LiveInstanceRow, tz: string): number | null {
  const trip = i.tripId === null ? undefined : ctx.dir.trip(i.tripId);
  const start = trip ? serviceTime(i.serviceDate, trip.startTimeS, tz) : i.plannedStart;
  const visits = ctx.dir.visits(i);
  for (let n = visits.length - 1; n >= 0; n--) {
    const v = visits[n];
    const offset = v?.arrivalOffsetS ?? v?.departureOffsetS ?? null;
    if (start !== null && offset !== null) return start.getTime() + offset * 1000;
    const at = v?.plannedArrival ?? v?.plannedDeparture;
    if (at) return (v?.anyOrder ? anyOrderPlannedEnd(visits.filter((x) => x.anyOrder)) ?? at : at).getTime();
  }
  return start?.getTime() ?? null;
}

interface TripState {
  status: TripStatus;
  startedAt: Date | null;
  endedAt: Date | null;
  offRoute: boolean;
  tracked: boolean;
  stale: boolean;
  lastSeenAt: Date | null;
  events: Map<number, StopEventRow>;
  scheduledStart: Date | null;
  timeOf(v: PlannedVisit, which: 'arrival' | 'departure'): Date | null;
  fix: VehicleFix | null;
}

/** Merges the database row with the engine's live state of the trip. */
function tripState(ctx: ViewContext, i: LiveInstanceRow): TripState {
  const rt = ctx.runtime(i.id);
  const tz = ctx.dir.operators.get(i.operatorId)?.timezone ?? 'Asia/Tokyo';
  const trip = i.tripId === null ? undefined : ctx.dir.trip(i.tripId);
  const scheduledStart = trip ? serviceTime(i.serviceDate, trip.startTimeS, tz) : i.plannedStart;
  const timeOf = (v: PlannedVisit, which: 'arrival' | 'departure'): Date | null => {
    const offset = which === 'arrival' ? v.arrivalOffsetS : v.departureOffsetS;
    if (scheduledStart !== null && offset !== null) return new Date(scheduledStart.getTime() + offset * 1000);
    return which === 'arrival' ? v.plannedArrival : v.plannedDeparture;
  };
  if (!rt) {
    return {
      status: i.status, startedAt: i.startedAt, endedAt: i.endedAt, offRoute: i.status === 'active' && i.offRouteSince !== null,
      tracked: false, stale: false, lastSeenAt: null,
      events: new Map(i.stopEvents.map((e) => [e.sequence, e])), scheduledStart, timeOf, fix: null,
    };
  }
  const p = rt.progress;
  const status = statusOf(ctx, i);
  const active = status === 'active';
  const withheld = active && p.vehicleId !== null && ctx.withheld?.(p.vehicleId) === true;
  const fix = active && !withheld && p.vehicleId !== null ? ctx.fix(p.vehicleId) ?? null : null;
  let lastSeen = p.lastFixAt;
  if (fix && (!lastSeen || fix.at > lastSeen)) lastSeen = fix.at;
  const stale = withheld || active && (lastSeen === null || (ctx.now.getTime() - lastSeen.getTime()) / 1000 > ctx.staleAfterS);
  return {
    status, startedAt: p.startedAt, endedAt: p.endedAt ?? i.endedAt, offRoute: active && p.offRouteSince !== null,
    tracked: true, stale, lastSeenAt: active && !withheld ? lastSeen : null,
    events: new Map(p.stops.map((s) => [s.sequence, withheld ? { ...s, eta: null } : s])), scheduledStart, timeOf, fix,
  };
}

interface Visit {
  v: PlannedVisit;
  state: StopState;
  scheduledArrival: Date | null;
  scheduledDeparture: Date | null;
  eta: Date | null;
  arrivedAt: Date | null;
  departedAt: Date | null;
  passedAt: Date | null;
}

function visitsOf(ctx: ViewContext, i: LiveInstanceRow, st: TripState): Visit[] {
  return ctx.dir.visits(i).map((v) => {
    const e = st.events.get(v.sequence);
    const state = e?.state ?? 'upcoming';
    const ahead = state === 'upcoming' || state === 'approaching';
    return {
      v,
      state,
      scheduledArrival: st.timeOf(v, 'arrival'),
      scheduledDeparture: st.timeOf(v, 'departure'),
      eta: st.status === 'active' && ahead ? e?.eta ?? null : null,
      arrivedAt: e?.arrivedAt ?? null,
      departedAt: e?.departedAt ?? null,
      passedAt: e?.passedAt ?? null,
    };
  });
}

/** The latest planned time of the stops in any order: none is late before it. */
function anyOrderEnd(visits: Visit[]): Date | null {
  return anyOrderPlannedEnd(visits.flatMap((x) => (x.v.anyOrder ? x.v : [])));
}

function delayOf(st: TripState, visits: Visit[]): number | null {
  if (st.status !== 'active') return null;
  const next = visits.find((x) => (x.state === 'upcoming' || x.state === 'approaching') && x.eta !== null && x.scheduledArrival !== null);
  if (!next?.eta || !next.scheduledArrival) return null;
  const planned = (next.v.anyOrder ? anyOrderEnd(visits) : null) ?? next.scheduledArrival;
  return Math.round((next.eta.getTime() - planned.getTime()) / 1000);
}

/** The bus at a planned trip's first stop, if the trip and the vehicle the database has for it agree. */
function atStartOf(ctx: ViewContext, i: LiveInstanceRow, st: TripState): AtStartStop | null {
  if (st.status !== 'planned' || !st.tracked) return null;
  const a = ctx.atStartStop(i.id);
  if (!a || (i.vehicleId !== null && i.vehicleId !== a.vehicleId)) return null;
  return a;
}

function headsignOf(ctx: ViewContext, i: LiveInstanceRow): I18nText | null {
  if (i.kind === 'live') return i.title;
  return i.tripId === null ? null : ctx.dir.trip(i.tripId)?.headsign ?? null;
}

/** A trip as the viewer may see it; null if not at all. `withStops` false: `stops` stays empty (route views, server#298). */
export function tripView(
  ctx: ViewContext, viewer: Viewer, i: LiveInstanceRow, stopRefs = new Map<string, StopRef | null>(), withStops = true,
): TripView | null {
  const level = ctx.dir.access.tripAccess(viewer.uid, i.id, ctx.now);
  if (level === 0) return null;
  return tripViewAt(ctx, i, {
    level, withStops,
    // A viewer who reaches a live trip only through its own audiences, on a
    // pattern of a route they cannot see, gets no pattern stops at all (RLS:
    // pattern_stop is hidden), only the times and states.
    patternHidden: i.patternId !== null && ctx.dir.access.patternAccess(viewer.uid, i.patternId) === 0,
    stopRef: (stop) => stopRef(ctx, viewer, stop, stopRefs),
  });
}

/** What a caller may see of a trip, already decided. */
export interface TripSight {
  level: Exclude<Level, 0>;
  /** The trip's stops stay unnamed (`stop` null), and its `tripId` too. */
  patternHidden: boolean;
  /** Not called with `patternHidden`. */
  stopRef: (stop: LiveStopRow) => StopRef | null;
  withStops: boolean;
}

/**
 * The trip for a caller whose access is decided elsewhere: tripView, and the
 * public API (api/trips.ts), whose keys have no user. The rules about the
 * position (running, on route, fresh, linked to this trip) are here, so they
 * hold for both.
 */
export function tripViewAt(ctx: ViewContext, i: LiveInstanceRow, { level, patternHidden, stopRef: refOf, withStops }: TripSight): TripView {
  const st = tripState(ctx, i);
  const visits = visitsOf(ctx, i, st);
  const last = visits[visits.length - 1];
  const fix = st.fix;
  // The fix must be linked to this trip by the engine, and come from the
  // vehicle the database says runs it (a reassignment by staff wins at once).
  const showVehicle = level >= 2 && st.status === 'active' && st.tracked && !st.offRoute && !st.stale
    && fix !== null && fix.tripInstanceId === i.id && i.vehicleId === fix.vehicleId;
  const atStart = atStartOf(ctx, i, st);
  const stops: StopVisitView[] = [];
  for (const x of withStops ? visits : []) {
    const stop = ctx.dir.stop(x.v.stopId);
    if (!stop) continue;
    stops.push({
      sequence: x.v.sequence,
      stop: patternHidden ? null : refOf(stop),
      state: x.state,
      scheduledArrival: iso(x.scheduledArrival),
      scheduledDeparture: iso(x.scheduledDeparture),
      eta: iso(x.eta),
      arrivedAt: iso(x.arrivedAt),
      departedAt: iso(x.departedAt),
      passedAt: iso(x.passedAt),
      ...(x.v.anyOrder ? { anyOrder: true as const } : {}),
    });
  }
  return {
    id: i.id,
    kind: i.kind,
    status: st.status,
    serviceDate: i.serviceDate,
    routeId: i.routeId,
    tripId: patternHidden ? null : i.tripId,
    access: accessName(level),
    headsign: headsignOf(ctx, i),
    scheduledStart: iso(st.scheduledStart ?? visits[0]?.scheduledArrival ?? null),
    scheduledEnd: iso(last?.v.anyOrder ? anyOrderEnd(visits) : last?.scheduledArrival ?? null),
    startedAt: iso(st.startedAt),
    endedAt: iso(st.endedAt),
    tracked: st.tracked,
    stale: st.stale,
    lastSeenAt: iso(st.lastSeenAt),
    offRoute: st.offRoute,
    delayS: delayOf(st, visits),
    vehicle: showVehicle ? {
      lon: round(fix.lon, 6),
      lat: round(fix.lat, 6),
      heading: fix.heading === null ? null : Math.round(fix.heading),
      speedKmh: round(fix.speedKmh, 1),
      accuracyM: fix.accuracyM === null ? null : Math.round(fix.accuracyM),
      recordedAt: fix.at.toISOString(),
    } : null,
    atStartStop: atStart ? { sequence: atStart.sequence, since: atStart.since.toISOString() } : null,
    stops,
  };
}

function startKey(t: RouteTripView): string {
  return t.scheduledStart ?? t.startedAt ?? t.serviceDate;
}

/**
 * Whether a route view gives the trip with its stops (server#298). Every
 * trip of the day is listed (status, times: the website's next bus, the
 * apps' cancellations), but the stops, most of the size, only for trips
 * around now: running ones, planned ones starting within the window or with
 * the bus at the first stop, and those that ended or were cancelled within
 * it. The apps have the other trips' stops from the catalog.
 */
function inRouteWindow(ctx: ViewContext, i: LiveInstanceRow, status: TripStatus): boolean {
  const windowS = ctx.routeWindowS;
  if (windowS === undefined || status === 'active') return true;
  const now = ctx.now.getTime();
  const st = tripState(ctx, i);
  const visits = ctx.dir.visits(i);
  const first = visits[0];
  const last = visits[visits.length - 1];
  const start = st.scheduledStart ?? (first ? st.timeOf(first, 'departure') ?? st.timeOf(first, 'arrival') : null);
  const plannedEnd = last ? st.timeOf(last, 'arrival') : null;
  // The later of the planned end and when it ended (cancelled early: ended_at is the cancellation).
  const end = st.endedAt !== null && plannedEnd !== null ? (st.endedAt > plannedEnd ? st.endedAt : plannedEnd) : st.endedAt ?? plannedEnd;
  // Without times (a live trip still being set up): listed, as before.
  const from = start ?? end;
  const to = end ?? start;
  if (from === null || to === null) return true;
  const startMs = from.getTime();
  const endMs = to.getTime();
  if (status === 'planned') {
    if (atStartOf(ctx, i, st) !== null) return true;
    return startMs <= now + windowS * 1000 && endMs >= now - windowS * 1000;
  }
  // Ended or cancelled: from the window before its start until the window
  // after its end (a trip cancelled early keeps its stops while it would run).
  return startMs <= now + windowS * 1000 && endMs >= now - windowS * 1000;
}

function dayTrip(t: RouteTripView): DayTripView {
  return {
    id: t.id, kind: t.kind, status: t.status, serviceDate: t.serviceDate, routeId: t.routeId, tripId: t.tripId, access: t.access, headsign: t.headsign,
    scheduledStart: t.scheduledStart, scheduledEnd: t.scheduledEnd, startedAt: t.startedAt, endedAt: t.endedAt, tracked: t.tracked,
  };
}

/**
 * GET /v1/live/routes/:routeId (`?part=`) and /v1/public/routes/…: null = 404.
 * Never reads the viewer's follows (server#311), so viewers with the same
 * audiences get the same view (AccessIndex.viewKey, kind `route`).
 */
export function routeView(ctx: ViewContext, viewer: Viewer, routeId: string, part?: 'all' | 'live'): RouteView | null;
export function routeView(ctx: ViewContext, viewer: Viewer, routeId: string, part: 'day'): DayRouteView | null;
export function routeView(ctx: ViewContext, viewer: Viewer, routeId: string, part: RoutePart): RouteView | DayRouteView | null;
export function routeView(ctx: ViewContext, viewer: Viewer, routeId: string, part: RoutePart = 'all'): RouteView | DayRouteView | null {
  const route = ctx.dir.routes.get(routeId);
  if (!route) return null;
  const level = ctx.dir.access.routeAccess(viewer.uid, routeId);
  if (level === 0) return null;
  const operator = operatorRef(ctx, route.operatorId);
  if (!operator) return null;
  const v: Viewer = { uid: viewer.uid, follows: false };
  const stopRefs = new Map<string, StopRef | null>();
  const trips: RouteTripView[] = [];
  for (const i of ctx.dir.instancesOfRoute(routeId)) {
    const status = statusOf(ctx, i);
    if (!isCurrent(ctx, i, status)) continue;
    const withStops = part !== 'day' && inRouteWindow(ctx, i, status);
    if (part === 'live' && !withStops) continue;
    const t = tripView(ctx, v, i, stopRefs, withStops);
    if (!t) continue;
    if (withStops) {
      trips.push(t);
    } else {
      const slim: RouteTripView = t;
      delete slim.stops;
      trips.push(slim);
    }
  }
  for (const p of ctx.publisher?.ofRoute(routeId) ?? []) {
    const near = publisherTripNear(p, ctx.now, ctx.routeWindowS);
    if (part === 'live' && !near) continue;
    const t: RouteTripView = publisherTripView(p, {
      now: ctx.now, map: level >= 2, headsign: ctx.dir.trip(p.ref)?.headsign ?? null,
      stopRef: (id) => { const stop = ctx.dir.stop(id); return stop ? stopRef(ctx, v, stop, stopRefs) : null; },
    });
    if (part === 'day' || !near) delete t.stops;
    trips.push(t);
  }
  trips.sort((a, b) => startKey(a).localeCompare(startKey(b)) || a.id.localeCompare(b.id));
  const head = { v: FORMAT_VERSION, generatedAt: ctx.now.toISOString() };
  const rest = { operator, route: routeRef(route), access: accessName(level) };
  if (part === 'day') return { ...head, part, ...rest, trips: trips.map(dayTrip) };
  const notices = ctx.publisher?.noticesOfRoute(routeId) ?? [];
  return { ...head, ...(part === 'live' ? { part } : {}), ...rest, trips, ...(notices.length > 0 ? { notices } : {}) };
}

/** GET /v1/live/trips/:tripInstanceId: null = 404. */
export function tripOnlyView(ctx: ViewContext, viewer: Viewer, tripInstanceId: string): TripOnlyView | null {
  const i = ctx.dir.instances.get(tripInstanceId);
  // Today's, active and future trips (a tour announced in advance); no
  // history of older ones.
  if (!i || !(isCurrent(ctx, i, statusOf(ctx, i)) || isFuture(ctx, i))) return null;
  const trip = tripView(ctx, viewer, i);
  const operator = operatorRef(ctx, i.operatorId);
  if (!trip || !operator) return null;
  // The route itself only if the viewer may see it (a live trip's audience
  // may not).
  const route = i.routeId === null ? undefined : ctx.dir.routes.get(i.routeId);
  const showRoute = route !== undefined && ctx.dir.access.routeAccess(viewer.uid, route.id) >= 1;
  return { v: FORMAT_VERSION, generatedAt: ctx.now.toISOString(), operator, route: showRoute ? routeRef(route) : null, trip };
}

export interface TripShapeView {
  v: number;
  tripInstanceId: string;
  patternId: string;
  /** [lon, lat] pairs. */
  coordinates: [number, number][];
}

/**
 * GET /v1/live/trips/:tripInstanceId/shape (server#263): the line of the
 * trip's pattern. As `private.shape_access`: only for viewers who see the
 * pattern's route on a map (a live trip's own audience with the map is not
 * enough). Null (404) without one: imported trips (their shapes are per
 * route in the timetable file), live trips without a pattern, patterns
 * without a shape or that the engine skipped (fewer than two stops).
 *
 * The line comes from the engine's cache, the trip from the live
 * directory; they reload separately, so right after an edit in Office the
 * line may be the one before it (same pattern id) until the next reload.
 */
export function tripShapeView(ctx: ViewContext, viewer: Viewer, tripInstanceId: string): TripShapeView | null {
  const i = ctx.dir.instances.get(tripInstanceId);
  if (!i || i.patternId === null) return null;
  if (!(isCurrent(ctx, i, statusOf(ctx, i)) || isFuture(ctx, i))) return null;
  if (ctx.dir.access.tripAccess(viewer.uid, i.id, ctx.now) < 2) return null;
  if (ctx.dir.access.patternAccess(viewer.uid, i.patternId) < 2) return null;
  const line = ctx.patternLine?.(i.patternId);
  if (!line || line.length < 2) return null;
  return {
    v: FORMAT_VERSION,
    tripInstanceId: i.id,
    patternId: i.patternId,
    coordinates: line.map(([lon, lat]) => [round(lon, 6), round(lat, 6)]),
  };
}

/** GET /v1/live/stops/:stopId and /v1/public/stops/…: null = 404. */
export function stopView(ctx: ViewContext, viewer: Viewer, stopId: string): StopView | null {
  const stop = ctx.dir.stop(stopId);
  if (!stop) return null;
  const ref = stopRef(ctx, viewer, stop);
  const operator = operatorRef(ctx, stop.operatorId);
  if (!ref || !operator) return null;
  const arrivals: (StopArrivalView & { sortAt: number })[] = [];
  const routes = new Map<string, RouteRef>();
  for (const i of ctx.dir.instancesAtStop(stopId)) {
    if (ctx.dir.access.tripAccess(viewer.uid, i.id, ctx.now) === 0) continue;
    // That a hidden pattern serves this stop is not shown either.
    if (i.patternId !== null && ctx.dir.access.patternAccess(viewer.uid, i.patternId) === 0) continue;
    const st = tripState(ctx, i);
    if (!isCurrent(ctx, i, st.status)) continue;
    const visits = visitsOf(ctx, i, st);
    const delayS = delayOf(st, visits);
    const atStart = atStartOf(ctx, i, st);
    for (const x of visits) {
      if (x.v.stopId !== stopId) continue;
      const at = x.arrivedAt ?? x.passedAt ?? x.eta ?? x.scheduledArrival ?? st.startedAt;
      arrivals.push({
        tripInstanceId: i.id,
        kind: i.kind,
        tripStatus: st.status,
        routeId: i.routeId,
        headsign: headsignOf(ctx, i),
        sequence: x.v.sequence,
        state: x.state,
        scheduledArrival: iso(x.scheduledArrival),
        scheduledDeparture: iso(x.scheduledDeparture),
        eta: iso(x.eta),
        arrivedAt: iso(x.arrivedAt),
        departedAt: iso(x.departedAt),
        passedAt: iso(x.passedAt),
        ...(x.v.anyOrder ? { anyOrder: true as const } : {}),
        tracked: st.tracked,
        stale: st.stale,
        offRoute: st.offRoute,
        delayS,
        atStartStop: atStart !== null && atStart.sequence === x.v.sequence,
        sortAt: at?.getTime() ?? Number.MAX_SAFE_INTEGER,
      });
    }
    // The route is named only if the viewer may see it.
    const route = i.routeId === null ? undefined : ctx.dir.routes.get(i.routeId);
    if (route && ctx.dir.access.routeAccess(viewer.uid, route.id) >= 1) routes.set(route.id, routeRef(route));
  }
  for (const p of ctx.publisher?.atStop(stopId) ?? []) {
    const route = ctx.dir.routes.get(p.pattern.routeId);
    if (!route || ctx.dir.access.routeAccess(viewer.uid, route.id) === 0) continue;
    for (const a of publisherArrivals(p, stopId, { now: ctx.now, headsign: ctx.dir.trip(p.ref)?.headsign ?? null })) arrivals.push({ ...a.view, sortAt: a.sortAt });
    routes.set(route.id, routeRef(route));
  }
  arrivals.sort((a, b) => a.sortAt - b.sortAt || a.tripInstanceId.localeCompare(b.tripInstanceId) || a.sequence - b.sequence);
  // The nearest visits: the latest served ones and what comes next.
  const nowMs = ctx.now.getTime();
  let firstUpcoming = arrivals.findIndex((a) => a.sortAt >= nowMs);
  if (firstUpcoming < 0) firstUpcoming = arrivals.length;
  const from = Math.max(0, Math.min(firstUpcoming - 5, arrivals.length - MAX_STOP_VISITS));
  const kept: StopArrivalView[] = arrivals.slice(from, from + MAX_STOP_VISITS).map((a) => {
    const out: Partial<typeof a> = { ...a };
    delete out.sortAt;
    return out as StopArrivalView;
  });
  // Only imported stops have a ref: no lookup of routes for the others.
  const notices = stop.ref === undefined ? [] : ctx.publisher?.noticesAtStop(stopId, ctx.dir.access.visibleRoutesAt(viewer.uid, stopId)) ?? [];
  return {
    v: FORMAT_VERSION,
    generatedAt: ctx.now.toISOString(),
    operator,
    stop: ref,
    routes: [...routes.values()],
    arrivals: kept,
    ...(notices.length > 0 ? { notices } : {}),
  };
}
