/**
 * Postgres store (postgres.js, direct connection with a role that bypasses
 * RLS, as the service role does).
 *
 * All writes are idempotent, so a retried position or a replay after a
 * restart cannot move anything backwards:
 * - progress_m only grows (`greatest`), trip status only moves
 *   planned → active → completed;
 * - only the vehicle that runs a trip writes to it: a cancelled or completed
 *   trip, or one another vehicle runs, gets no progress, stop events or
 *   ETAs, and vehicle_state does not link to it;
 * - stop events only move forward (`state < new state`), final states stay;
 * - vehicle_state only takes newer fixes, and stores coordinates only on a
 *   trip or after it until its window closes (privacy windows; the
 *   database checks this too). A phase whose trip the database does not
 *   link (another vehicle runs it, it was cancelled) is written as off_duty.
 */
import postgres from 'postgres';
import type { AlertStore, CrewNoticePush, CrewPushStore, CrewShiftPush, NewsStore, PausePush, PostDelivery, RetentionStore, RetentionWarning, DeliveryClaim, DeviceTarget, FollowNotice, FollowSchedule, FollowScope, FollowSet, I18nText } from '../alerts/types.ts';
import { NOTICE_PAGE } from '../alerts/types.ts';
import type { ApiKeyMail, ApiKeyMailKind, ApiKeyMailStore, SupportMail, SupportMailKind, SupportMailStore, TimetableEndMail, TimetableEndMailStore } from '../mail/types.ts';
import type { RecentPositionWrite, StopState, TripStatus, VehiclePhase, VehicleStateWrite, Writes } from '../core/types.ts';
import { ENDED_SHIFT_LATE_S, MAX_SHIFT_S, SHORT_STAY_S } from '../core/shifts.ts';
import { offDutyState } from '../core/types.ts';
import type { ScanStore, SheetScanRow } from '../live/scans.ts';
import type { LiveInstanceRow, LivePart, LiveSnapshotPart, LiveStore } from '../live/types.ts';
import { LIVE_PARTS } from '../live/types.ts';
import { listenLiveChanges, loadLiveInstances, loadLiveSnapshot } from './live.ts';
import { dateInterner, interner, jsonInterner } from './intern.ts';
import { groupInto, office } from './scope.ts';
import type {
  EndedShiftRow, InstanceRow, LeftBusRow, OperatorRow, PatternRow, PatternStopRow, PersistResult, PhoneHealthEvent, PhoneHealthStore, PlannedStopRow, ShapeRow, ShiftRow, SnapshotRows, StaffStore, StopEventRow, Store, VehicleAccess,
  VehicleDeviceRow,
} from './store.ts';

/** Shared by every trip instance row without stop events or planned stops (server#323): rows are replaced, never changed in place. */
const NO_STOP_EVENTS: readonly StopEventRow[] = Object.freeze([]);
const NO_PLANNED_STOPS: readonly PlannedStopRow[] = Object.freeze([]);

