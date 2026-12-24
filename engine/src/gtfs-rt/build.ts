/**
 * An operator's GTFS-Realtime feeds from the engine's live state (server#45).
 *
 * What may be shown is decided by the view of a trip that a visitor without
 * an account gets (tripView with no uid), so its privacy rules hold here too.
 * On top of that only trips of the published file, with the ids of that file
 * (feeds.ts): live trips never, and a trip whose stops changed since not
 * until the next file, unless it is cancelled.
 */
import { createHash } from 'node:crypto';
import { serviceTime } from '../core/time.ts';
import type { I18nText } from '../alerts/types.ts';
import type { LiveInstanceRow } from '../live/types.ts';
import type { StopVisitView, TripView, ViewContext, Viewer } from '../live/views.ts';
import { tripView } from '../live/views.ts';
import type { PublishedFeed, RoutePost } from './feeds.ts';
import { DELAY_MS } from './feeds.ts';
import type { Alert, FeedEntity, FeedMessage, StopTimeUpdate, TripDescriptor, TranslatedString, TripUpdate, VehiclePosition } from './proto.ts';

export type FeedKind = 'vehicle-positions' | 'trip-updates' | 'alerts';
export const FEED_KINDS: readonly FeedKind[] = ['vehicle-positions', 'trip-updates', 'alerts'];

/** A trip stays in the feed this long after its end, the planned or the real one, whichever is later (ms). */
const ENDED_MS = 10 * 60_000;

const ANYONE: Viewer = { uid: null, follows: false };

const seconds = (iso: string): number => Math.floor(Date.parse(iso) / 1000);

interface PublishedTrip {
  instance: LiveInstanceRow;
  view: TripView;
  trip: TripDescriptor;
  /** The stops as they are in the file, by stop_sequence. */
  stopIds: ReadonlyMap<number, string>;
}

/** The trip in the file that this instance is a run of, or null. */
function inFile(ctx: ViewContext, feed: PublishedFeed, i: LiveInstanceRow): Pick<PublishedTrip, 'trip' | 'stopIds'> | null {
  if (i.kind !== 'scheduled' || i.tripId === null || i.operatorId !== feed.operatorId) return null;
  const [tripId, routeRow, patternRow, calendarRow] = feed.index.trips[i.tripId] ?? [];
  if (tripId === undefined || routeRow === undefined || patternRow === undefined || calendarRow === undefined) return null;
  const routeId = feed.index.routes[routeRow];
  const stops = feed.index.patterns[patternRow];
  if (routeId === undefined || stops === undefined || routeRow !== i.routeId) return null;
  if (feed.index.calendars[calendarRow]?.includes(i.serviceDate) !== true) return null;
  // The bus is followed along the stops of today's timetable; they have to be
  // the file's. A cancelled trip is named without its stops.
  const now = ctx.dir.visits(i);
  if (i.status !== 'cancelled' && (now.length !== stops.length || !stops.every(([sequence, , row], n) => now[n]?.sequence === sequence && now[n].stopId === row))) return null;
  return {
    // The service date, also after midnight: a trip at 25:10 belongs to the day before.
    trip: { tripId, startDate: i.serviceDate.replaceAll('-', ''), scheduleRelationship: 'SCHEDULED', routeId },
    stopIds: new Map(stops.map(([sequence, stopId]) => [sequence, stopId])),
  };
}

/**
 * Whether the feed can have anything about this trip, before its whole view
 * is worked out: most trips in memory are planned or long over.
 */
function hasNews(ctx: ViewContext, i: LiveInstanceRow, kind: FeedKind): boolean {
  const known = ctx.runtime(i.id)?.progress.status ?? i.status;
  if (i.status === 'active' || known === 'active') return true;
  if (kind === 'vehicle-positions' || (i.status === 'planned' && known === 'planned')) return false;
  const start = i.tripId === null ? undefined : ctx.dir.trip(i.tripId)?.startTimeS;
  const tz = ctx.dir.operators.get(i.operatorId)?.timezone;
  if (start === undefined || tz === undefined) return false;
  const plannedEnd = serviceTime(i.serviceDate, start + (ctx.dir.visits(i).at(-1)?.arrivalOffsetS ?? 0), tz).getTime();
  const end = Math.max(plannedEnd, (ctx.runtime(i.id)?.progress.endedAt ?? i.endedAt)?.getTime() ?? 0);
  return ctx.now.getTime() <= end + ENDED_MS;
}

