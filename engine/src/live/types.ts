/**
 * What the live API keeps in memory besides the engine's trip state: the
 * names and slugs of operators, routes and stops, the schedule needed for
 * scheduled times, the trip instances around today (also live trips, which
 * the engine does not follow yet), and everything access is decided from.
 * Loaded from the database (LiveStore) on change and every minute.
 */
import type { I18nText } from '../alerts/types.ts';
import type { StopState, TripStatus } from '../core/types.ts';
import type { StopEventRow } from '../store/store.ts';

export type Visibility = 'public' | 'invited_map' | 'invited_eta';
export type StaffRole = 'owner' | 'editor' | 'driver';

/** Access level, as private.route_access returns it: 0 none, 1 arrival times only, 2 map, 3 staff. */
export type Level = 0 | 1 | 2 | 3;

/**
 * Who published an imported operator's timetable (server#46), from its
 * timetable file (server#173). Shown wherever its routes and stops are.
 */
export interface Attribution {
  publisherName: string | null;
  publisherUrl: string | null;
  feedName: string | null;
  feedPageUrl: string | null;
  licenceId: string | null;
  licenceUrl: string | null;
  /** When the publisher last updated the timetable (ISO 8601). */
  asOf: string | null;
  timetableStartsOn: string | null;
  timetableEndsOn: string | null;
  /** The repository the feed came from, and its metadata licence. */
  /** The source (gtfs-data.jp, ODPT) and its catalogue licence; ODPT states none (server#161). */
  provider: { name: I18nText; url: string; licenceId: string | null };
  /** When Buspilot fetched the file in use (server#161). */
  obtainedAt?: string | null;
}

export interface LiveOperatorRow {
  id: string;
  slug: string;
  name: I18nText;
  timezone: string;
  defaultVisibility: Visibility;
  /** Imported operators only. */
  attribution?: Attribution | null;
  /** Imported operators with a feed key only (server#171). */
  feedKey?: string;
  /** Imported (operator.source = 'import'): its stops, patterns and trips are in the timetable file (server#173). */
  imported?: true;
}

export interface LiveRouteRow {
  id: string;
  operatorId: string;
  /** Never null since migration 20261209100000_public_links. */
  slug: string;
  name: I18nText;
  shortName: string | null;
  color: string | null;
  textColor: string | null;
  /** null = operator default. */
  visibility: Visibility | null;
  active: boolean;
  /** Imported routes of a feed with a key: `<feed key>:<GTFS id>` (server#171). */
  ref?: string;
  /** The route's feed may be handed out in bulk only to signed-in clients (server#217). */
  restricted?: true;
}

export interface LiveStopRow {
  id: string;
  operatorId: string;
  /** Never null since migration 20261209100000_public_links. */
  slug: string;
  name: I18nText;
  lon: number;
  lat: number;
  /** Imported stops of a feed with a key: `<feed key>:<GTFS id>` (server#171). */
  ref?: string;
}

export interface LivePatternRow {
  id: string;
  operatorId: string;
  routeId: string;
  /** trip_pattern.archived_at is set (server#78): staff only, serves no stop. */
  archived?: boolean;
}

export interface LivePatternStopRow {
  patternId: string;
  sequence: number;
  stopId: string;
  arrivalOffsetS: number;
  departureOffsetS: number;
}

export interface LiveTripRow {
  id: string;
  patternId: string;
  startTimeS: number;
  headsign: I18nText | null;
  /** Default vehicle (`trip.vehicle_id`), for drivers' access. */
  vehicleId: string | null;
}

export interface PlannedStopRow {
  sequence: number;
  stopId: string;
  plannedArrival: Date | null;
  plannedDeparture: Date | null;
  /** `any_order` (server#120): one of the last stops, served in any order. */
  anyOrder?: boolean;
}

export interface LiveInstanceRow {
  id: string;
  operatorId: string;
  kind: 'scheduled' | 'live';
  tripId: string | null;
  patternId: string | null;
  routeId: string | null;
  serviceDate: string;
  status: TripStatus;
  vehicleId: string | null;
  visibleUntil: Date | null;
  title: I18nText | null;
  /** Live trips on a pattern: when the trip should start (server#355); its stops' times follow from the pattern. */
  plannedStart: Date | null;
  startedAt: Date | null;
  endedAt: Date | null;
  offRouteSince: Date | null;
  stopEvents: StopEventRow[];
  /** Planned stops of a live trip without a pattern (trip_instance_stop). */
  plannedStops: PlannedStopRow[];
}