type Sql = postgres.Sql;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Follows read per batch (server#324). */
const FOLLOW_BATCH = 5000;

export class PgStore implements Store, AlertStore, RetentionStore, NewsStore, CrewPushStore, SupportMailStore, ApiKeyMailStore, TimetableEndMailStore, LiveStore, StaffStore, ScanStore, PhoneHealthStore {
  readonly sql: Sql;

  constructor(databaseUrl: string, options: { max?: number } = {}) {
    this.sql = postgres(databaseUrl, {
      max: options.max ?? 5,
      onnotice: () => undefined,
      // UTC like Supabase's default: the live API's access rules use
      // current_date in UTC (private.stop_access), as the snapshot query does.
      connection: { application_name: 'buspilot-engine', TimeZone: 'UTC' },
    });
  }

  async vehicleAccess(userId: string, vehicleId: string): Promise<VehicleAccess | null> {
    if (!UUID.test(vehicleId) || !UUID.test(userId)) return null;
    const [row] = await this.sql<{ operator_id: string; shift_id: string | null; allowed: boolean }[]>`
      select v.operator_id, s.id as shift_id,
             exists (
               select 1 from public.staff_role sr
                where sr.operator_id = v.operator_id and sr.user_id = ${userId}::uuid and sr.role in ('owner', 'editor')
             )
             or exists (
               select 1 from public.shift_crew c
                 join public.staff_role sr on sr.operator_id = c.operator_id and sr.user_id = c.user_id
                where c.shift_id = s.id and c.user_id = ${userId}::uuid and c.left_at is null
             )
             or exists (
               select 1 from public.driver_vehicle dv
                where dv.operator_id = v.operator_id and dv.vehicle_id = v.id and dv.user_id = ${userId}::uuid
             ) as allowed
        from public.vehicle v
        left join lateral (
          select o.id from public.shift o
           where o.vehicle_id = v.id and o.ended_at is null
           order by exists (select 1 from public.shift_crew oc
                             where oc.shift_id = o.id and oc.user_id = ${userId}::uuid and oc.left_at is null) desc, o.started_at, o.id
           limit 1
        ) s on true
       where v.id = ${vehicleId}::uuid`;
    return row ? { operatorId: row.operator_id, openShiftId: row.shift_id, allowed: row.allowed } : null;
  }

  async canEditOperator(userId: string, operatorId: string): Promise<boolean> {
    if (!UUID.test(operatorId) || !UUID.test(userId)) return false;
    const [row] = await this.sql<{ ok: boolean }[]>`
      select exists (
        select 1 from public.staff_role
         where operator_id = ${operatorId}::uuid and user_id = ${userId}::uuid and role in ('owner', 'editor')
      ) as ok`;
    return row?.ok ?? false;
  }

  async keepPhoneHealth(userId: string, deviceId: string, events: readonly PhoneHealthEvent[]): Promise<number> {
    if (!UUID.test(userId) || events.length === 0) return 0;
    const rows = events.map((e) => ({ id: e.id, at: e.at.toISOString(), payload: e.payload }));
    // The shift is found from the database, not from the engine's memory: who drove it counts, too.
    const result = await this.sql`
      insert into public.vehicle_event (vehicle_id, id, operator_id, type, occurred_at, payload)
      select b.vehicle_id, e.id, b.operator_id, 'device_health', e.at, e.payload
        from jsonb_to_recordset(${this.sql.json(rows)}) as e(id uuid, at timestamptz, payload jsonb)
        cross join lateral (
          select s.operator_id, x.vehicle_id
            from public.shift_crew c
            join public.shift s on s.id = c.shift_id
            join public.staff_role sr on sr.operator_id = c.operator_id and sr.user_id = c.user_id
            cross join lateral private.shift_stretches(s.id) x
           where c.user_id = ${userId}::uuid and c.role = 'driver' and c.tracking
             and s.tracking_device_id = ${deviceId} and not s.bus_screen
             and (s.ended_at is null or s.ended_at > now() - make_interval(secs => ${ENDED_SHIFT_LATE_S}))
             and x.vehicle_id is not null
             -- The first reading comes with the start, by the phone's clock and in whole seconds.
             and e.at >= s.started_at - interval '2 minutes' and x.from_at <= greatest(e.at, s.started_at)
             and (x.left_at is null or e.at <= x.left_at)
           order by x.from_at <= e.at desc, x.from_at desc
           limit 1
        ) b
      on conflict do nothing`;
    return result.count;
  }

  async ping(): Promise<void> {
    await this.sql`select 1`;
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }

  loadLiveSnapshot(parts?: readonly LivePart[]): Promise<LiveSnapshotPart> {
    return loadLiveSnapshot(this.sql, parts ?? LIVE_PARTS);
  }

  loadLiveInstances(ids: readonly string[]): Promise<LiveInstanceRow[]> {
    return loadLiveInstances(this.sql, ids);
  }

  listenLiveChanges(onChange: (payload: string) => void, onConnect: () => void): Promise<() => Promise<void>> {
    return listenLiveChanges(this.sql, onChange, onConnect);
  }

  async loadShifts(): Promise<ShiftRow[]> {
    const rows = await this.sql<{
      id: string; operator_id: string; vehicle_id: string; tracking_device_id: string | null; started_at: Date; planned_end_at: Date | null;
      received_at: Date | null; vehicle_since: Date | null; vehicle_active: boolean; crew_key: string | null;
    }[]>`
      select s.id, s.operator_id, s.vehicle_id, s.tracking_device_id, s.started_at, ps.ends_at as planned_end_at,
             case when s.started_offline then s.created_at end as received_at,
             (select max(vc.changed_at) from public.shift_vehicle_change vc where vc.shift_id = s.id) as vehicle_since,
             v.active as vehicle_active,
             (select string_agg(c.user_id::text || ':' || c.role::text || ':' || c.tracking::text, ',' order by c.user_id)
                from public.shift_crew c where c.shift_id = s.id and c.left_at is null) as crew_key
        from public.shift s
        join public.vehicle v on v.id = s.vehicle_id
        left join public.planned_shift ps on ps.id = s.planned_shift_id
       where s.ended_at is null
       order by s.started_at, s.id`;
    return rows.map((r) => ({
      id: r.id, operatorId: r.operator_id, vehicleId: r.vehicle_id, deviceId: r.tracking_device_id, startedAt: r.started_at,
      plannedEndAt: r.planned_end_at, receivedAt: r.received_at, vehicleSince: r.vehicle_since, vehicleActive: r.vehicle_active, crewKey: r.crew_key ?? '',
    }));
  }

  async loadEndedShifts(): Promise<EndedShiftRow[]> {
    const rows = await this.sql<{
      id: string; operator_id: string; vehicle_id: string; tracking_device_id: string; started_at: Date; ended_at: Date; automatic: boolean; vehicle_since: Date | null;
    }[]>`
      select s.id, s.operator_id, s.vehicle_id, s.tracking_device_id, s.started_at, s.ended_at,
             s.ended_how is not distinct from 'automatic' as automatic,
             (select max(vc.changed_at) from public.shift_vehicle_change vc where vc.shift_id = s.id) as vehicle_since
        from public.shift s
       where s.ended_at > now() - make_interval(secs => ${ENDED_SHIFT_LATE_S})
         and s.tracking_device_id is not null
         -- A bus screen revoked or replaced since (server#274): its ID no longer tracks.
         and (s.tracking_device_id not like 'bps-%'
              or exists (select 1 from public.bus_screen b where b.device_id = s.tracking_device_id))`;
    return rows.map((r) => ({
      id: r.id, operatorId: r.operator_id, vehicleId: r.vehicle_id, deviceId: r.tracking_device_id, startedAt: r.started_at, endedAt: r.ended_at,
      automatic: r.automatic, vehicleSince: r.vehicle_since,
    }));
  }

  async loadLeftBuses(): Promise<LeftBusRow[]> {
    // An ended shift's late positions: up to a day after its end, and from as long as a shift may last before.
    const since = ENDED_SHIFT_LATE_S + MAX_SHIFT_S;
    const rows = await this.sql<{ shift_id: string; vehicle_id: string; from_at: Date; left_at: Date }[]>`
      select c.shift_id, b.vehicle_id, b.from_at, b.left_at
        from (select shift_id, max(changed_at) as last_change from public.shift_vehicle_change
               where changed_at > now() - make_interval(secs => ${since}) group by shift_id) c
        cross join lateral private.shift_stretches(c.shift_id) b
       -- The stretch after the last change is the shift's own (loadShifts, loadEndedShifts).
       where b.vehicle_id is not null and b.from_at < c.last_change
         and b.left_at > b.from_at and b.left_at > now() - make_interval(secs => ${since})`;
    return rows.map((r) => ({ shiftId: r.shift_id, vehicleId: r.vehicle_id, from: r.from_at, to: r.left_at }));
  }

  async loadVehicleDevices(): Promise<VehicleDeviceRow[]> {
    const rows = await this.sql<{ id: string; traccar_device_id: string | null; sign_in_required: boolean }[]>`
      select id, traccar_device_id, sign_in_required from public.vehicle where active`;
    return rows.map((r) => ({ id: r.id, deviceId: r.traccar_device_id, signInRequired: r.sign_in_required }));
  }

  async endShift(shiftId: string, at: Date): Promise<boolean> {
    const rows = await this.sql<{ id: string }[]>`
      with ended as (
        update public.shift
           set ended_at = greatest(${at}::timestamptz, started_at), ended_how = 'automatic'
         where id = ${shiftId} and ended_at is null
        returning id, ended_at
      ), crew as (
        update public.shift_crew c
           set left_at = greatest(e.ended_at, c.joined_at)
          from ended e
         where c.shift_id = e.id and c.left_at is null
      )
      select id from ended`;
    return rows.length > 0;
  }

  async extendShift(shiftId: string, at: Date): Promise<Date | null> {
    const [row] = await this.sql<{ ended_at: Date }[]>`
      with old as (
        select s.id, s.started_at, s.ended_at,
               least(${at}::timestamptz, now(), (
                 select min(n.started_at) from public.shift n
                  where n.id <> s.id and n.started_at >= s.ended_at and n.tracking_device_id = s.tracking_device_id), (
                 -- When another shift had this bus after the end, not where it is now. One that was on it at the end: no move.
                 select min(greatest(b.from_at, s.ended_at))
                   from public.shift n cross join lateral private.shift_stretches(n.id) b
                  where n.operator_id = s.operator_id and n.id <> s.id and (n.ended_at is null or n.ended_at > s.ended_at)
                    and b.vehicle_id = s.vehicle_id and (b.left_at is null or b.left_at > s.ended_at)
                    and (b.left_at is null or b.left_at - b.from_at > make_interval(secs => ${SHORT_STAY_S})))) as new_end
          from public.shift s
         where s.id = ${shiftId} and s.ended_how = 'automatic'
           for update
      ), moved as (
        update public.shift s set ended_at = old.new_end
          from old where s.id = old.id and old.ended_at < old.new_end
        returning s.id, s.ended_at
      ), crew as (
        update public.shift_crew c set left_at = moved.ended_at
          from moved join old on old.id = moved.id
         where c.shift_id = moved.id and c.left_at = old.ended_at
      )
      select ended_at from moved`;
    return row?.ended_at ?? null;
  }

  async keepLatePosition(rp: RecentPositionWrite): Promise<void> {
    await recentPositionQuery(this.sql, rp, rp.vehicleId, true);
  }

  /** LISTEN for shift changes (channel buspilot_shift, 20261130100000_shifts.sql). */
  async listenShiftChanges(onChange: () => void, onConnect: () => void): Promise<() => Promise<void>> {
    const req = await this.sql.listen('buspilot_shift', () => { onChange(); }, () => { onConnect(); });
    return () => req.unlisten();
  }

  /** LISTEN for crew messages (channel buspilot_crew, 20270304130000_crew_notices.sql): `<what>:<operator id>`. */
  async listenCrewMessages(onChange: (payload: string) => void, onConnect: () => void): Promise<() => Promise<void>> {
    const req = await this.sql.listen('buspilot_crew', onChange, () => { onConnect(); });
    return () => req.unlisten();
  }

  /** A trip ended early or was cancelled (server#237): the engine reloads at once. */
  async listenTripEnds(onChange: () => void, onConnect: () => void): Promise<() => Promise<void>> {
    const req = await this.sql.listen('buspilot_trip_ended', () => { onChange(); }, () => { onConnect(); });
    return () => req.unlisten();
  }

  async loadSnapshot(now: Date): Promise<SnapshotRows> {
    const shifts = await this.loadShifts();
    return this.sql.begin('isolation level repeatable read read only', async (sql) => {
      await sql`set local statement_timeout = '60s'`;
      return this.#loadSnapshot(sql, now, shifts);
    });
  }

  async #loadSnapshot(sql: postgres.TransactionSql, now: Date, shifts: ShiftRow[]): Promise<SnapshotRows> {
    // Office operators only: imported operators have no vehicles or trip instances (server#167),
    // and alerts read their timetables from the timetable file (server#173).
    const [office, vehicles, instanceRows] = await Promise.all([
      loadCoreTimetables(sql),
      // Every active vehicle: a vehicle without its own device runs through
      // the phone of an open shift.
      sql<{
        id: string; operator_id: string; traccar_device_id: string | null; sign_in_required: boolean;
        recorded_at: Date | null; phase: VehiclePhase | null;
        rp_fix_time: Date | null; rp_lon: number | null; rp_lat: number | null;
      }[]>`
        select v.id, v.operator_id, v.traccar_device_id, v.sign_in_required, vs.recorded_at, vs.phase,
               rp.fix_time as rp_fix_time,
               extensions.st_x(rp.location::extensions.geometry) as rp_lon,
               extensions.st_y(rp.location::extensions.geometry) as rp_lat
          from public.vehicle v
          left join public.vehicle_state vs on vs.vehicle_id = v.id
          -- Restart: the newest kept position (vehicle_state is throttled).
          left join lateral (
            select r.fix_time, r.location from public.recent_position r
             where r.vehicle_id = v.id order by r.fix_time desc limit 1
          ) rp on true
         where v.active`,
      this.#loadInstanceRows(sql, now, null),
    ]);

    const timetable = mergeTimetables(office);
    return {
      operators: timetable.operators,
      vehicles: vehicles.map((v) => ({
        id: v.id, operatorId: v.operator_id, deviceId: v.traccar_device_id, signInRequired: v.sign_in_required,
        lastFixAt: v.recorded_at, phase: v.phase,
        lastPosition: v.rp_fix_time === null || v.rp_lon === null || v.rp_lat === null
          ? null : { at: v.rp_fix_time, lon: v.rp_lon, lat: v.rp_lat },
      })),
      shifts,
      shapes: timetable.shapes,
      patterns: timetable.patterns,
      patternStops: timetable.patternStops,
      instances: instanceRows,
    };
  }

  /**
   * Trip instances in the cache's window (±2 days, active routes), with their
   * stop events and planned stops; `ids`: only these (the change log reads
   * an instance that is new to the cache, server#283).
   */
  async loadInstanceRows(now: Date, ids: readonly string[]): Promise<InstanceRow[]> {
    return this.sql.begin('isolation level repeatable read read only', async (sql) => {
      await sql`set local statement_timeout = '30s'`;
      return this.#loadInstanceRows(sql, now, ids);
    });
  }

  async #loadInstanceRows(sql: postgres.TransactionSql, now: Date, onlyIds: readonly string[] | null): Promise<InstanceRow[]> {
    const only = onlyIds === null ? sql`` : sql`and ti.id = any(${[...onlyIds]}::uuid[])`;
    const [instances, live] = await Promise.all([
      sql<{
        id: string; operator_id: string; service_date: string; trip_id: string; pattern_id: string; route_id: string;
        start_time: number; vehicle_id: string | null; default_vehicle_id: string | null; status: TripStatus; started_by: 'schedule' | 'driver';
        progress_m: number; progress_at: Date | null; last_confirmed_stop_sequence: number | null;
        off_route_since: Date | null; started_at: Date | null; ended_at: Date | null; created_at: Date; run: number;
      }[]>`
        select ti.id, ti.operator_id, ti.service_date::text as service_date, ti.trip_id, t.pattern_id, ti.route_id,
               t.start_time, ti.vehicle_id, t.vehicle_id as default_vehicle_id, ti.status, ti.started_by,
               ti.progress_m, ti.progress_at, ti.last_confirmed_stop_sequence, ti.off_route_since,
               ti.started_at, ti.ended_at, ti.created_at, ti.run
          from public.trip_instance ti
          join public.trip t on t.id = ti.trip_id
          join public.route r on r.id = ti.route_id
         where ti.kind = 'scheduled'
           and r.active
           and ti.service_date between (${now}::timestamptz - interval '2 days')::date
                                   and (${now}::timestamptz + interval '2 days')::date
           ${only}`,
      // Live trips: on a pattern of an active route, or without a pattern (any route, or none).
      sql<{
        id: string; operator_id: string; service_date: string; pattern_id: string | null; route_id: string | null;
        vehicle_id: string | null; status: TripStatus; started_by: 'schedule' | 'driver';
        progress_m: number; progress_at: Date | null; last_confirmed_stop_sequence: number | null;
        off_route_since: Date | null; started_at: Date | null; ended_at: Date | null; created_at: Date; run: number;
        title: I18nText | null; visible_until: Date | null; not_before: Date | null; planned_start: Date | null; recording: boolean;
      }[]>`
        select ti.id, ti.operator_id, ti.service_date::text as service_date, ti.pattern_id, ti.route_id,
               ti.vehicle_id, ti.status, ti.started_by,
               ti.progress_m, ti.progress_at, ti.last_confirmed_stop_sequence, ti.off_route_since,
               ti.started_at, ti.ended_at, ti.created_at, ti.run, ti.title, ti.visible_until, ti.not_before,
               ti.planned_start,
               exists (select 1 from public.route_recording rr where rr.trip_instance_id = ti.id) as recording
          from public.trip_instance ti
          left join public.route r on r.id = ti.route_id
         where ti.kind = 'live'
           and (ti.pattern_id is null or r.active)
           and ti.service_date between (${now}::timestamptz - interval '2 days')::date
                                   and (${now}::timestamptz + interval '2 days')::date
           ${only}`,
    ]);

    const ids = [...instances.map((i) => i.id), ...live.map((i) => i.id)];
    const [events, planned] = ids.length === 0 ? [[], []] : await Promise.all([
      sql<{
        trip_instance_id: string; stop_sequence: number; state: StopState; eta: Date | null;
        arrived_at: Date | null; departed_at: Date | null; passed_at: Date | null;
      }[]>`
        select trip_instance_id, stop_sequence, state, eta, arrived_at, departed_at, passed_at
          from public.stop_event
         where trip_instance_id = any(${ids}::uuid[])
           -- Blank rows read like missing ones (progressFromRow); skipping them saves most of the rows (server#239).
           and not (state = 'upcoming' and eta is null and arrived_at is null and departed_at is null and passed_at is null)`,
      sql<{
        trip_instance_id: string; stop_sequence: number; stop_id: string; lon: number; lat: number;
        planned_arrival: Date | null; planned_departure: Date | null; any_order: boolean;
      }[]>`
        select tis.trip_instance_id, tis.stop_sequence, tis.stop_id,
               extensions.st_x(s.location::extensions.geometry) as lon,
               extensions.st_y(s.location::extensions.geometry) as lat,
               tis.planned_arrival, tis.planned_departure, tis.any_order
          from public.trip_instance_stop tis
          join public.stop s on s.id = tis.stop_id
         where tis.trip_instance_id = any(${ids}::uuid[])`,
    ]);
    const i = interner();
    const dt = dateInterner();
    const eventsByInstance = new Map<string, StopEventRow[]>();
    for (const e of events) {
      const list = eventsByInstance.get(e.trip_instance_id) ?? [];
      list.push({ sequence: e.stop_sequence, state: i(e.state), eta: dt(e.eta), arrivedAt: dt(e.arrived_at), departedAt: dt(e.departed_at), passedAt: dt(e.passed_at) });
      eventsByInstance.set(e.trip_instance_id, list);
    }
    const plannedByInstance = new Map<string, PlannedStopRow[]>();
    for (const p of planned) {
      const list = plannedByInstance.get(p.trip_instance_id) ?? [];
      list.push({ sequence: p.stop_sequence, stopId: i(p.stop_id), lon: p.lon, lat: p.lat, plannedArrival: p.planned_arrival, plannedDeparture: p.planned_departure, anyOrder: p.any_order });
      plannedByInstance.set(p.trip_instance_id, list);
    }

    return [
      ...instances.map((r): InstanceRow => ({
        id: r.id, operatorId: i(r.operator_id), serviceDate: i(r.service_date), kind: 'scheduled', tripId: i(r.trip_id), patternId: i(r.pattern_id),
        routeId: i(r.route_id), startTimeS: r.start_time, vehicleId: i(r.vehicle_id), defaultVehicleId: i(r.default_vehicle_id), status: i(r.status),
        startedBy: i(r.started_by), progressM: r.progress_m, progressAt: dt(r.progress_at), lastConfirmedStopSequence: r.last_confirmed_stop_sequence,
        offRouteSince: dt(r.off_route_since), startedAt: dt(r.started_at), endedAt: dt(r.ended_at), run: r.run,
        stopEvents: eventsByInstance.get(r.id) ?? NO_STOP_EVENTS,
        title: null, visibleUntil: null, createdAt: dt(r.created_at), notBefore: null, plannedStart: null, plannedStops: NO_PLANNED_STOPS,
      })),
      ...live.map((r): InstanceRow => ({
        id: r.id, operatorId: i(r.operator_id), serviceDate: i(r.service_date), kind: 'live', tripId: null, patternId: i(r.pattern_id),
        routeId: i(r.route_id), startTimeS: null, vehicleId: i(r.vehicle_id), defaultVehicleId: null, status: i(r.status),
        startedBy: i(r.started_by), progressM: r.progress_m, progressAt: dt(r.progress_at), lastConfirmedStopSequence: r.last_confirmed_stop_sequence,
        offRouteSince: dt(r.off_route_since), startedAt: dt(r.started_at), endedAt: dt(r.ended_at), run: r.run,
        stopEvents: eventsByInstance.get(r.id) ?? NO_STOP_EVENTS,
        title: r.title, visibleUntil: dt(r.visible_until), createdAt: dt(r.created_at), notBefore: dt(r.not_before), plannedStart: dt(r.planned_start), recording: r.recording,
        plannedStops: plannedByInstance.get(r.id)?.sort((a, b) => a.sequence - b.sequence) ?? NO_PLANNED_STOPS,
      })),
    ];
  }

  async persist(input: Writes): Promise<PersistResult> {
    return this.sql.begin(async (sql) => {
      let w = input;
      const v = w.vehicleId;
      // Plan limits (server#182): a start the operator's plan has no day
      // left for is not written, nor a release for it. Only the vehicle state
      // is, off duty, as for a refused release. Asked before the claim, in
      // this transaction (it holds the operator's lock until the commit).
      let planLimited = false;
      if (w.trip && w.tripStarting === true) {
        const [row] = await sql<{ allowed: boolean }[]>`select private.trip_start_allowed(${w.trip.id}) as allowed`;
        if (row && !row.allowed) {
          planLimited = true;
          w = {
            ...w, release: null, trip: null, stopEvents: [], etas: [], recentPosition: null,
            vehicleState: w.vehicleState === null ? null : offDutyState(w.vehicleState),
          };
        }
      }
      // A live trip released for a scheduled trip (before the scheduled trip
      // is claimed): planned again, without progress or ETAs, only while it
      // runs on this vehicle and has reached no stop.
      let releaseApplied = false;
      let releasedRow: PersistResult['releasedRow'] = null;
      if (w.release !== null) {
        const released = await sql`
          update public.trip_instance ti set
            status = 'planned', progress_m = 0, progress_at = null, last_confirmed_stop_sequence = null,
            off_route_since = null, started_at = null, ended_at = null
           where ti.id = ${w.release} and ti.kind = 'live' and ti.status = 'active' and ti.vehicle_id = ${v}
             and not exists (select 1 from public.stop_event se
                              where se.trip_instance_id = ti.id and se.state not in ('upcoming', 'approaching'))
          returning ti.id`;
        releaseApplied = released.length > 0;
        if (releaseApplied) {
          await sql`update public.stop_event set eta = null where trip_instance_id = ${w.release} and eta is not null`;
        } else {
          const [row] = await sql<{ status: TripStatus; vehicle_id: string | null; started_at: Date | null; progress_m: number; reached: boolean }[]>`
            select ti.status, ti.vehicle_id, ti.started_at, ti.progress_m,
                   exists (select 1 from public.stop_event se
                            where se.trip_instance_id = ti.id and se.state not in ('upcoming', 'approaching')) as reached
              from public.trip_instance ti where ti.id = ${w.release}`;
          if (row?.status === 'planned' && row.vehicle_id === v && row.started_at === null && row.progress_m === 0 && !row.reached) {
            // Already released by an earlier attempt of this position (its
            // commit was not acknowledged and the phone resent it): it holds.
            // Only a row exactly as a release leaves it: the database counted
            // that as a new run (server#9). Set to planned by hand with its
            // progress kept is not a release (no new run): refused below.
            releaseApplied = true;
          } else {
            // Not released (cancelled, moved to another vehicle, or it reached
            // a stop): no trip start in this write either, only the vehicle state.
            releasedRow = row ? { status: row.status, vehicleId: row.vehicle_id } : null;
            w = {
              ...w, trip: null, stopEvents: [], etas: [], recentPosition: null,
              vehicleState: w.vehicleState === null ? null : offDutyState(w.vehicleState),
            };
          }
        }
      }
      // Claim the trip for this vehicle first. The row lock makes a second
      // vehicle starting the same "any vehicle" trip wait for this
      // transaction, and then see that the trip is taken.
      // Also when it is already this vehicle's: a trip that is still planned
      // in the database is locked before its stop events are written, the
      // order an edit of its pattern's stops uses at commit (no deadlock,
      // 20261212100000_save_pattern_stops.sql). Running trips match nothing.
      if (w.trip && w.trip.status !== 'planned') {
        await sql`
          update public.trip_instance set vehicle_id = ${v}
           where id = ${w.trip.id} and status = 'planned' and (vehicle_id is null or vehicle_id = ${v})`;
      }
      // Only a trip this vehicle runs, not cancelled or completed (the trip
      // row itself is updated last, so this transaction may complete it).
      const runs = (tripInstanceId: string) => sql`
        exists (select 1 from public.trip_instance ti
                 where ti.id = ${tripInstanceId} and ti.vehicle_id = ${v} and ti.status in ('planned', 'active'))`;

      const queries: postgres.PendingQuery<postgres.Row[]>[] = [];
      const vs = w.vehicleState;
      if (vs) queries.push(vehicleStateQuery(sql, vs, v));
      // Before the trip row: completing the trip archives its track (trigger
      // archive_track), which reads recent_position.
      const rp = w.recentPosition ?? null;
      if (rp) queries.push(recentPositionQuery(sql, rp, v));
      const off = w.vehicleOffDuty ?? null;
      if (off) {
        queries.push(sql`
          update public.vehicle_state set
            phase = 'off_duty', trip_instance_id = null, at_stop_id = null,
            location = null, speed_kmh = null, heading = null, accuracy_m = null,
            last_trip_ended_at = greatest(last_trip_ended_at, ${off.lastTripEndedAt}::timestamptz)
          where vehicle_id = ${off.vehicleId} and phase <> 'off_duty'`);
      }
      for (const e of w.stopEvents) {
        queries.push(sql`
          insert into public.stop_event
            (operator_id, trip_instance_id, stop_sequence, state, arrived_at, departed_at, passed_at)
          select ti.operator_id, ti.id, ${e.sequence}, ${e.state}::public.stop_event_state,
                 ${e.arrivedAt}::timestamptz, ${e.departedAt}::timestamptz, ${e.passedAt}::timestamptz
            from public.trip_instance ti where ti.id = ${e.tripInstanceId} and ${runs(e.tripInstanceId)}
             -- A trip without a pattern has stop events only for its planned
             -- stops: none for a planned stop staff removed meanwhile.
             and (ti.pattern_id is not null
                  or exists (select 1 from public.trip_instance_stop tis
                              where tis.trip_instance_id = ti.id and tis.stop_sequence = ${e.sequence}))
          on conflict (trip_instance_id, stop_sequence) do update set
            state = excluded.state,
            arrived_at = coalesce(public.stop_event.arrived_at, excluded.arrived_at),
            departed_at = coalesce(public.stop_event.departed_at, excluded.departed_at),
            passed_at = coalesce(public.stop_event.passed_at, excluded.passed_at)
          where public.stop_event.state < excluded.state
            and public.stop_event.state not in ('departed', 'passed')
            and (excluded.state <> 'passed' or public.stop_event.arrived_at is null)
            and (excluded.state <> 'departed' or coalesce(public.stop_event.arrived_at, excluded.arrived_at) is not null)`);
      }
      const byTrip = new Map<string, { seqs: number[]; etas: (string | null)[] }>();
      for (const e of w.etas) {
        const entry = byTrip.get(e.tripInstanceId) ?? { seqs: [], etas: [] };
        entry.seqs.push(e.sequence);
        entry.etas.push(e.eta?.toISOString() ?? null);
        byTrip.set(e.tripInstanceId, entry);
      }
      for (const [tripInstanceId, { seqs, etas }] of byTrip) {
        // An upsert: a planned trip has no stop rows until it starts
        // (server#246), and a missing row reads like a blank one. Only for
        // stops the trip has now (an edit may have removed or renumbered
        // some while the engine still runs on the old list).
        queries.push(sql`
          insert into public.stop_event as se (operator_id, trip_instance_id, stop_sequence, eta)
          select ti.operator_id, ti.id, v.stop_sequence, v.eta
            from public.trip_instance ti
           cross join unnest(${seqs}::integer[], ${etas}::timestamptz[]) as v(stop_sequence, eta)
           where ti.id = ${tripInstanceId} and ti.vehicle_id = ${v} and ti.status in ('planned', 'active')
             and (case when ti.pattern_id is not null
                       then exists (select 1 from public.pattern_stop ps
                                     where ps.pattern_id = ti.pattern_id and ps.stop_sequence = v.stop_sequence)
                       else exists (select 1 from public.trip_instance_stop tis
                                     where tis.trip_instance_id = ti.id and tis.stop_sequence = v.stop_sequence) end)
          on conflict (trip_instance_id, stop_sequence) do update set eta = excluded.eta
           where se.state in ('upcoming', 'approaching')`);
      }
      const tr = w.trip;
      let tripIndex = -1;
      if (tr) {
        tripIndex = queries.length;
        queries.push(sql`
          update public.trip_instance set
            status = case
              when status = 'planned' then ${tr.status}::public.trip_instance_status
              when status = 'active' and ${tr.status} = 'completed' then 'completed'::public.trip_instance_status
              else status
            end,
            started_by = case when status = 'planned' then ${tr.startedBy}::public.trip_started_by else started_by end,
            progress_m = greatest(progress_m, ${tr.progressM}),
            progress_at = greatest(progress_at, ${tr.progressAt}::timestamptz),
            last_confirmed_stop_sequence = greatest(last_confirmed_stop_sequence, ${tr.lastConfirmedStopSequence}::integer),
            off_route_since = case when status = 'completed' then off_route_since else ${tr.offRouteSince}::timestamptz end,
            started_at = coalesce(started_at, ${tr.startedAt}::timestamptz),
            ended_at = coalesce(ended_at, ${tr.endedAt}::timestamptz)
          where id = ${tr.id} and status <> 'cancelled' and vehicle_id = ${v}
          returning id`);
      }
      // Queries run in the order they were added (postgres.js sends a query
      // when it is first awaited, and Promise.all awaits in array order).
      const results = await Promise.all(queries);
      const tripRows = tripIndex >= 0 ? results[tripIndex] : undefined;
      const tripApplied = input.trip === null || (tripIndex >= 0 && Array.isArray(tripRows) && tripRows.length > 0);
      if (planLimited) {
        if (input.release === null) return { tripApplied, planLimited };
        // The live trip was not released: it runs on as the database has it.
        const [row] = await sql<{ status: TripStatus; vehicle_id: string | null }[]>`
          select status, vehicle_id from public.trip_instance where id = ${input.release}`;
        return { tripApplied, planLimited, releaseApplied: false, releasedRow: row ? { status: row.status, vehicleId: row.vehicle_id } : null };
      }
      if (input.release === null) return { tripApplied };
      return releaseApplied ? { tripApplied, releaseApplied } : { tripApplied, releaseApplied, releasedRow };
    });
  }

  /**
   * Follows the engine may alert (server#73): the device has a push target,
   * and, as `private.route_access` decides for riders (an active route that
   * is public, or a membership whose audience includes it):
   * - scope stop: every route of the operator the device can see (the
   *   dispatcher matches the trips that serve the stop);
   * - scope routes: the chosen routes it can still see (none: not loaded);
   * - scope trip: the trip's route, if it can see it;
   * - scope live_trip: the device may see the live trip (its active route as
   *   above, or a membership in one of the trip's audiences), as
   *   `private.device_can_see_trip_instance` decides. visible_until is
   *   checked when an alert is due.
   * Schedule and muting are checked when an alert is due.
   *
   * Only devices with a push target, unless `withoutPushTarget` (alert dry
   * run, ALERTS_DRY_RUN: nothing is sent, so a device that cannot get push,
   * such as the iOS simulator, is alerted too; its push target is '').
   */
  async loadSubscriptions(opts: { withoutPushTarget?: boolean } = {}): Promise<FollowSet> {
    const anyTarget = opts.withoutPushTarget === true;
    type Row = {
      id: string; operator_id: string; device_id: string; scope: FollowScope; stop_id: string; trip_id: string | null;
      trip_instance_id: string | null; stop_sequence: number | null; route_ids: string[] | null;
      audience_id: string | null; live_trip_ids: string[];
      schedule: FollowSchedule; weekdays: number | null; on_date: string | null;
      trigger: 'minutes' | 'stops'; trigger_value: number; notify_passed: boolean; muted_until: Date | null; created_at: Date;
      push_token: string; language: string | null; timezone: string; stop_name: I18nText;
      feed_key: string | null; stop_ref: string | null;
    };
    const sql = this.sql;
    // Repeated values once (server#318): a device's follows of scope stop
    // have the same route list, many devices too; most live trip lists are
    // empty. The sets are only read (ReadonlySet).
    const i = interner();
    const name = jsonInterner();
    const sets = new Map<string, ReadonlySet<string>>();
    const setOf = (ids: readonly string[] | null): ReadonlySet<string> => {
      const key = ids === null || ids.length === 0 ? '' : [...ids].sort().join(',');
      let set = sets.get(key);
      if (!set) sets.set(key, set = new Set(ids ?? []));
      return set;
    };
    type Follow = FollowSet['subscriptions'][number];
    const follow = (r: Row, byRef: boolean): Follow => ({
      id: r.id, operatorId: i(r.operator_id), deviceId: i(r.device_id), scope: i(r.scope), stopId: i(r.stop_id), tripId: i(r.trip_id),
      tripInstanceId: i(r.trip_instance_id), stopSequence: r.stop_sequence, routeIds: setOf(r.route_ids),
      audienceId: i(r.audience_id), liveTripIds: setOf(r.live_trip_ids),
      schedule: i(r.schedule), weekdays: r.weekdays, onDate: i(r.on_date),
      trigger: i(r.trigger), triggerValue: r.trigger_value, notifyPassed: r.notify_passed,
      mutedUntil: r.muted_until, createdAtMs: r.created_at.getTime(), pushToken: i(r.push_token), language: i(r.language), timezone: i(r.timezone),
      stopName: name(r.stop_name),
      ...(r.feed_key === null ? {} : { feedKey: r.feed_key }),
      ...(r.stop_ref === null ? {} : { stopRef: r.stop_ref }),
      ...(byRef ? { byRef: true, ...(r.scope === 'routes' ? {} : { allRoutes: true }) } : {}),
    });
    // In batches (server#324): all rows at once were held next to the
    // follows built from them and the follows still in use, the largest
    // part of the Engine's memory peak when follows are reloaded.
    // One cursor after the other: a cursor keeps its connection until read
    // to the end, and the pool is small.
    let previous: Promise<unknown> = Promise.resolve();
    const inBatches = (q: postgres.PendingQuery<Row[]>, keep: (r: Row) => boolean = () => true, byRef = false): Promise<Follow[]> => {
      const run = previous.then(async () => {
        const out: Follow[] = [];
        for await (const rows of q.cursor(FOLLOW_BATCH)) {
          for (const r of rows) if (keep(r)) out.push(follow(r, byRef));
        }
        return out;
      });
      previous = run.catch(() => undefined);
      return run;
    };
    // Before the follows: a push target that comes meanwhile then differs from this one, and the follows are read again (server#502).
    const following = await sql<DeviceTarget[]>`
      select d.id as "deviceId", ${this.#deviceTarget()} as target from public.device d
       where exists (select 1 from public.subscription s where s.device_id = d.id)`;
    const [ofStops, ofTrips, ofAudiences, byRef, routes] = await Promise.all([
      inBatches(sql<Row[]>`
        -- A device's visible routes, worked out once per device (materialized,
        -- grouped), not once per follow: inlined, it ran per subscription,
        -- minutes with many follows (server#319).
        with visible as materialized (
          select f.device_id, array_agg(r.id) as route_ids
            -- Only devices whose follows are loaded (a push target, or any in a dry run).
            from (select distinct s.device_id, s.operator_id
                    from public.subscription s
                    join public.device d on d.id = s.device_id
                   where s.scope in ('stop', 'routes', 'trip')
                     and (${anyTarget} or (d.push_token is not null and d.push_token <> ''))) f
            join public.route r on r.operator_id = f.operator_id
            join public.operator o on o.id = r.operator_id
           where r.active
             and (coalesce(r.visibility, o.default_visibility) = 'public'
                  or exists (select 1
                               from public.audience_route ar
                               join public.membership m on m.audience_id = ar.audience_id
                              where ar.route_id = r.id
                                and m.device_id = f.device_id
                                and m.revoked_at is null))
           group by f.device_id
        )
        select * from (
          select s.id, s.operator_id, s.device_id, s.scope::text as scope, s.stop_id, s.trip_id,
                 null::uuid as trip_instance_id, null::integer as stop_sequence,
                 null::uuid as audience_id, '{}'::uuid[] as live_trip_ids,
                 case s.scope
                   when 'stop' then v.route_ids
                   when 'routes' then (
                     select array_agg(sr.route_id)
                       from public.subscription_route sr
                      where sr.subscription_id = s.id and sr.route_id = any(v.route_ids))
                   when 'trip' then (
                     select array_agg(p.route_id)
                       from public.trip t
                       join public.trip_pattern p on p.id = t.pattern_id
                      where t.id = s.trip_id and p.route_id = any(v.route_ids))
                 end as route_ids,
                 s.schedule::text as schedule, s.weekdays, s.on_date::text as on_date,
                 s.trigger::text as trigger, s.trigger_value, s.notify_passed, s.muted_until, s.created_at,
                 coalesce(d.push_token, '') as push_token, d.language, o.timezone, st.name as stop_name,
                 s.feed_key, s.stop_ref
            from public.subscription s
            join public.device d on d.id = s.device_id
            join public.operator o on o.id = s.operator_id
            join public.stop st on st.id = s.stop_id
            left join visible v on v.device_id = s.device_id
           where s.scope in ('stop', 'routes', 'trip')
             and (${anyTarget} or (d.push_token is not null and d.push_token <> ''))
        ) x
        where x.route_ids is not null`),
      inBatches(sql<Row[]>`
        select s.id, s.operator_id, s.device_id, s.scope::text as scope, st.id as stop_id, null::uuid as trip_id,
               s.trip_instance_id, s.stop_sequence, '{}'::uuid[] as route_ids,
               null::uuid as audience_id, '{}'::uuid[] as live_trip_ids,
               s.schedule::text as schedule, s.weekdays, s.on_date::text as on_date,
               s.trigger::text as trigger, s.trigger_value, s.notify_passed, s.muted_until, s.created_at,
               coalesce(d.push_token, '') as push_token, d.language, o.timezone, st.name as stop_name,
               null::text as feed_key, null::text as stop_ref
          from public.subscription s
          join public.device d on d.id = s.device_id
          join public.trip_instance ti on ti.id = s.trip_instance_id
          join public.operator o on o.id = ti.operator_id
          join public.trip_instance_stop tis on tis.trip_instance_id = s.trip_instance_id and tis.stop_sequence = s.stop_sequence
          join public.stop st on st.id = tis.stop_id
          left join public.route r on r.id = ti.route_id
         where s.scope = 'live_trip'
           and (${anyTarget} or (d.push_token is not null and d.push_token <> ''))
           and ti.kind = 'live'
           and ((r.active
                 and (coalesce(r.visibility, o.default_visibility) = 'public'
                      or exists (select 1
                                   from public.audience_route ar
                                   join public.membership m on m.audience_id = ar.audience_id
                                  where ar.route_id = r.id
                                    and m.device_id = s.device_id
                                    and m.revoked_at is null)))
                or exists (select 1
                             from public.trip_instance_audience tia
                             join public.membership m on m.audience_id = tia.audience_id
                            where tia.trip_instance_id = ti.id
                              and m.device_id = s.device_id
                              and m.revoked_at is null))`),
      // Scope audience (server#122): while the device is an active member,
      // the audience's own live trips running or from yesterday (operator's
      // day) on, until visible_until. The trip's stops are matched in
      // follows.ts.
      inBatches(sql<Row[]>`
        select s.id, s.operator_id, s.device_id, s.scope::text as scope, s.stop_id, null::uuid as trip_id,
               null::uuid as trip_instance_id, null::integer as stop_sequence, '{}'::uuid[] as route_ids,
               s.audience_id,
               coalesce((select array_agg(ti.id)
                           from public.trip_instance_audience tia
                           join public.trip_instance ti on ti.id = tia.trip_instance_id
                          where tia.audience_id = s.audience_id
                            and ti.kind = 'live'
                            and (ti.status = 'active' or ti.service_date >= (now() at time zone o.timezone)::date - 1)
                            and (ti.visible_until is null or ti.visible_until > now())), '{}') as live_trip_ids,
               s.schedule::text as schedule, s.weekdays, s.on_date::text as on_date,
               s.trigger::text as trigger, s.trigger_value, s.notify_passed, s.muted_until, s.created_at,
               coalesce(d.push_token, '') as push_token, d.language, o.timezone, st.name as stop_name,
               null::text as feed_key, null::text as stop_ref
          from public.subscription s
          join public.device d on d.id = s.device_id
          join public.operator o on o.id = s.operator_id
          join public.stop st on st.id = s.stop_id
         where s.scope = 'audience'
           and (${anyTarget} or (d.push_token is not null and d.push_token <> ''))
           and exists (select 1
                         from public.membership m
                        where m.audience_id = s.audience_id
                          and m.device_id = s.device_id
                          and m.revoked_at is null)`),
      // Follows by ref (server#174): an imported feed without rows, matched to
      // the timetable file by ref. Imported timetables are public: scopes stop
      // and trip may alert for every route, routes for the chosen ones, while
      // the operator stays public. The stop's name comes from the file.
      inBatches(sql<Row[]>`
        select s.id, s.operator_id, s.device_id, s.scope::text as scope, s.stop_ref as stop_id, s.trip_ref as trip_id,
               null::uuid as trip_instance_id, null::integer as stop_sequence,
               coalesce((select array_agg(sr.route_ref order by sr.route_ref) from public.subscription_route sr
                          where sr.subscription_id = s.id and sr.route_ref is not null), '{}') as route_ids,
               null::uuid as audience_id, '{}'::uuid[] as live_trip_ids,
               s.schedule::text as schedule, s.weekdays, s.on_date::text as on_date,
               s.trigger::text as trigger, s.trigger_value, s.notify_passed, s.muted_until, s.created_at,
               coalesce(d.push_token, '') as push_token, d.language, o.timezone, '{}'::jsonb as stop_name,
               s.feed_key, s.stop_ref
          from public.subscription s
          join public.device d on d.id = s.device_id
          join public.operator o on o.id = s.operator_id
         where s.stop_id is null and s.trip_instance_id is null and s.scope in ('stop', 'routes', 'trip')
           and s.feed_key is not null and s.stop_ref is not null
           and o.default_visibility = 'public'
           and (${anyTarget} or (d.push_token is not null and d.push_token <> ''))`,
      (r) => r.scope !== 'routes' || (r.route_ids ?? []).length > 0, true),
      sql<{ id: string; name: I18nText; short_name: string | null }[]>`
        select r.id, r.name, r.short_name
          from public.route r
         where exists (select 1 from public.subscription s where s.operator_id = r.operator_id)`,
    ]);
    return {
      subscriptions: [...ofStops, ...ofTrips, ...ofAudiences, ...byRef],
      routes: routes.map((r) => ({ id: r.id, name: r.name, shortName: r.short_name })),
      followingDevices: following.map((r) => ({ deviceId: i(r.deviceId), target: r.target })),
    };
  }

  /** Follow notices not pushed (nor read) yet from the last day, of devices with a push target. */
  async loadNotices(): Promise<FollowNotice[]> {
    const rows = await this.sql<{
      id: string; operator_id: string; device_id: string; subscription_id: string; kind: FollowNotice['kind'];
      reason: FollowNotice['reason']; scope: FollowScope; stop_id: string | null; stop_name: I18nText | null; trip_id: string | null;
      audience_name: I18nText | null;
      trip_instance_id: string | null; route_ids: string[]; nearby_stop_id: string | null; created_at: Date;
      push_token: string; language: string | null;
      feed_key: string | null; stop_ref: string | null; trip_ref: string | null; route_refs: (string | null)[] | null; nearby_stop_ref: string | null;
      new_subscription_id: string | null; new_trip_id: string | null; trip_stop_time: number | null; new_trip_stop_time: number | null;
    }[]>`
      select n.id, n.operator_id, n.device_id, n.subscription_id, n.kind::text as kind, n.reason::text as reason,
             n.scope::text as scope, n.stop_id, n.stop_name, n.trip_id, n.trip_instance_id, n.route_ids, n.nearby_stop_id, n.audience_name, n.created_at,
             d.push_token, d.language, n.feed_key, n.stop_ref, n.trip_ref, n.route_refs, n.nearby_stop_ref,
             n.new_subscription_id, n.new_trip_id, n.trip_stop_time, n.new_trip_stop_time
        from public.follow_notice n
        join public.device d on d.id = n.device_id
       where n.pushed_at is null
         and n.read_at is null
         and n.created_at > now() - interval '1 day'
         and d.push_token is not null and d.push_token <> ''
       order by n.created_at
       limit ${NOTICE_PAGE}`;
    return rows.map((r) => ({
      id: r.id, operatorId: r.operator_id, deviceId: r.device_id, subscriptionId: r.subscription_id, kind: r.kind, reason: r.reason,
      scope: r.scope, stopId: r.stop_id, stopName: r.stop_name, tripId: r.trip_id, tripInstanceId: r.trip_instance_id,
      routeIds: r.route_ids, nearbyStopId: r.nearby_stop_id, audienceName: r.audience_name, createdAt: r.created_at, pushToken: r.push_token, language: r.language,
      ...(r.new_subscription_id === null || r.new_trip_id === null ? {} : {
        moved: { subscriptionId: r.new_subscription_id, tripId: r.new_trip_id, oldStopTime: r.trip_stop_time, newStopTime: r.new_trip_stop_time },
      }),
      ...(r.feed_key === null ? {} : {
        refs: { feedKey: r.feed_key, stopRef: r.stop_ref, tripRef: r.trip_ref, routeRefs: r.route_refs ?? [], nearbyStopRef: r.nearby_stop_ref },
      }),
    }));
  }

  async claimNotice(id: string): Promise<boolean> {
    const rows = await this.sql`update public.follow_notice set pushed_at = now() where id = ${id} and pushed_at is null returning id`;
    return rows.length > 0;
  }

  /** A digest, not the push target itself: it is held for every device with a follow. */
  #deviceTarget(): postgres.PendingQuery<postgres.Row[]> {
    return this.sql`md5(coalesce(d.push_token, '') || '|' || coalesce(d.language, ''))`;
  }

  async loadDeviceTargets(deviceIds: readonly string[]): Promise<DeviceTarget[]> {
    const rows = await this.sql<DeviceTarget[]>`
      select d.id as "deviceId", ${this.#deviceTarget()} as target from public.device d where d.id = any(${[...deviceIds]}::uuid[])`;
    return [...rows];
  }

  async loadPausePushes(): Promise<PausePush[]> {
    const rows = await this.sql<{
      device_id: string; operator_id: string; operator_name: I18nText; stop_name: I18nText | null; push_token: string; language: string | null;
    }[]>`
      select s.device_id, s.operator_id, o.name as operator_name, d.push_token, d.language,
             case when count(distinct s.stop_id) = 1 then (array_agg(st.name))[1] end as stop_name
        from public.subscription s
        join public.device d on d.id = s.device_id
        join public.operator o on o.id = s.operator_id
        left join public.stop st on st.id = s.stop_id
       where s.pause_push_requested_at > now() - interval '30 minutes'
         and s.live_paused_at is not null
         and d.push_token is not null and d.push_token <> ''
       group by s.device_id, s.operator_id, o.name, d.push_token, d.language
       order by min(s.pause_push_requested_at)
       limit 500`;
    return rows.map((r) => ({
      deviceId: r.device_id, operatorId: r.operator_id, operatorName: r.operator_name, stopName: r.stop_name,
      pushToken: r.push_token, language: r.language,
    }));
  }

  async claimPausePush(deviceId: string, operatorId: string): Promise<number | null> {
    const [row] = await this.sql<{ seconds: number | null }[]>`select private.claim_pause_push(${deviceId}, ${operatorId}) as seconds`;
    return row?.seconds ?? null;
  }

  async claimDelivery(c: DeliveryClaim): Promise<string | null> {
    try {
      // Keyed by trip instance, and by trip and service date (the database
      // sets them for a trip instance that runs a timetable trip): a pass
      // alerted from the timetable is not alerted again by live alerts, or
      // the other way round (server#94). Either key conflicting: not claimed.
      // Live alerts are once per run of the trip instance (server#9): the run
      // the alert was worked out for, not the database's current one.
      const rows = await this.sql<{ id: string }[]>`
        insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, run, trip_id, trip_ref, service_date, stop_sequence, kind, result)
        values (${c.operatorId}, ${c.subscriptionId}, ${c.tripInstanceId}, ${c.run ?? 0},
                ${c.timetable?.tripRef === undefined ? (c.timetable?.tripId ?? null) : null}, ${c.timetable?.tripRef ?? null},
                ${c.timetable?.serviceDate ?? null}::date, ${c.stopSequence}, ${c.kind}::public.alert_kind, 'pending')
        on conflict do nothing
        returning id`;
      return rows[0]?.id ?? null;
    } catch (err) {
      // The subscription or trip instance was deleted meanwhile: nothing to send.
      if (err instanceof postgres.PostgresError && err.code === '23503') return null;
      throw err;
    }
  }

  async finishDelivery(id: string, sentAt: Date | null, result: string): Promise<void> {
    await this.sql`update public.alert_delivery set sent_at = ${sentAt}, result = ${result} where id = ${id}`;
  }

  async clearPushToken(deviceId: string, token: string): Promise<void> {
    await this.sql`update public.device set push_token = null where id = ${deviceId} and push_token = ${token}`;
  }

  /** Delivered alerts count as activity (server#99); at most once a day per device, in the database. */
  async touchDevices(deviceIds: readonly string[]): Promise<number> {
    if (deviceIds.length === 0) return 0;
    const rows = await this.sql<{ n: number }[]>`select private.touch_devices_on_alert(${[...deviceIds]}::uuid[]) as n`;
    return rows[0]?.n ?? 0;
  }

  async loadRetentionWarnings(limit: number, now?: Date): Promise<RetentionWarning[]> {
    const rows = await this.sql<{
      device_id: string; push_token: string; language: string | null; last_seen_key: string; removal_at: Date; timezone: string;
    }[]>`
      select device_id, push_token, language, last_seen_at::text as last_seen_key, removal_at, timezone
        from private.retention_warnings_due(${limit}, coalesce(${now ?? null}::timestamptz, now()))`;
    return rows.map((r) => ({
      deviceId: r.device_id, pushToken: r.push_token, language: r.language, lastSeenKey: r.last_seen_key,
      removalAt: r.removal_at, timezone: r.timezone,
    }));
  }

  async claimRetentionWarning(deviceId: string, lastSeenKey: string): Promise<string | null> {
    const rows = await this.sql<{ mark: string | null }[]>`
      select private.claim_retention_warning(${deviceId}, ${lastSeenKey}::timestamptz)::text as mark`;
    return rows[0]?.mark ?? null;
  }

  async releaseRetentionWarning(deviceId: string, mark: string): Promise<void> {
    await this.sql`select private.release_retention_warning(${deviceId}, ${mark}::timestamptz)`;
  }

  /** News pushes (server#136, migration 20261224100000_news_push.sql): takes due posts and queues their deliveries. */
  async claimPostPushes(maxAgeS: number): Promise<{ postId: string; recipients: number }[]> {
    const rows = await this.sql<{ post_id: string; recipients: number }[]>`
      select post_id, recipients from private.claim_post_pushes(make_interval(secs => ${maxAgeS}::double precision))`;
    return rows.map((r) => ({ postId: r.post_id, recipients: r.recipients }));
  }

  async loadPostDeliveries(limit: number, maxAgeS: number): Promise<PostDelivery[]> {
    const rows = await this.sql<{
      post_id: string; device_id: string; operator_id: string; route_id: string | null; category: string;
      title: I18nText; body: I18nText; published_at: Date; expires_at: Date | null; push_token: string; language: string | null;
    }[]>`
      select post_id, device_id, operator_id, route_id, category, title, body, published_at, expires_at, push_token, language
        from private.post_deliveries_due(${limit}, make_interval(secs => ${maxAgeS}::double precision))`;
    return rows.map((r) => ({
      postId: r.post_id, deviceId: r.device_id, operatorId: r.operator_id, routeId: r.route_id, category: r.category,
      title: r.title, body: r.body, publishedAt: r.published_at, expiresAt: r.expires_at, pushToken: r.push_token, language: r.language,
    }));
  }

  async startPostDelivery(postId: string, deviceId: string): Promise<boolean> {
    const rows = await this.sql`
      update public.post_delivery set result = 'pending', attempted_at = now()
       where post_id = ${postId} and device_id = ${deviceId} and result = 'queued'
      returning post_id`;
    return rows.length > 0;
  }

  async finishPostDelivery(postId: string, deviceId: string, sentAt: Date | null, result: string): Promise<void> {
    await this.sql`update public.post_delivery set sent_at = ${sentAt}, result = ${result} where post_id = ${postId} and device_id = ${deviceId}`;
  }

  async requeuePostDelivery(postId: string, deviceId: string, notBefore: Date | null): Promise<void> {
    await this.sql`
      update public.post_delivery set result = 'queued', not_before = ${notBefore}
       where post_id = ${postId} and device_id = ${deviceId} and result = 'pending'`;
  }

  /** Late messages of the crew that are due become posts (server#426, migration 20270304140000_late_messages.sql); how many. */
  async publishLateMessages(): Promise<number> {
    let sent = 0;
    // One per call (its own transaction); the limit only guards against a loop.
    for (let i = 0; i < 1000; i++) {
      const [row] = await this.sql<{ how: string | null }[]>`select private.publish_late_message() as how`;
      if (!row?.how) break;
      if (row.how === 'sent') sent++;
    }
    return sent;
  }

  /** Pushes about notices from the office (server#425, migration 20270304130000_crew_notices.sql). */
  async claimCrewNoticePushes(limit: number, maxAgeS: number): Promise<CrewNoticePush[]> {
    const rows = await this.sql<{ notice_id: string; session_id: string; operator_id: string; token: string; language: string | null; attempts: number }[]>`
      select notice_id, session_id, operator_id, token, language, attempts
        from private.claim_crew_notice_pushes(${limit}, make_interval(secs => ${maxAgeS}::double precision))`;
    return rows.map((r) => ({
      noticeId: r.notice_id, sessionId: r.session_id, operatorId: r.operator_id, pushToken: r.token, language: r.language, attempts: r.attempts,
    }));
  }

  async finishCrewNoticePush(noticeId: string, sessionId: string, result: string, retryInS: number | null): Promise<void> {
    await this.sql`select private.finish_crew_notice_push(${noticeId}, ${sessionId}, ${result}, make_interval(secs => ${retryInS ?? 0}::double precision))`;
  }

  /** Reminders and plan changes (server#467, migration 20270307100000_shift_pushes.sql). */
  async queueCrewShiftPushes(): Promise<void> {
    await this.sql`select private.queue_crew_shift_pushes()`;
  }

  async claimCrewShiftPushes(limit: number): Promise<CrewShiftPush[]> {
    const rows = await this.sql<{
      push_id: string; kind: CrewShiftPush['kind']; session_id: string; operator_id: string; token: string; language: string | null; attempts: number; ttl_s: number;
    }[]>`
      select push_id, kind, session_id, operator_id, token, language, attempts, ttl_s from private.claim_crew_shift_pushes(${limit})`;
    return rows.map((r) => ({
      pushId: r.push_id, kind: r.kind, sessionId: r.session_id, operatorId: r.operator_id, pushToken: r.token, language: r.language,
      attempts: r.attempts, ttlS: r.ttl_s,
    }));
  }

  async finishCrewShiftPush(pushId: string, sessionId: string, result: string, retryInS: number | null): Promise<void> {
    await this.sql`select private.finish_crew_shift_push(${pushId}, ${sessionId}, ${result}, make_interval(secs => ${retryInS ?? 0}::double precision))`;
  }

  async clearCrewPushToken(sessionId: string, token: string): Promise<void> {
    await this.sql`select private.clear_crew_push_token(${sessionId}, ${token})`;
  }

  /** Emails to owners about support access (server#198, migration 20270215100000_support_access_mails.sql). */
  async queueExpiredSupportMails(): Promise<void> {
    await this.sql`select private.queue_expired_support_mails()`;
  }

  async claimSupportMail(): Promise<SupportMail | null> {
    const [r] = await this.sql<{
      id: string; kind: SupportMailKind; attempts: number; email: string; operator_name: I18nText; timezone: string;
      actor: string | null; granted_at: Date; valid_until: Date; ended_at: Date | null;
    }[]>`
      select id::text as id, kind, attempts, email, operator_name, timezone, actor, granted_at, valid_until, ended_at
        from private.claim_support_mail()`;
    return r === undefined ? null : {
      id: r.id, kind: r.kind, attempts: r.attempts, email: r.email, operatorName: r.operator_name, timezone: r.timezone,
      actor: r.actor, grantedAt: r.granted_at, validUntil: r.valid_until, endedAt: r.ended_at,
    };
  }

  async finishSupportMail(id: string, state: 'sent' | 'failed' | 'unknown'): Promise<void> {
    await this.sql`select private.finish_support_mail(${id}::bigint, ${state})`;
  }

  async requeueSupportMail(id: string, afterS: number): Promise<void> {
    await this.sql`select private.finish_support_mail(${id}::bigint, 'queued', make_interval(secs => ${afterS}::double precision))`;
  }

  /** Emails to owners about keys of the public API (server#451, migration 20270308110000_api_keys.sql). */
  async queueEndingApiKeyMails(): Promise<void> {
    await this.sql`select private.queue_ending_api_key_mails()`;
  }

  async claimApiKeyMail(): Promise<ApiKeyMail | null> {
    const [r] = await this.sql<{
      id: string; kind: ApiKeyMailKind; added: ApiKeyMail['added'] | null; attempts: number; email: string; operator_name: I18nText; timezone: string;
      actor: string | null; key_name: string; key_prefix: string; permissions: ApiKeyMail['permissions']; all_routes: boolean;
      expires_at: Date | null; ended_at: Date | null; old_key_until: Date | null;
    }[]>`
      select id::text as id, kind, added, attempts, email, operator_name, timezone, actor, key_name, key_prefix, permissions, all_routes, expires_at, ended_at, old_key_until
        from private.claim_api_key_mail()`;
    return r === undefined ? null : {
      id: r.id, kind: r.kind, added: r.added ?? [], attempts: r.attempts, email: r.email, operatorName: r.operator_name, timezone: r.timezone,
      actor: r.actor, keyName: r.key_name, keyPrefix: r.key_prefix, permissions: r.permissions, allRoutes: r.all_routes,
      expiresAt: r.expires_at, endedAt: r.ended_at, oldKeyUntil: r.old_key_until,
    };
  }

  async finishApiKeyMail(id: string, state: 'sent' | 'failed' | 'unknown'): Promise<void> {
    await this.sql`select private.finish_api_key_mail(${id}::bigint, ${state})`;
  }

  async requeueApiKeyMail(id: string, afterS: number): Promise<void> {
    await this.sql`select private.finish_api_key_mail(${id}::bigint, 'queued', make_interval(secs => ${afterS}::double precision))`;
  }

  /** Emails to owners about timetables that end soon (server#521, migration 20270325100000_timetable_ends_mail.sql). */
  async queueTimetableEndMails(): Promise<void> {
    await this.sql`select private.queue_timetable_end_mails()`;
  }

  async claimTimetableEndMail(): Promise<TimetableEndMail | null> {
    const [r] = await this.sql<{ id: string; attempts: number; email: string; operator_name: I18nText; ends: { route: I18nText; last_day: string; whole: boolean }[] | null }[]>`
      select id::text as id, attempts, email, operator_name, ends from private.claim_timetable_end_mail()`;
    return r === undefined ? null : {
      id: r.id, kind: 'ending', attempts: r.attempts, email: r.email, operatorName: r.operator_name,
      ends: (r.ends ?? []).map((e) => ({ route: e.route, lastDay: e.last_day, whole: e.whole })),
    };
  }

  async finishTimetableEndMail(id: string, state: 'sent' | 'failed' | 'unknown'): Promise<void> {
    await this.sql`select private.finish_timetable_end_mail(${id}::bigint, ${state})`;
  }

  async requeueTimetableEndMail(id: string, afterS: number): Promise<void> {
    await this.sql`select private.finish_timetable_end_mail(${id}::bigint, 'queued', make_interval(secs => ${afterS}::double precision))`;
  }

  /** Adds scan counts of printed sheets (migration 20261209100000_public_links); deleted sheets are skipped. */
  async addSheetScans(rows: readonly SheetScanRow[]): Promise<void> {
    if (rows.length === 0) return;
    await this.sql`
      insert into public.print_sheet_scan (sheet_id, operator_id, day, scans)
      select x.sheet_id, ps.operator_id, x.day, x.scans
        from unnest(${rows.map((r) => r.sheetId)}::text[], ${rows.map((r) => r.day)}::date[], ${rows.map((r) => r.scans)}::int[])
             as x(sheet_id, day, scans)
        join public.print_sheet ps on ps.id = x.sheet_id
      on conflict (sheet_id, day) do update set scans = public.print_sheet_scan.scans + excluded.scans`;
  }

  async createTripInstances(now: Date): Promise<number> {
    const [row] = await this.sql<{ created: number }[]>`
      select private.create_upcoming_trip_instances(${now}::timestamptz) as created`;
    return row?.created ?? 0;
  }
}