/** The trip as anyone may see it, if it is in the file. */
function publishedTrip(ctx: ViewContext, feed: PublishedFeed, instance: LiveInstanceRow): PublishedTrip | null {
  const known = inFile(ctx, feed, instance);
  if (!known) return null;
  const view = tripView(ctx, ANYONE, instance);
  return view?.access === 'map' ? { instance, view, ...known } : null;
}

function publishedTrips(ctx: ViewContext, feed: PublishedFeed, kind: FeedKind): PublishedTrip[] {
  const out: PublishedTrip[] = [];
  for (const routeRow of Object.keys(feed.index.routes)) {
    for (const instance of ctx.dir.instancesOfRoute(routeRow)) {
      if (!hasNews(ctx, instance, kind)) continue;
      const trip = publishedTrip(ctx, feed, instance);
      if (trip) out.push(trip);
    }
  }
  return out;
}

/**
 * One id per bus and service day: enough to tell the buses apart, not enough
 * to follow one bus, and who drives it, for weeks.
 */
export function vehicleId(feedCode: string, serviceDate: string, vehicleRow: string): string {
  return createHash('sha256').update(`${feedCode}/${serviceDate}/${vehicleRow}`).digest('base64url').slice(0, 16);
}

const isAhead = (s: StopVisitView): boolean => s.state === 'upcoming' || s.state === 'approaching';

function vehiclePosition({ instance: i, view: t, trip, stopIds }: PublishedTrip, feed: PublishedFeed, now: number): VehiclePosition | null {
  // tripView gives a position only for a running trip, on its route and fresh.
  if (t.status !== 'active' || t.vehicle === null || i.vehicleId === null) return null;
  const next = t.stops.find((s) => s.state === 'arrived') ?? t.stops.find(isAhead);
  const stopId = next && stopIds.get(next.sequence);
  return {
    trip,
    position: {
      latitude: t.vehicle.lat, longitude: t.vehicle.lon,
      ...(t.vehicle.heading === null ? {} : { bearing: t.vehicle.heading }),
      speed: t.vehicle.speedKmh / 3.6,
    },
    ...(next && stopId !== undefined ? { currentStopSequence: next.sequence, currentStatus: next.state === 'arrived' ? 'STOPPED_AT' : 'IN_TRANSIT_TO', stopId } : {}),
    // A phone's clock can be ahead.
    timestamp: Math.min(seconds(t.vehicle.recordedAt), now),
    vehicle: { id: vehicleId(feed.code, i.serviceDate, i.vehicleId) },
  };
}

/** When the bus was at each stop, or is expected there; NO_DATA from where nobody knows. */
function stopTimes({ view: t, stopIds }: PublishedTrip, now: number): StopTimeUpdate[] {
  const uncertain = t.status !== 'active' || t.stale || t.offRoute;
  const out: StopTimeUpdate[] = [];
  let last = 0;
  for (const s of t.stops) {
    const stopId = stopIds.get(s.sequence);
    if (stopId === undefined) continue;
    const at = { stopSequence: s.sequence, stopId };
    let arrival: number | null = null;
    let departure: number | null = null;
    if (isAhead(s)) {
      if (!uncertain && s.eta !== null) {
        // Not yet there, so not in the past: the last position can be two minutes old.
        arrival = Math.max(seconds(s.eta), now);
        const dwell = s.scheduledArrival !== null && s.scheduledDeparture !== null ? seconds(s.scheduledDeparture) - seconds(s.scheduledArrival) : 0;
        departure = arrival + Math.max(0, dwell);
      }
    } else {
      // passed: it drove past without stopping, so it was there at that time.
      const been = s.arrivedAt ?? s.passedAt ?? s.departedAt;
      const left = s.departedAt ?? s.passedAt;
      arrival = been === null ? null : seconds(been);
      if (left !== null) departure = seconds(left);
      // Standing there: it leaves on time, or now if it is late.
      else if (!uncertain && arrival !== null) departure = Math.max(now, s.scheduledDeparture === null ? now : seconds(s.scheduledDeparture));
    }
    if (arrival === null) {
      out.push({ ...at, scheduleRelationship: 'NO_DATA' });
      continue;
    }
    // Several stops can be passed with one position; the times still have to go up.
    arrival = Math.max(arrival, last + 1);
    last = arrival;
    if (departure !== null) last = departure = Math.max(departure, arrival);
    out.push({ ...at, arrival: { time: arrival }, ...(departure === null ? {} : { departure: { time: departure } }), scheduleRelationship: 'SCHEDULED' });
  }
  return out;
}

