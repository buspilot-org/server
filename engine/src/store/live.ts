/**
 * Database reads of the live API (src/live/): the snapshot of names, slugs,
 * schedule, trip instances around today and the access tables, in parts so a
 * change notification reloads only what its table affects (and single trip
 * instances by id, server#241), and the change notifications on channel
 * `buspilot_live` (migrations 20261127100000_live_api.sql,
 * 20270120100000_live_trip_instance_ids.sql,
 * 20270121100000_catalog_versions.sql).
 *
 * LISTEN needs a direct or session-mode connection: through Supavisor's
 * transaction mode (port 6543) notifications never arrive.
 */
import type postgres from 'postgres';
import type { I18nText } from '../alerts/types.ts';
import type { StopState, TripStatus } from '../core/types.ts';
import type { LiveInstanceRow, LiveOperatorRow, LivePart, LiveRouteRow, LiveSnapshotPart, LiveStopRow, StaffRole, Visibility } from '../live/types.ts';
import type { Interner } from './intern.ts';
import { NO_IDS, interner, jsonInterner } from './intern.ts';
import { office } from './scope.ts';

export const LIVE_CHANNEL = 'buspilot_live';

type Tx = postgres.TransactionSql;

/**
 * Office operators' schedules, on every load. Imported operators are not
 * read from Postgres: the live directory takes them from the timetable file
 * (server#173, timetables/directory.ts); only their ids are read, so an
 * operator deleted or claimed since the file was built drops out at the next
 * reload. Names of readable links and
 * printed sheets: all of them (small, made in Office); short codes of
 * deleted operators (tombstones) too.
 * Short codes are two reads joined by `union all`, not one `or`: with the
 * `or`, Postgres checks every code (most are imported operators' codes by
 * ref) instead of using the operator index (server#245).
 */