/**
 * The vehicle_state upsert (privacy windows). The trip is linked only if the
 * database agrees for the phase: on_trip, a trip this vehicle runs (planned
 * or active: the trip row is updated last in the transaction); after_trip, a
 * trip this vehicle ran; before departure, a planned trip of this vehicle or
 * of no vehicle yet. Without that link the row is written off_duty: no trip,
 * no stop, no coordinates.
 */
/**
 * A kept position (recent_position), only with the trip linked as for
 * vehicle_state: on_trip, a trip this vehicle runs; after_trip, a trip it
 * ran. Without that link (another vehicle runs the trip) nothing is written,
 * as vehicle_state is then written off_duty without coordinates. `late`: a
 * position on a trip whose window had closed before it arrived (server#374).
 */
function recentPositionQuery(sql: postgres.ISql, rp: RecentPositionWrite, v: string, late = false): postgres.PendingQuery<postgres.Row[]> {
  const cond = late
    ? sql`ti.vehicle_id = ${v} and ti.status = 'completed'`
    : rp.phase === 'on_trip'
      ? sql`ti.vehicle_id = ${v} and ti.status in ('planned', 'active')`
      : sql`ti.vehicle_id = ${v}`;
  return sql`
    insert into public.recent_position
      (operator_id, vehicle_id, fix_time, shift_id, device_id, phase, trip_instance_id, location, speed_kmh, heading, accuracy_m)
    select ti.operator_id, ${v}, ${rp.fixTime}::timestamptz,
           (select s.id from public.shift s where s.id = ${rp.shiftId}::uuid and s.operator_id = ti.operator_id),
           ${rp.deviceId}, ${rp.phase}, ti.id,
           extensions.st_setsrid(extensions.st_makepoint(${rp.lon}, ${rp.lat}), 4326)::extensions.geography,
           ${rp.speedKmh}::real, ${rp.heading}::real, ${rp.accuracyM}::real
      from public.trip_instance ti
     where ti.id = ${rp.tripInstanceId}::uuid and ${cond}
    on conflict (vehicle_id, fix_time) do nothing`;
}

