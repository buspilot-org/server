/**
 * An operator's GTFS-Realtime feeds from the engine's live state (server#45).
 *
 * What may be shown is what a visitor without an account gets from the
 * public live API (tripView with no uid), so its privacy rules hold here too.
 * On top of that only trips of the published file, with the ids of that file
 * (feeds.ts): live trips never, and a trip whose stops changed since not
 * until the next file.
 */
import { createHash } from 'node:crypto';
import type { LiveInstanceRow } from '../live/types.ts';
import type { StopVisitView, TripView, ViewContext, Viewer } from '../live/views.ts';
import { tripView } from '../live/views.ts';
import type { PublishedFeed } from './feeds.ts';
import type { FeedEntity, FeedMessage, StopTimeUpdate, TripDescriptor, TripUpdate, VehiclePosition } from './proto.ts';

export type FeedKind = 'vehicle-positions' | 'trip-updates';
export const FEED_KINDS: readonly FeedKind[] = ['vehicle-positions', 'trip-updates'];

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
  // The bus is followed along the stops of today's timetable; they have to be the file's.
  const now = ctx.dir.visits(i);
  if (now.length !== stops.length || !stops.every(([sequence, , row], n) => now[n]?.sequence === sequence && now[n].stopId === row)) return null;
  return {
    // The service date, also after midnight: a trip at 25:10 belongs to the day before.
    trip: { tripId, startDate: i.serviceDate.replaceAll('-', ''), scheduleRelationship: 'SCHEDULED', routeId },
    stopIds: new Map(stops.map(([sequence, stopId]) => [sequence, stopId])),
  };
}

function publishedTrips(ctx: ViewContext, feed: PublishedFeed): PublishedTrip[] {
  const out: PublishedTrip[] = [];
  for (const routeRow of Object.keys(feed.index.routes)) {
    for (const instance of ctx.dir.instancesOfRoute(routeRow)) {
      const known = inFile(ctx, feed, instance);
      if (!known) continue;
      const view = tripView(ctx, ANYONE, instance);
      if (view?.access === 'map') out.push({ instance, view, ...known });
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
        arrival = seconds(s.eta);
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
  const end = Math.max(t.endedAt === null ? 0 : Date.parse(t.endedAt), t.scheduledEnd === null ? 0 : Date.parse(t.scheduledEnd));
  const over = now * 1000 > end + ENDED_MS;
  if (t.status === 'cancelled') {
    return over ? null : { trip: { ...trip, scheduleRelationship: 'CANCELED' }, stopTimeUpdate: [], timestamp: now };
  }
  // Not started: nothing is known that the timetable doesn't say.
  if (t.status === 'planned' || (t.status === 'completed' && over) || (t.status === 'active' && !t.tracked)) return null;
  const stopTimeUpdate = stopTimes(p, now);
  if (!stopTimeUpdate.some((s) => s.scheduleRelationship === 'SCHEDULED')) return null;
  const seen = t.status === 'active' ? t.lastSeenAt : t.endedAt;
  return {
    trip, stopTimeUpdate,
    ...(t.status === 'active' && !t.stale && i.vehicleId !== null ? { vehicle: { id: vehicleId(feed.code, i.serviceDate, i.vehicleId) } } : {}),
    timestamp: seen === null ? now : Math.min(seconds(seen), now),
  };
}

export function buildRealtime(ctx: ViewContext, feed: PublishedFeed, kind: FeedKind): FeedMessage {
  const now = Math.floor(ctx.now.getTime() / 1000);
  const entity: FeedEntity[] = [];
  for (const p of publishedTrips(ctx, feed)) {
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