async function loadSchedule(tx: Tx, i: Interner): Promise<Partial<LiveSnapshotPart>> {
  const where = (column: string): postgres.Fragment => office(tx, column);
  const [operators, routes, stops, patterns, patternStops, trips, routeHistory, stopHistory, codes, readableNames, sheets, imported] = await Promise.all([
    tx<{ id: string; slug: string; name: I18nText; timezone: string; default_visibility: Visibility }[]>`
      select o.id, o.slug, o.name, o.timezone, o.default_visibility from public.operator o
       where o.source = 'office'`,
    tx<{
      id: string; operator_id: string; slug: string; name: I18nText; short_name: string | null;
      color: string | null; text_color: string | null; visibility: Visibility | null; active: boolean;
    }[]>`
      select r.id, r.operator_id, r.slug, r.name, r.short_name, r.color, r.text_color, r.visibility, r.active
        from public.route r
       where ${where('r.operator_id')}`,
    tx<{ id: string; operator_id: string; slug: string; name: I18nText; lon: number; lat: number }[]>`
      select s.id, s.operator_id, s.slug, s.name,
             extensions.st_x(s.location::extensions.geometry) as lon,
             extensions.st_y(s.location::extensions.geometry) as lat
        from public.stop s
       where ${where('s.operator_id')}`,
    tx<{ id: string; operator_id: string; route_id: string; archived: boolean }[]>`
      select p.id, p.operator_id, p.route_id, p.archived_at is not null as archived
        from public.trip_pattern p
       where ${where('p.operator_id')}`,
    tx<{ pattern_id: string; stop_sequence: number; stop_id: string; arrival_offset: number; departure_offset: number }[]>`
      select ps.pattern_id, ps.stop_sequence, ps.stop_id, ps.arrival_offset, ps.departure_offset
        from public.pattern_stop ps
       where ${where('ps.operator_id')}`,
    tx<{ id: string; pattern_id: string; start_time: number; headsign: I18nText | null; vehicle_id: string | null }[]>`
      select t.id, t.pattern_id, t.start_time, t.headsign, t.vehicle_id
        from public.trip t
       where ${where('t.operator_id')}`,
    tx<{ operator_id: string; slug: string; route_id: string }[]>`
      select h.operator_id, h.slug, h.route_id
        from public.route_slug_history h
       where ${where('h.operator_id')}`,
    tx<{ operator_id: string; slug: string; stop_id: string }[]>`
      select h.operator_id, h.slug, h.stop_id
        from public.stop_slug_history h
       where ${where('h.operator_id')}`,
    tx<{ code: string; kind: 'route' | 'stop'; operator_id: string | null; target_id: string | null; revoked: boolean }[]>`
      select c.code, c.kind, c.operator_id, coalesce(c.route_id, c.stop_id) as target_id, c.revoked_at is not null as revoked
        from public.public_code c
       where ${where('c.operator_id')}
      union all
      select c.code, c.kind, c.operator_id, coalesce(c.route_id, c.stop_id) as target_id, c.revoked_at is not null as revoked
        from public.public_code c
       where c.operator_id is null`,
    tx<{ name: string; operator_id: string }[]>`
      select n.name, n.operator_id
        from public.readable_link_name n
        join public.readable_link l on l.operator_id = n.operator_id
       where l.enabled and n.state = 'approved'`,
    tx<{ id: string; operator_id: string }[]>`
      select id, operator_id from public.print_sheet`,
    tx<{ id: string }[]>`
      select id from public.operator where source = 'import'`,
  ]);
  const text = jsonInterner();
  return {
    operators: operators.map((o): LiveOperatorRow => ({
      id: o.id, slug: o.slug, name: o.name, timezone: o.timezone, defaultVisibility: o.default_visibility,
    })),
    routes: routes.map((r): LiveRouteRow => ({
      id: r.id, operatorId: r.operator_id, slug: r.slug, name: r.name, shortName: r.short_name,
      color: r.color, textColor: r.text_color, visibility: r.visibility, active: r.active,
    })),
    stops: stops.map((s): LiveStopRow => ({ id: s.id, operatorId: s.operator_id, slug: s.slug, name: s.name, lon: s.lon, lat: s.lat })),
    patterns: patterns.map((p) => ({ id: p.id, operatorId: p.operator_id, routeId: p.route_id, archived: p.archived })),
    patternStops: patternStops.map((p) => ({
      patternId: i(p.pattern_id), sequence: p.stop_sequence, stopId: i(p.stop_id), arrivalOffsetS: p.arrival_offset, departureOffsetS: p.departure_offset,
    })),
    trips: trips.map((t) => ({ id: t.id, patternId: i(t.pattern_id), startTimeS: t.start_time, headsign: text(t.headsign), vehicleId: i(t.vehicle_id) })),
    routeSlugHistory: routeHistory.map((h) => ({ operatorId: h.operator_id, slug: h.slug, routeId: h.route_id })),
    stopSlugHistory: stopHistory.map((h) => ({ operatorId: h.operator_id, slug: h.slug, stopId: h.stop_id })),
    publicCodes: codes.map((c) => ({ code: c.code, kind: c.kind, operatorId: c.operator_id, targetId: c.target_id, revoked: c.revoked })),
    readableNames: readableNames.map((n) => ({ name: n.name, operatorId: n.operator_id })),
    printSheets: sheets.map((p) => ({ id: p.id, operatorId: p.operator_id })),
    importedOperatorIds: imported.map((o) => o.id),
  };
}

async function loadAccess(tx: Tx, i: Interner): Promise<Partial<LiveSnapshotPart>> {
  const [staff, drivers, memberships, audienceRoutes, tripAudiences] = await Promise.all([
    tx<{ operator_id: string; user_id: string; role: StaffRole; bus: boolean }[]>`
      select sr.operator_id, sr.user_id, sr.role,
             exists (select 1 from private.bus_account b where b.user_id = sr.user_id) as bus
        from public.staff_role sr`,
    tx<{ operator_id: string; user_id: string; vehicle_id: string }[]>`
      select operator_id, user_id, vehicle_id from public.driver_vehicle`,
    tx<{ device_id: string; audience_id: string; operator_id: string }[]>`
      select device_id, audience_id, operator_id from public.membership where revoked_at is null`,
    tx<{ audience_id: string; route_id: string; can_see_map: boolean }[]>`
      select audience_id, route_id, can_see_map from public.audience_route`,
    tx<{ trip_instance_id: string; audience_id: string; can_see_map: boolean }[]>`
      select trip_instance_id, audience_id, can_see_map from public.trip_instance_audience`,
  ]);
  return {
    staffRoles: staff.map((s) => ({ operatorId: s.operator_id, userId: s.user_id, role: s.role, bus: s.bus })),
    driverVehicles: drivers.map((d) => ({ operatorId: d.operator_id, userId: d.user_id, vehicleId: d.vehicle_id })),
    memberships: memberships.map((m) => ({ deviceId: i(m.device_id), audienceId: i(m.audience_id), operatorId: i(m.operator_id) })),
    audienceRoutes: audienceRoutes.map((a) => ({ audienceId: i(a.audience_id), routeId: i(a.route_id), canSeeMap: a.can_see_map })),
    tripAudiences: tripAudiences.map((a) => ({ tripInstanceId: i(a.trip_instance_id), audienceId: i(a.audience_id), canSeeMap: a.can_see_map })),
  };
}