function vehicleStateQuery(sql: postgres.TransactionSql, vs: VehicleStateWrite, v: string): postgres.PendingQuery<postgres.Row[]> {
  const tid = vs.tripInstanceId;
  const cond = vs.phase === 'on_trip'
    ? sql`ti.vehicle_id = ${v} and ti.status in ('planned', 'active')`
    : vs.phase === 'after_trip'
      ? sql`ti.vehicle_id = ${v}`
      : sql`(ti.vehicle_id = ${v} or ti.vehicle_id is null) and ti.status = 'planned'`;
  const linked = tid === null
    ? sql`null::uuid`
    : sql`(select ti.id from public.trip_instance ti where ti.id = ${tid} and ${cond})`;
  // The phase holds without a trip (before_start for a trip any vehicle may run) or with the trip linked.
  const ok = tid === null ? sql`true` : sql`x.tid is not null`;
  const seq = vs.atStopSequence;
  const atStop = vs.phase === 'at_start_stop' && seq !== null
    ? sql`case when x.tid is not null then coalesce(
        (select ps.stop_id from public.trip_instance ti
           join public.pattern_stop ps on ps.pattern_id = ti.pattern_id and ps.stop_sequence = ${seq}
          where ti.id = x.tid),
        (select tis.stop_id from public.trip_instance_stop tis
          where tis.trip_instance_id = x.tid and tis.stop_sequence = ${seq})) end`
    : sql`null::uuid`;
  const pos = vs.position;
  const point = pos === null
    ? sql`null::extensions.geography`
    : sql`case when ${ok} then extensions.st_setsrid(extensions.st_makepoint(${pos.lon}, ${pos.lat}), 4326)::extensions.geography end`;
  const num = (x: number | null | undefined) => (x === null || x === undefined ? sql`null::real` : sql`case when ${ok} then ${x}::real end`);
  return sql`
    with x as (select ${linked} as tid)
    insert into public.vehicle_state
      (vehicle_id, operator_id, phase, trip_instance_id, at_stop_id, location, speed_kmh, heading, accuracy_m, recorded_at, last_trip_ended_at)
    select ${vs.vehicleId}, ${vs.operatorId},
           case when ${ok} then ${vs.phase}::text else 'off_duty' end,
           x.tid, ${atStop}, ${point}, ${num(pos?.speedKmh)}, ${num(pos?.heading)}, ${num(pos?.accuracyM)},
           ${vs.recordedAt}, ${vs.lastTripEndedAt}::timestamptz
      from x
    on conflict (vehicle_id) do update set
      phase = excluded.phase,
      trip_instance_id = excluded.trip_instance_id,
      at_stop_id = excluded.at_stop_id,
      location = excluded.location,
      speed_kmh = excluded.speed_kmh,
      heading = excluded.heading,
      accuracy_m = excluded.accuracy_m,
      recorded_at = excluded.recorded_at,
      last_trip_ended_at = greatest(public.vehicle_state.last_trip_ended_at, excluded.last_trip_ended_at)
    where public.vehicle_state.recorded_at < excluded.recorded_at`;
}

