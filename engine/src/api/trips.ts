/**
 * Routes and trips in the public API (server#453), as
 * public-api.openapi.json describes them.
 *
 * What a key may read is decided here, from its operator, permissions and
 * routes and from what the route shows its riders; never with the rights of
 * staff or of any other user (threat-model.md, `P-API-READ-COVERED`):
 *
 * - only routes in use of the key's own operator that the key covers, never
 *   imported ones;
 * - only trips on such a route, as long as riders of the route see them. A
 *   trip without a route is for a group only and is left out;
 * - the position and the coordinates of stops only with positions:read, on a
 *   route that shows a map (AccessIndex.routeForRiders). When a position may
 *   be shown at all is decided in tripViewAt, as for riders;
 * - the vehicle only with vehicles:read, with the ID made for the API.
 *
 * Nothing here names a person. Every field is listed by hand: a new one in
 * the live API does not get out by itself.
 */
import type { I18nText } from '../alerts/types.ts';
import type { StopState, TripStatus } from '../core/types.ts';
import type { LiveInstanceRow, LiveRouteRow, Visibility } from '../live/types.ts';
import type { StopVisitView, ViewContext } from '../live/views.ts';
import { isCurrent, round, statusOf, tripViewAt } from '../live/views.ts';
import type { ApiKey, ApiNames, ApiPermission } from './keys.ts';

export interface ApiRoute {
  id: string;
  name: I18nText;
  shortName: string | null;
  visibility: Visibility;
  gtfsRouteId: string | null;
}

export interface ApiStop {
  sequence: number;
  id: string;
  name: I18nText;
  coordinates: { lat: number; lon: number } | null;
  status: StopState;
  plannedArrival: string | null;
  plannedDeparture: string | null;
  expectedArrival: string | null;
  arrivedAt: string | null;
  departedAt: string | null;
  passedAt: string | null;
  anyOrder: boolean;
}

export interface ApiTrip {
  id: string;
  routeId: string;
  /** extra: a live trip, which is not in the timetable. */
  kind: 'scheduled' | 'extra';
  status: TripStatus;
  serviceDate: string;
  headsign: I18nText | null;
  plannedStart: string | null;
  plannedEnd: string | null;
  startedAt: string | null;
  endedAt: string | null;
  live: boolean;
  stale: boolean;
  lastSeenAt: string | null;
  offRoute: boolean;
  delaySeconds: number | null;
  position: { lat: number; lon: number; heading: number | null; recordedAt: string } | null;
  vehicle: { id: string; name: string } | null;
  stops: ApiStop[];
}

export const TRIP_STATUSES: readonly TripStatus[] = ['planned', 'active', 'completed', 'cancelled'];

const may = (key: ApiKey, p: ApiPermission): boolean => key.permissions.includes(p);

/** A route the key covers, with what it shows its riders; null for everything else. */
function covered(ctx: ViewContext, key: ApiKey, routeId: string): { row: LiveRouteRow; visibility: Visibility; map: boolean } | null {
  if (!key.allRoutes && !key.routeIds.includes(routeId)) return null;
  const row = ctx.dir.routes.get(routeId);
  const riders = ctx.dir.access.routeForRiders(routeId);
  if (!row || riders?.operatorId !== key.operatorId || !ctx.dir.isOfficeOperator(key.operatorId)) return null;
  return { row, visibility: riders.visibility, map: riders.map };
}

function routeIdsOf(ctx: ViewContext, key: ApiKey): string[] {
  if (!key.allRoutes) return [...key.routeIds];
  const ids: string[] = [];
  for (const r of ctx.dir.routes.values()) if (r.operatorId === key.operatorId) ids.push(r.id);
  return ids;
}

/** `GET /v1/routes`, by ID so that the ETag stays the same while nothing changes. */
export function apiRoutes(ctx: ViewContext, key: ApiKey, names: ApiNames): ApiRoute[] {
  return routeIdsOf(ctx, key).sort().flatMap((id) => {
    const r = covered(ctx, key, id);
    return r ? [{ id, name: r.row.name, shortName: r.row.shortName, visibility: r.visibility, gtfsRouteId: names.gtfsRoutes.get(id) ?? null }] : [];
  });
}

/** Today's trips, and yesterday's that are still running or to come after midnight, while riders of the route see them. */
function shown(ctx: ViewContext, key: ApiKey, i: LiveInstanceRow): boolean {
  return i.operatorId === key.operatorId && (i.visibleUntil === null || i.visibleUntil > ctx.now) && isCurrent(ctx, i, statusOf(ctx, i));
}