/**
 * The trip instances the trips part holds, one condition per reason: those
 * around today, plus every one the access rules can look at: active ones,
 * planned ones from yesterday on and those ended within a day
 * (stop_access), and those with a subscription (follows_stop). Each
 * condition has an index (server#241: trip_instance_service_date_trip_id_key,
 * trip_instance_active_idx, trip_instance_planned_date_idx,
 * trip_instance_ended_at_idx, subscription_trip_instance_stop_idx).
 */
function tripsPartConditions(tx: Tx): postgres.Fragment[] {
  return [
    tx`ti.service_date between current_date - 2 and current_date + 2`,
    tx`ti.status = 'active'`,
    tx`ti.status = 'planned' and ti.service_date >= current_date - 1`,
    tx`ti.ended_at > now() - interval '1 day'`,
    tx`ti.id in (select s.trip_instance_id from public.subscription s where s.trip_instance_id is not null)`,
  ];
}

/**
 * The whole trips part: a union of one index scan per condition. The same
 * conditions OR'd in one `where` scan all of trip_instance (server#241).
 * Exported for the db test of its plan.
 */
export function wholeTripsPart(tx: Tx): postgres.Fragment {
  const branches = tripsPartConditions(tx).map((c) => tx`select ti.id from public.trip_instance ti where ${c}`);
  // `union all`: the `in` is a semi-join, duplicates do no harm.
  const union = branches.slice(1).reduce((acc, b) => tx`${acc} union all ${b}`, branches[0] ?? tx`select null::uuid`);
  return tx`ti.id in (${union})`;
}

/** These ids, if the trips part holds them (the conditions OR'd: the primary key finds the rows). */
function idsInTripsPart(tx: Tx, ids: readonly string[]): postgres.Fragment {
  const any = tripsPartConditions(tx).reduce((acc, c) => tx`${acc} or (${c})`, tx`false`);
  return tx`ti.id = any(${[...ids]}::uuid[]) and (${any})`;
}

/**
 * Trip instances selected by `selection` (wholeTripsPart, idsInTripsPart),
 * with their planned stops and stop events. Stop events only of instances
 * the live views can show (views.ts isCurrent, isFuture): active ones and
 * those of the operator's today or later (a planned trip of yesterday's
 * service day still to come has none yet; for one cancelled on the way the
 * engine's own state has them). Finished trips of earlier days
 * are in the part for the access rules, not for their events (server#241).
 */
async function loadInstances(tx: Tx, selection: postgres.Fragment, i: Interner = interner()): Promise<LiveInstanceRow[]> {
  const instances = await tx<{
    id: string; operator_id: string; kind: 'scheduled' | 'live'; trip_id: string | null; pattern_id: string | null;
    route_id: string | null; service_date: string; status: TripStatus; vehicle_id: string | null;
    visible_until: Date | null; title: I18nText | null; started_at: Date | null; ended_at: Date | null;
    planned_start: Date | null; off_route_since: Date | null; shown: boolean;
  }[]>`
    select ti.id, ti.operator_id, ti.kind, ti.trip_id, ti.pattern_id, ti.route_id, ti.service_date::text as service_date,
           ti.status, ti.vehicle_id, ti.visible_until, ti.title, ti.planned_start, ti.started_at, ti.ended_at, ti.off_route_since,
           (ti.status = 'active' or ti.service_date >= (now() at time zone o.timezone)::date) as shown
      from public.trip_instance ti
      join public.operator o on o.id = ti.operator_id
     where ${selection}`;
  if (instances.length === 0) return [];
  const ids = instances.map((i) => i.id);
  const shownIds = instances.filter((i) => i.shown).map((i) => i.id);
  const [events, planned] = await Promise.all([
    tx<{
      trip_instance_id: string; stop_sequence: number; state: StopState; eta: Date | null;
      arrived_at: Date | null; departed_at: Date | null; passed_at: Date | null;
    }[]>`
      select trip_instance_id, stop_sequence, state, eta, arrived_at, departed_at, passed_at
        from public.stop_event
       where trip_instance_id = any(${shownIds}::uuid[])
         -- Blank rows (planned trips) read like missing ones (views.ts); skipping them saves most of the rows (server#239).
         and not (state = 'upcoming' and eta is null and arrived_at is null and departed_at is null and passed_at is null)`,
    tx<{ trip_instance_id: string; stop_sequence: number; stop_id: string; planned_arrival: Date | null; planned_departure: Date | null; any_order: boolean }[]>`
      select trip_instance_id, stop_sequence, stop_id, planned_arrival, planned_departure, any_order
        from public.trip_instance_stop where trip_instance_id = any(${ids}::uuid[])`,
  ]);
  const eventsBy = new Map<string, LiveInstanceRow['stopEvents']>();
  for (const e of events) {
    const list = eventsBy.get(e.trip_instance_id) ?? [];
    list.push({ sequence: e.stop_sequence, state: i(e.state), eta: e.eta, arrivedAt: e.arrived_at, departedAt: e.departed_at, passedAt: e.passed_at });
    eventsBy.set(e.trip_instance_id, list);
  }
  const plannedBy = new Map<string, LiveInstanceRow['plannedStops']>();
  for (const p of planned) {
    const list = plannedBy.get(p.trip_instance_id) ?? [];
    list.push({ sequence: p.stop_sequence, stopId: i(p.stop_id), plannedArrival: p.planned_arrival, plannedDeparture: p.planned_departure, anyOrder: p.any_order });
    plannedBy.set(p.trip_instance_id, list);
  }
  return instances.map((r) => ({
    id: r.id, operatorId: i(r.operator_id), kind: i(r.kind), tripId: r.trip_id, patternId: i(r.pattern_id), routeId: i(r.route_id),
    serviceDate: i(r.service_date), status: i(r.status), vehicleId: i(r.vehicle_id), visibleUntil: r.visible_until, title: r.title,
    plannedStart: r.planned_start, startedAt: r.started_at, endedAt: r.ended_at, offRouteSince: r.off_route_since,
    stopEvents: eventsBy.get(r.id) ?? [],
    plannedStops: (plannedBy.get(r.id) ?? []).sort((a, b) => a.sequence - b.sequence),
  }));
}