export interface LiveSnapshot {
  /** Database time the snapshot was taken. */
  loadedAt: Date;
  operators: LiveOperatorRow[];
  routes: LiveRouteRow[];
  stops: LiveStopRow[];
  patterns: LivePatternRow[];
  patternStops: LivePatternStopRow[];
  trips: LiveTripRow[];
  instances: LiveInstanceRow[];
  /** bus: a bus screen's account (server#269), never staff for private.is_staff. */
  staffRoles: { operatorId: string; userId: string; role: StaffRole; bus?: boolean }[];
  driverVehicles: { operatorId: string; userId: string; vehicleId: string }[];
  /** Active memberships only (revoked_at is null); the operator decides private.can_see_operator. */
  memberships: { deviceId: string; audienceId: string; operatorId: string }[];
  audienceRoutes: { audienceId: string; routeId: string; canSeeMap: boolean }[];
  tripAudiences: { tripInstanceId: string; audienceId: string; canSeeMap: boolean }[];
  /**
   * Follows (server#73) with their stop resolved (live_trip: the stop now at
   * the planned stop). `routeIds`: the chosen routes (scope routes);
   * `tripPatternId`: the followed trip's pattern (scope trip);
   * `audienceId`, `audienceUsesStop`: scope audience (server#122), and
   * whether a trip of the audience riders may still see plans the stop
   * (private.audience_uses_stop). Audience follows are loaded
   * for every device (they give stop access); the others only for devices
   * with logged followed stops (they matter only for follows_stop).
   */
  subscriptions: {
    deviceId: string; stopId: string; scope: 'stop' | 'routes' | 'trip' | 'live_trip' | 'audience';
    routeIds: readonly string[]; tripId: string | null; tripPatternId: string | null; tripInstanceId: string | null;
    audienceId: string | null; audienceUsesStop: boolean;
  }[];
  /** private.followed_stop_log: the first two stops per device and operator (by log order). */
  followedStops: { deviceId: string; operatorId: string; stopId: string }[];
  /**
   * Follows whose live times and alerts are paused (`subscription.live_paused_at`,
   * server#260), of every device; absent: none. Only for `me.follows`, so the
   * app reads its follows again when a pause starts or ends.
   */
  pausedFollows?: { deviceId: string; id: string }[];
  /** Earlier slugs (route_slug_history, stop_slug_history): old readable links keep resolving. */
  routeSlugHistory: { operatorId: string; slug: string; routeId: string }[];
  stopSlugHistory: { operatorId: string; slug: string; stopId: string }[];
  /** Names of readable links that work now (server#71): approved, current or earlier, of operators that have them on. */
  readableNames: { name: string; operatorId: string }[];
  /** Printed sheets (print_sheet), whose scans POST /v1/public/scans counts. */
  printSheets: { id: string; operatorId: string }[];
  /**
   * Ids of the operators Postgres has as imported now. Their rows come from
   * the timetable file (server#173), but only for these: an operator deleted
   * or claimed since the file was built is not answered from it.
   */
  importedOperatorIds: string[];
  /**
   * Short codes (public_code), the public address of a route or stop:
   * buspilot.org/r/<code>, /s/<code>. targetId null: the route or stop was
   * deleted; operatorId null: the operator was deleted.
   */
  publicCodes: PublicCodeRow[];
  /**
   * Catalog versions of Office operators (public.catalog_version, server#253);
   * an operator without a row is at 0. Only in a load of the `versions`
   * part: the hub keeps them apart from the directory.
   */
  catalogVersions?: CatalogVersionRow[];
}

/** Counters raised whenever riders' view of an operator's catalog changes (migration 20270121100000_catalog_versions.sql). */
export interface CatalogVersions {
  /** Patterns, pattern stops, trips, calendars and their exceptions, shapes. */
  timetable: number;
  /** The operator's rider-facing columns, its links, routes and stops. */
  places: number;
  /** Published posts. */
  posts: number;
}

export interface CatalogVersionRow extends CatalogVersions {
  operatorId: string;
}

export interface PublicCodeRow {
  code: string;
  kind: 'route' | 'stop';
  operatorId: string | null;
  targetId: string | null;
  revoked: boolean;
}

