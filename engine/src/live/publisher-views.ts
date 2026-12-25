/**
 * Runs of imported trips in the live API, from their publisher's live data
 * (server#47; publisher-rt/). Imported trips have no trip instance, so
 * without live data the views list none and clients show the timetable. A run
 * the publisher says something fresh about is listed like an Office trip:
 *
 * - `id` is `<trip ref>@<service date>`, and `tripId` the trip in the
 *   timetable file: with it, clients put the run in place of the timetable's
 *   trip.
 * - `eta` is the publisher's prediction, also before departure (Office trips:
 *   only while active). When a stop was left is not known: `passed`, no time.
 * - `status`: `active` from the first stop's (predicted) departure on.
 *
 * Once the data is too old the run is no longer listed: the timetable
 * counts again, and clients mark it as such.
 */
import type { PublisherStop, PublisherTrip } from '../publisher-rt/match.ts';
import { runId } from '../publisher-rt/match.ts';
import type { NoticeView } from '../publisher-rt/notices.ts';
import type { StopArrivalView, StopRef, StopVisitView, TripView, VehicleView } from './views.ts';
import type { I18nText } from '../alerts/types.ts';
import type { TripStatus } from '../core/types.ts';

/** Live data of publishers as the views need it (publisher-rt/poller.ts). Asking keeps the feed wanted. */
export interface PublisherSource {
  ofRoute(routeId: string): readonly PublisherTrip[];
  atStop(stopId: string): readonly PublisherTrip[];
  /** The publisher's own notices to riders (server#91). */
  noticesOfRoute(routeId: string): NoticeView[];
  noticesAtStop(stopId: string, routeIds: readonly string[]): NoticeView[];
}

const round = (x: number, digits: number): number => Math.round(x * 10 ** digits) / 10 ** digits;

interface Visit {
  place: number;
  stopId: string;
  sequence: number;
  state: 'upcoming' | 'passed';
  arrivalMs: number;
  departureMs: number;
  /** Predicted arrival, at the first stop departure (ms); null: passed, skipped, cancelled or not known. */
  etaMs: number | null;
  delayS: number | null;
  skipped: boolean;
}

function visitsOf(t: PublisherTrip): Visit[] {
  const start = t.dayStartMs + t.startTimeS * 1000;
  return t.pattern.stops.map((s, place) => {
    const live: PublisherStop | undefined = t.stops[place];
    const passed = live?.passed === true;
    const skipped = live?.skipped === true;
    const delayS = (place === 0 ? live?.departureDelayS : live?.arrivalDelayS) ?? null;
    const arrivalMs = start + s.arrivalOffsetS * 1000;
    const departureMs = start + s.departureOffsetS * 1000;
    const etaMs = delayS === null || passed || skipped || t.cancelled ? null : (place === 0 ? departureMs : arrivalMs) + delayS * 1000;
    return { place, stopId: s.stopId, sequence: s.sequence, state: passed ? 'passed' : 'upcoming', arrivalMs, departureMs, etaMs, delayS: etaMs === null ? null : delayS, skipped };
  });
}

function statusOf(t: PublisherTrip, visits: readonly Visit[], now: Date): TripStatus {
  if (t.cancelled) return 'cancelled';
  if (visits[visits.length - 1]?.state === 'passed') return 'completed';
  const first = visits[0];
  if (visits.some((v) => v.state === 'passed') || (first && (first.etaMs ?? first.departureMs) <= now.getTime())) return 'active';
  return 'planned';
}

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function times(v: Visit): Pick<StopVisitView, 'sequence' | 'state' | 'scheduledArrival' | 'scheduledDeparture' | 'eta' | 'arrivedAt' | 'departedAt' | 'passedAt' | 'skipped'> {
  return {
    sequence: v.sequence, state: v.state, scheduledArrival: iso(v.arrivalMs), scheduledDeparture: iso(v.departureMs), eta: iso(v.etaMs),
    arrivedAt: null, departedAt: null, passedAt: null, ...(v.skipped ? { skipped: true as const } : {}),
  };
}

const delayOf = (visits: readonly Visit[]): number | null => visits.find((v) => v.delayS !== null)?.delayS ?? null;

/** Until when the run is of interest (ms): its last stop, as late as it is known to be. */
const endOf = (visits: readonly Visit[]): number => Math.max(0, ...visits.map((v) => v.etaMs ?? v.arrivalMs));

export interface PublisherTripOptions {
  now: Date;
  /** The viewer may see the route on a map. */
  map: boolean;
  headsign: I18nText | null;
  stopRef: (stopId: string) => StopRef | null;
}

export function publisherTripView(t: PublisherTrip, o: PublisherTripOptions): TripView {
  const visits = visitsOf(t);
  const status = statusOf(t, visits, o.now);
  const p = t.position;
  const vehicle: VehicleView | null = o.map && status === 'active' && p !== null
    ? {
        // GTFS-Realtime has 32-bit floats: about a metre, five digits.
        lon: round(p.lon, 5), lat: round(p.lat, 5), heading: p.heading === null ? null : Math.round(p.heading), speedKmh: round(p.speedKmh ?? 0, 1),
        accuracyM: null, recordedAt: p.at.toISOString(),
      }
    : null;
  return {
    id: runId(t.ref, t.serviceDate),
    kind: 'scheduled',
    status,
    serviceDate: t.serviceDate,
    routeId: t.pattern.routeId,
    tripId: t.ref,
    access: o.map ? 'map' : 'eta',
    headsign: o.headsign,
    scheduledStart: iso(visits[0]?.departureMs ?? null),
    scheduledEnd: iso(visits[visits.length - 1]?.arrivalMs ?? null),
    startedAt: null,
    endedAt: null,
    tracked: true,
    stale: false,
    lastSeenAt: status === 'active' ? (p?.at ?? t.predictedAt)?.toISOString() ?? null : null,
    offRoute: false,
    delayS: delayOf(visits),
    vehicle,
    atStartStop: null,
    stops: visits.map((v) => ({ ...times(v), stop: o.stopRef(v.stopId) })),
  };
}

/** The run's visits at a stop (a loop has two), with the time each is sorted by. */
export function publisherArrivals(t: PublisherTrip, stopId: string, o: Pick<PublisherTripOptions, 'now' | 'headsign'>): { view: StopArrivalView; sortAt: number }[] {
  const visits = visitsOf(t);
  const status = statusOf(t, visits, o.now);
  const delayS = delayOf(visits);
  return visits.filter((v) => v.stopId === stopId).map((v) => ({
    sortAt: v.etaMs ?? v.arrivalMs,
    view: {
      tripInstanceId: runId(t.ref, t.serviceDate), tripId: t.ref, kind: 'scheduled', tripStatus: status, routeId: t.pattern.routeId, headsign: o.headsign,
      ...times(v), tracked: true, stale: false, offRoute: false, delayS, atStartStop: false,
    },
  }));
}

/** Whether the run is around now: feeds may name trips of the whole day. */
export function publisherTripNear(t: PublisherTrip, now: Date, windowS: number | undefined): boolean {
  if (windowS === undefined) return true;
  const visits = visitsOf(t);
  const start = visits[0]?.departureMs ?? 0;
  return start <= now.getTime() + windowS * 1000 && endOf(visits) >= now.getTime() - windowS * 1000;
}