async function loadTrips(tx: Tx, i: Interner): Promise<Partial<LiveSnapshotPart>> {
  return { instances: await loadInstances(tx, wholeTripsPart(tx), i) };
}

async function loadFollows(tx: Tx, i: Interner, deviceIds?: readonly string[]): Promise<Partial<LiveSnapshotPart>> {
  // deviceIds: only those devices' follows (the change log reads a changed device's, server#283).
  const ids = deviceIds ? [...deviceIds] : null;
  const onlyS = ids ? tx`and s.device_id = any(${ids}::uuid[])` : tx``;
  const onlyL = ids ? tx`and l.device_id = any(${ids}::uuid[])` : tx``;
  // Only devices with logged followed stops can see a stop location through
  // a subscription (private.follows_stop).
  const [subscriptions, followed, paused] = await Promise.all([
    tx<{
      device_id: string; stop_id: string; scope: 'stop' | 'routes' | 'trip' | 'live_trip' | 'audience'; route_ids: string[];
      trip_id: string | null; trip_pattern_id: string | null; trip_instance_id: string | null;
      audience_id: string | null; audience_uses_stop: boolean;
    }[]>`
      select s.device_id, s.stop_id, s.scope::text as scope,
             coalesce((select array_agg(sr.route_id) from public.subscription_route sr where sr.subscription_id = s.id), '{}') as route_ids,
             s.trip_id, t.pattern_id as trip_pattern_id, null::uuid as trip_instance_id,
             s.audience_id,
             -- private.audience_uses_stop
             s.scope = 'audience' and exists (
               select 1
                 from public.trip_instance_stop tis
                 join public.trip_instance_audience tia
                   on tia.trip_instance_id = tis.trip_instance_id and tia.audience_id = s.audience_id
                 join public.trip_instance ti on ti.id = tis.trip_instance_id
                where tis.operator_id = s.operator_id and tis.stop_id = s.stop_id
                  and (ti.visible_until is null or ti.visible_until > now())) as audience_uses_stop
        from public.subscription s
        left join public.trip t on t.id = s.trip_id
       where s.scope <> 'live_trip'
         and s.stop_id is not null -- follows by ref (server#174) have no live alerts
         and (s.scope = 'audience' or exists (select 1 from private.followed_stop_log l where l.device_id = s.device_id))
         ${onlyS}
      union all
      select s.device_id, tis.stop_id, s.scope::text, '{}'::uuid[], null::uuid, null::uuid, s.trip_instance_id, null::uuid, false
        from public.subscription s
        join public.trip_instance_stop tis
          on tis.operator_id = s.operator_id and tis.trip_instance_id = s.trip_instance_id and tis.stop_sequence = s.stop_sequence
       where exists (select 1 from private.followed_stop_log l where l.device_id = s.device_id)
         ${onlyS}`,
    tx<{ device_id: string; operator_id: string; stop_id: string }[]>`
      select device_id, operator_id, stop_id
        from (select l.device_id, l.operator_id, l.stop_id,
                     row_number() over (partition by l.device_id, l.operator_id order by l.id) as rank
                from private.followed_stop_log l
               where true ${onlyL}) x
       where rank <= 2`,
    tx<{ device_id: string; id: string }[]>`
      select s.device_id, s.id from public.subscription s where s.live_paused_at is not null ${onlyS}`,
  ]);
  return {
    subscriptions: subscriptions.map((s) => ({
      deviceId: i(s.device_id), stopId: i(s.stop_id), scope: i(s.scope), routeIds: s.route_ids.length === 0 ? NO_IDS : s.route_ids.map(i), tripId: i(s.trip_id),
      tripPatternId: i(s.trip_pattern_id), tripInstanceId: i(s.trip_instance_id),
      audienceId: i(s.audience_id), audienceUsesStop: s.audience_uses_stop,
    })),
    followedStops: followed.map((f) => ({ deviceId: i(f.device_id), operatorId: i(f.operator_id), stopId: i(f.stop_id) })),
    pausedFollows: paused.map((f) => ({ deviceId: i(f.device_id), id: f.id })),
  };
}