/** The latest fix of a vehicle, as processed by the engine. Never written to logs. */
export interface VehicleFix {
  vehicleId: string;
  operatorId: string;
  /** The active trip the engine linked this fix to (as vehicle_state.trip_instance_id). */
  tripInstanceId: string | null;
  lon: number;
  lat: number;
  speedKmh: number;
  heading: number | null;
  accuracyM: number | null;
  at: Date;
}

/**
 * Parts of the snapshot, reloaded separately after a change notification:
 * schedule (names, slugs and slug history, short codes, patterns, trips, printed sheets), access (staff, drivers,
 * memberships, audiences), trips (trip instances with stop events and planned
 * stops), follows (subscriptions and the followed-stop log; only reloaded
 * periodically, see the migration), versions (catalog versions per Office
 * operator, server#253).
 */
export type LivePart = 'schedule' | 'access' | 'trips' | 'follows' | 'versions';
export const LIVE_PARTS: readonly LivePart[] = ['schedule', 'access', 'trips', 'follows', 'versions'];

/**
 * The parts the live API needs to answer anything; `versions` is not one of
 * them: it is loaded on its own, and only GET /v1/live/catalog-versions
 * waits for it (server#253).
 */
export const CORE_PARTS: readonly LivePart[] = ['schedule', 'access', 'trips', 'follows'];

/**
 * Reloaded by the safety net every `LIVE_RELOAD_SECONDS`: access decides who
 * may see what, follows is not notified. Both are small.
 */
export const FAST_PARTS: readonly LivePart[] = ['access', 'follows'];
/**
 * Most of the rows; their rows and trip status changes are notified, tracked
 * trips' progress comes from the engine: the safety net reloads them only
 * every `LIVE_SLOW_RELOAD_SECONDS` (server#239). Versions are tiny but
 * notified like the schedule, and the counters only tell apps when to reload
 * (they never decide access), so they are reloaded as rarely (server#253).
 */
export const SLOW_PARTS: readonly LivePart[] = ['schedule', 'trips', 'versions'];

/**
 * Which part a notifying table belongs to (payload of buspilot_live: the
 * table, or `trip_instance:<id>` for one trip instance, server#241). Unknown
 * tables reload everything; null: no part (only the engine's timetables,
 * TIMETABLE_TABLES in hub.ts).
 */
export const PART_OF_TABLE: Readonly<Record<string, LivePart | null>> = {
  operator: 'schedule', route: 'schedule', stop: 'schedule', trip_pattern: 'schedule', pattern_stop: 'schedule', trip: 'schedule',
  route_slug_history: 'schedule', stop_slug_history: 'schedule', readable_link: 'schedule', readable_link_name: 'schedule', print_sheet: 'schedule',
  public_code: 'schedule',
  staff_role: 'access', driver_vehicle: 'access', membership: 'access', audience_route: 'access', trip_instance_audience: 'access',
  trip_instance: 'trips', trip_instance_stop: 'trips',
  catalog_version: 'versions',
  // The live directory holds no shapes; the engine's cache does (server#264).
  shape: null,
  // Its trigger stays, but no public address has the operator's slug (server#71).
  operator_slug_history: null,
  // Not notified by the current migration; mapped in case an older trigger exists.
  subscription: 'follows', subscription_route: 'follows', followed_stop_log: 'follows',
};

/** A loaded snapshot part: `loadedAt` plus the fields of the parts asked for. */
export type LiveSnapshotPart = Pick<LiveSnapshot, 'loadedAt'> & Partial<Omit<LiveSnapshot, 'loadedAt'>>;

export interface LiveStore {
  /** Loads the given parts (default: all). */
  loadLiveSnapshot(parts?: readonly LivePart[]): Promise<LiveSnapshotPart>;
  /**
   * Loads the trip instances with these ids that the trips part would load
   * now, with their stop events and planned stops (server#241). An id not
   * returned is no longer in the trips part (deleted, or outside its window).
   */
  loadLiveInstances(ids: readonly string[]): Promise<LiveInstanceRow[]>;
  /** Calls `onChange(payload)` when the database notifies a change (channel buspilot_live). Resolves to an unlisten function. */
  listenLiveChanges(onChange: (payload: string) => void, onReconnect: () => void): Promise<() => Promise<void>>;
}

export type { StopState, TripStatus };