/** The parts of the core snapshot that come from an operator's timetable. */
export interface CoreTimetable {
  operators: OperatorRow[];
  shapes: ShapeRow[];
  patterns: PatternRow[];
  patternStops: PatternStopRow[];
}

const emptyCoreTimetable = (): CoreTimetable => ({ operators: [], shapes: [], patterns: [], patternStops: [] });

/** Office operators' operators, shapes, patterns and pattern stops, by operator. */
async function loadCoreTimetables(sql: postgres.TransactionSql): Promise<Map<string, CoreTimetable>> {
  const [operators, shapes, patterns, patternStops] = await Promise.all([
    sql<{ id: string; timezone: string; shift_end_margin_minutes: number; shift_idle_end_minutes: number }[]>`
      select o.id, o.timezone, o.shift_end_margin_minutes, o.shift_idle_end_minutes from public.operator o where ${office(sql, 'o.id')}`,
    sql<{ id: string; operator_id: string; coordinates: [number, number][]; length_m: number }[]>`
      select sh.id, sh.operator_id,
             (extensions.st_asgeojson(sh.geom::extensions.geometry, 6)::json -> 'coordinates') as coordinates,
             extensions.st_length(sh.geom) as length_m
        from public.shape sh
       where ${office(sql, 'sh.operator_id')}`,
    sql<{ id: string; operator_id: string; route_id: string; shape_id: string | null }[]>`
      select p.id, p.operator_id, p.route_id, p.shape_id
        from public.trip_pattern p
       where ${office(sql, 'p.operator_id')}`,
    sql<{
      pattern_id: string; stop_sequence: number; stop_id: string; lon: number; lat: number;
      dist_along_shape: number | null; arrival_offset: number; departure_offset: number;
    }[]>`
      select ps.pattern_id, ps.stop_sequence, ps.stop_id,
             extensions.st_x(s.location::extensions.geometry) as lon,
             extensions.st_y(s.location::extensions.geometry) as lat,
             ps.dist_along_shape, ps.arrival_offset, ps.departure_offset
        from public.pattern_stop ps
        join public.stop s on s.id = ps.stop_id
       where ${office(sql, 'ps.operator_id')}`,
  ]);
  const by = new Map<string, CoreTimetable>();
  groupInto(by, emptyCoreTimetable, operators, (o) => o.id, (t, o) => t.operators.push({
    id: o.id, timezone: o.timezone, shiftEndMarginS: o.shift_end_margin_minutes * 60, shiftIdleEndS: o.shift_idle_end_minutes * 60,
  }));
  groupInto(by, emptyCoreTimetable, shapes, (s) => s.operator_id, (t, s) => t.shapes.push({
    id: s.id, operatorId: s.operator_id, coordinates: s.coordinates, lengthM: s.length_m,
  }));
  groupInto(by, emptyCoreTimetable, patterns, (p) => p.operator_id, (t, p) => t.patterns.push({
    id: p.id, operatorId: p.operator_id, routeId: p.route_id, shapeId: p.shape_id,
  }));
  // Pattern stops by their pattern's operator (an operator_id column would add bytes per row on every office reload).
  const patternOperator = new Map(patterns.map((p) => [p.id, p.operator_id]));
  groupInto(by, emptyCoreTimetable, patternStops, (s) => patternOperator.get(s.pattern_id), (t, s) => t.patternStops.push({
    patternId: s.pattern_id, sequence: s.stop_sequence, stopId: s.stop_id, lon: s.lon, lat: s.lat,
    distAlongShape: s.dist_along_shape, arrivalOffsetS: s.arrival_offset, departureOffsetS: s.departure_offset,
  }));
  return by;
}

/** The office operators' timetables as one (loops, not push(...rows): an operator can have tens of thousands of pattern stops). */
function mergeTimetables(office: ReadonlyMap<string, CoreTimetable>): CoreTimetable {
  const out = emptyCoreTimetable();
  for (const t of office.values()) {
    for (const r of t.operators) out.operators.push(r);
    for (const r of t.shapes) out.shapes.push(r);
    for (const r of t.patterns) out.patterns.push(r);
    for (const r of t.patternStops) out.patternStops.push(r);
  }
  return out;
}