/**
 * Catalog versions (server#253): one row per Office operator whose catalog
 * changed since the migration. Bigints arrive as strings; they stay far
 * below 2^53.
 */
async function loadVersions(tx: Tx): Promise<Partial<LiveSnapshotPart>> {
  const rows = await tx<{ operator_id: string; timetable: string; places: string; posts: string }[]>`
    select operator_id, timetable, places, posts from public.catalog_version`;
  return {
    catalogVersions: rows.map((r) => ({
      operatorId: r.operator_id, timetable: Number(r.timetable), places: Number(r.places), posts: Number(r.posts),
    })),
  };
}

const LOADERS: Record<LivePart, (tx: Tx, i: Interner) => Promise<Partial<LiveSnapshotPart>>> = {
  schedule: loadSchedule,
  access: loadAccess,
  trips: loadTrips,
  follows: loadFollows,
  versions: loadVersions,
};

/** The follows part of some devices only (the change log, server#283). */
export async function loadDeviceFollows(sql: postgres.Sql, deviceIds: readonly string[]): Promise<Partial<LiveSnapshotPart>> {
  return sql.begin('isolation level repeatable read read only', (tx) => loadFollows(tx, interner(), deviceIds));
}

/**
 * Loads the given parts (default: all) in one repeatable-read transaction, so
 * they are from the same moment.
 */
export async function loadLiveSnapshot(sql: postgres.Sql, parts: readonly LivePart[]): Promise<LiveSnapshotPart> {
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    // A hung load must not block every later reload.
    await tx`set local statement_timeout = '30s'`;
    const [clock] = await tx<{ now: Date }[]>`select now() as now`;
    // One pool for all parts: the same ids appear in several.
    const i = interner();
    const loaded = await Promise.all([...new Set(parts)].map((p) => LOADERS[p](tx, i)));
    return Object.assign({ loadedAt: clock?.now ?? new Date() }, ...loaded) as LiveSnapshotPart;
  });
}

/**
 * The trip instances with these ids that the trips part would load now, in
 * one repeatable-read transaction (server#241). Ids not returned are gone
 * from the trips part.
 */
export async function loadLiveInstances(sql: postgres.Sql, ids: readonly string[]): Promise<LiveInstanceRow[]> {
  if (ids.length === 0) return [];
  return sql.begin('isolation level repeatable read read only', async (tx) => {
    await tx`set local statement_timeout = '30s'`;
    return loadInstances(tx, idsInTripsPart(tx, ids));
  });
}

/**
 * LISTEN on buspilot_live. `onChange` gets the payload: the table name, or
 * `trip_instance:<id>` (migration 20270120100000_live_trip_instance_ids.sql);
 * `onConnect` runs on every (re)connect, as notifications may have been
 * missed meanwhile.
 */
export async function listenLiveChanges(sql: postgres.Sql, onChange: (payload: string) => void, onConnect: () => void): Promise<() => Promise<void>> {
  const req = await sql.listen(LIVE_CHANNEL, (payload) => { onChange(payload); }, () => { onConnect(); });
  return () => req.unlisten();
}