function tripUpdate(p: PublishedTrip, feed: PublishedFeed, now: number): TripUpdate | null {
  const { instance: i, view: t, trip } = p;
  if (t.status === 'cancelled') {
    return { trip: { ...trip, scheduleRelationship: 'CANCELED' }, stopTimeUpdate: [], timestamp: now };
  }
  // Not started: nothing is known that the timetable doesn't say.
  if (t.status === 'planned' || (t.status === 'active' && !t.tracked)) return null;
  const stopTimeUpdate = stopTimes(p, now);
  if (!stopTimeUpdate.some((s) => s.scheduleRelationship === 'SCHEDULED')) return null;
  const seen = t.status === 'active' ? t.lastSeenAt : t.endedAt;
  return {
    trip, stopTimeUpdate,
    ...(i.vehicleId !== null ? { vehicle: { id: vehicleId(feed.code, i.serviceDate, i.vehicleId) } } : {}),
    timestamp: seen === null ? now : Math.min(seconds(seen), now),
  };
}

/** Every language with a text; ja-Hrkt is the reading of the Japanese one, not a translation. */
function translated(text: I18nText): TranslatedString | null {
  const translation = Object.entries(text)
    .filter(([language, t]) => language !== 'ja-Hrkt' && t.trim() !== '')
    .map(([language, t]) => ({ text: t, language }));
  return translation.length === 0 ? null : { translation };
}

/** A post on a public route of the file, or on one trip of it, while it is published. */
function alertOf(ctx: ViewContext, feed: PublishedFeed, p: RoutePost): Alert | null {
  const routeId = feed.index.routes[p.routeId];
  if (routeId === undefined || ctx.dir.access.routeAccess(null, p.routeId) < 2) return null;
  // About one trip (a late message from the crew): never said of the whole
  // route, and nothing when the trip is not one everyone may see.
  const instance = p.tripInstanceId === null ? undefined : ctx.dir.instances.get(p.tripInstanceId);
  const about = instance && publishedTrip(ctx, feed, instance);
  if (p.tripInstanceId !== null && !about) return null;
  // The database also takes 'infinity' and years before 1970, which no feed can say.
  if (!(p.publishedAt.getTime() >= 0)) return null;
  const expiresAt = p.expiresAt !== null && Number.isFinite(p.expiresAt.getTime()) ? p.expiresAt : null;
  const until = expiresAt ?? (p.category === 'delay' ? new Date(p.publishedAt.getTime() + DELAY_MS) : null);
  if (p.publishedAt > ctx.now || (until !== null && until <= ctx.now)) return null;
  const headerText = translated(p.title);
  if (!headerText) return null;
  const descriptionText = translated(p.body);
  return {
    activePeriod: [{ start: Math.floor(p.publishedAt.getTime() / 1000), ...(until === null ? {} : { end: Math.floor(until.getTime() / 1000) }) }],
    informedEntity: [about ? { trip: about.view.status === 'cancelled' ? { ...about.trip, scheduleRelationship: 'CANCELED' } : about.trip } : { routeId }],
    cause: 'UNKNOWN_CAUSE',
    // Not NO_SERVICE: the post names a route, but mostly means single trips of
    // it. Which ones, the trip updates say.
    effect: p.category === 'cancellation' ? 'REDUCED_SERVICE' : 'SIGNIFICANT_DELAYS',
    headerText,
    ...(descriptionText ? { descriptionText } : {}),
  };
}

export function buildRealtime(ctx: ViewContext, feed: PublishedFeed, kind: FeedKind, posts: readonly RoutePost[] = []): FeedMessage {
  const now = Math.floor(ctx.now.getTime() / 1000);
  const entity: FeedEntity[] = [];
  if (kind === 'alerts') {
    for (const p of posts) {
      const alert = p.operatorId === feed.operatorId ? alertOf(ctx, feed, p) : null;
      if (alert) entity.push({ id: p.id, alert });
    }
  } else for (const p of publishedTrips(ctx, feed, kind)) {
    const id = `${p.trip.startDate}/${p.trip.tripId}`;
    if (kind === 'vehicle-positions') {
      const vehicle = vehiclePosition(p, feed, now);
      if (vehicle) entity.push({ id, vehicle });
    } else {
      const update = tripUpdate(p, feed, now);
      if (update) entity.push({ id, tripUpdate: update });
    }
  }
  entity.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { header: { gtfsRealtimeVersion: '2.0', incrementality: 'FULL_DATASET', timestamp: now, feedVersion: feed.version }, entity };
}