/** The bus that runs the trip, or that the timetable plans for it. */
function vehicleOf(ctx: ViewContext, i: LiveInstanceRow, status: TripStatus, names: ApiNames): ApiTrip['vehicle'] {
  const planned = status === 'planned' && i.tripId !== null ? ctx.dir.trip(i.tripId)?.vehicleId ?? null : null;
  const vehicleId = i.vehicleId ?? planned;
  return vehicleId === null ? null : names.vehicles.get(vehicleId) ?? null;
}

function apiStop(s: StopVisitView, live: boolean): ApiStop[] {
  if (s.stop === null) return [];
  return [{
    sequence: s.sequence,
    id: s.stop.id,
    name: s.stop.name,
    coordinates: s.stop.location && { lat: s.stop.location[1], lon: s.stop.location[0] },
    status: s.state,
    plannedArrival: s.scheduledArrival,
    plannedDeparture: s.scheduledDeparture,
    expectedArrival: live ? s.eta : null,
    arrivedAt: s.arrivedAt,
    departedAt: s.departedAt,
    passedAt: s.passedAt,
    anyOrder: s.anyOrder === true,
  }];
}

function apiTrip(ctx: ViewContext, key: ApiKey, names: ApiNames, i: LiveInstanceRow, routeId: string, map: boolean): ApiTrip {
  const withPosition = map && may(key, 'positions:read');
  const v = tripViewAt(ctx, i, {
    level: withPosition ? 2 : 1,
    // As for riders: the stops of a pattern that is no longer in use, or that is another route's, are not shown.
    patternHidden: i.patternId !== null && !ctx.dir.access.patternOnRoute(i.patternId, routeId),
    stopRef: (stop) => ({ id: stop.id, slug: null, name: stop.name, location: withPosition ? [round(stop.lon, 6), round(stop.lat, 6)] : null }),
    withStops: true,
  });
  const active = v.status === 'active';
  // Without a position nothing is known but the timetable, whatever was stored before.
  const live = active && v.lastSeenAt !== null;
  return {
    id: v.id,
    routeId,
    kind: v.kind === 'live' ? 'extra' : 'scheduled',
    status: v.status,
    serviceDate: v.serviceDate,
    headsign: v.headsign && Object.keys(v.headsign).length > 0 ? v.headsign : null,
    // An extra trip can have only a departure at its first stop, and only that time at its last one.
    plannedStart: v.scheduledStart ?? v.stops[0]?.scheduledDeparture ?? null,
    plannedEnd: v.scheduledEnd ?? v.stops.at(-1)?.scheduledDeparture ?? null,
    startedAt: v.startedAt,
    endedAt: v.endedAt,
    live,
    stale: active && (!live || v.stale),
    lastSeenAt: v.lastSeenAt,
    offRoute: v.offRoute,
    delaySeconds: live ? v.delayS : null,
    position: v.vehicle && { lat: v.vehicle.lat, lon: v.vehicle.lon, heading: v.vehicle.heading, recordedAt: v.vehicle.recordedAt },
    vehicle: may(key, 'vehicles:read') ? vehicleOf(ctx, i, v.status, names) : null,
    stops: v.stops.flatMap((s) => apiStop(s, live)),
  };
}

/** The route exists and the key covers it. */
export const covers = (ctx: ViewContext, key: ApiKey, routeId: string): boolean => covered(ctx, key, routeId) !== null;

/** `GET /v1/trips` without a filter, by start. */
export function apiTrips(ctx: ViewContext, key: ApiKey, names: ApiNames): ApiTrip[] {
  const trips: ApiTrip[] = [];
  for (const routeId of routeIdsOf(ctx, key)) {
    const route = covered(ctx, key, routeId);
    if (!route) continue;
    for (const i of ctx.dir.instancesOfRoute(routeId)) {
      if (shown(ctx, key, i)) trips.push(apiTrip(ctx, key, names, i, routeId, route.map));
    }
  }
  const start = (t: ApiTrip): string => t.plannedStart ?? t.startedAt ?? t.serviceDate;
  return trips.sort((a, b) => start(a).localeCompare(start(b)) || a.id.localeCompare(b.id));
}

/** `GET /v1/trips` has this trip for the key, or would with trips:read. */
export function showsTrip(ctx: ViewContext, key: ApiKey, id: string): boolean {
  const i = ctx.dir.instances.get(id);
  return i !== undefined && i.routeId !== null && covers(ctx, key, i.routeId) && shown(ctx, key, i);
}

/** `GET /v1/trips/{id}`: one that `GET /v1/trips` has; null for everything else. */
export function apiTripById(ctx: ViewContext, key: ApiKey, names: ApiNames, id: string): ApiTrip | null {
  const i = ctx.dir.instances.get(id);
  if (!i || i.routeId === null) return null;
  const route = covered(ctx, key, i.routeId);
  return route && shown(ctx, key, i) ? apiTrip(ctx, key, names, i, i.routeId, route.map) : null;
}
