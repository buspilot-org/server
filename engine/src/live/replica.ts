/**
 * SPIKE (server#282): keeps the live hub's access, follows and trips parts
 * current from replicated row changes (store/replication.ts) instead of
 * notify-triggered and periodic reloads.
 *
 * - access: applied row by row (keyed maps, so deletes, which carry only the
 *   primary key, find their row).
 * - trips: trip_instance, trip_instance_stop and stop_event rows applied to
 *   the instances in memory; an instance that enters the trips part from
 *   outside (its events were never loaded) is read once by id.
 * - follows: its rows are derived by joins (a follow's stop, its pattern,
 *   whether an audience uses the stop), so a change reloads the follows part
 *   once, debounced, instead of every 60 s. A next step would reload only the
 *   devices whose rows changed.
 * - the heartbeat row (private.replication_heartbeat) proves the stream is
 *   alive: replicated parts count as fresh as of its arrival.
 */
import type postgres from 'postgres';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { RowChange } from '../store/replication.ts';
import { loadDeviceFollows, loadLiveInstances, loadLiveSnapshot } from '../store/live.ts';
import type { LiveHub } from './hub.ts';
import type { LiveInstanceRow, LiveSnapshot, StaffRole } from './types.ts';

type Row = Record<string, unknown>;
type AccessPart = Pick<LiveSnapshot, 'staffRoles' | 'driverVehicles' | 'memberships' | 'audienceRoutes' | 'tripAudiences'>;

export const ACCESS_TABLES: ReadonlySet<string> = new Set(['staff_role', 'bus_account', 'driver_vehicle', 'membership', 'audience_route', 'trip_instance_audience']);
export const FOLLOWS_TABLES: ReadonlySet<string> = new Set(['subscription', 'subscription_route', 'followed_stop_log']);
export const TRIPS_TABLES: ReadonlySet<string> = new Set(['trip_instance', 'trip_instance_stop', 'stop_event']);

const s = (v: unknown): string => String(v);
const d = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(s(v)));
const dateText = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : s(v));
const DAY_MS = 86_400_000;

export interface ReplicaOptions {
  sql: postgres.Sql;
  hub: LiveHub;
  log: Logger;
  now?: () => Date;
}

export class LiveReplica {
  readonly #sql: postgres.Sql;
  readonly #hub: LiveHub;
  readonly #log: Logger;
  readonly #now: () => Date;
  // access, by primary key
  #staff = new Map<string, { operatorId: string; userId: string; role: StaffRole }>();
  #bus = new Set<string>();
  #drivers = new Map<string, { operatorId: string; userId: string; vehicleId: string }>();
  #members = new Map<string, { deviceId: string; audienceId: string; operatorId: string; revoked: boolean }>();
  #audRoutes = new Map<string, { audienceId: string; routeId: string; canSeeMap: boolean }>();
  #tripAud = new Map<string, { tripInstanceId: string; audienceId: string; canSeeMap: boolean }>();
  // trips
  #instances = new Map<string, LiveInstanceRow>();
  #followsTimer: NodeJS.Timeout | null = null;
  #pendingDevices = new Set<string>();
  #pendingSubs = new Set<string>();
  #deviceLoading = false;
  readonly metrics = { applied: 0, instanceFetches: 0, followsReloads: 0, deviceFollowsReloads: 0, heartbeatLagMs: null as number | null };

  constructor(o: ReplicaOptions) {
    this.#sql = o.sql;
    this.#hub = o.hub;
    this.#log = o.log;
    this.#now = o.now ?? (() => new Date());
  }

  /** After each (re)connect: access with keys, trips and follows, in one repeatable-read transaction. */
  async sync(): Promise<void> {
    const access = await this.#sql.begin('isolation level repeatable read read only', async (tx) => {
      await tx`set local statement_timeout = '30s'`;
      const [staff, bus, drivers, members, audRoutes, tripAud] = await Promise.all([
        tx<{ operator_id: string; user_id: string; role: StaffRole }[]>`select operator_id, user_id, role from public.staff_role`,
        tx<{ user_id: string }[]>`select user_id from private.bus_account`,
        tx<{ operator_id: string; user_id: string; vehicle_id: string }[]>`select operator_id, user_id, vehicle_id from public.driver_vehicle`,
        tx<{ id: string; device_id: string; audience_id: string; operator_id: string }[]>`
          select id, device_id, audience_id, operator_id from public.membership where revoked_at is null`,
        tx<{ audience_id: string; route_id: string; can_see_map: boolean }[]>`select audience_id, route_id, can_see_map from public.audience_route`,
        tx<{ trip_instance_id: string; audience_id: string; can_see_map: boolean }[]>`
          select trip_instance_id, audience_id, can_see_map from public.trip_instance_audience`,
      ]);
      return { staff, bus, drivers, members, audRoutes, tripAud };
    });
    this.#staff = new Map(access.staff.map((r) => [`${r.operator_id}|${r.user_id}`, { operatorId: r.operator_id, userId: r.user_id, role: r.role }]));
    this.#bus = new Set(access.bus.map((r) => r.user_id));
    this.#drivers = new Map(access.drivers.map((r) => [`${r.operator_id}|${r.user_id}|${r.vehicle_id}`, { operatorId: r.operator_id, userId: r.user_id, vehicleId: r.vehicle_id }]));
    this.#members = new Map(access.members.map((r) => [r.id, { deviceId: r.device_id, audienceId: r.audience_id, operatorId: r.operator_id, revoked: false }]));
    this.#audRoutes = new Map(access.audRoutes.map((r) => [`${r.audience_id}|${r.route_id}`, { audienceId: r.audience_id, routeId: r.route_id, canSeeMap: r.can_see_map }]));
    this.#tripAud = new Map(access.tripAud.map((r) => [`${r.trip_instance_id}|${r.audience_id}`, { tripInstanceId: r.trip_instance_id, audienceId: r.audience_id, canSeeMap: r.can_see_map }]));
    const loaded = await loadLiveSnapshot(this.#sql, ['trips', 'follows']);
    this.#instances = new Map((loaded.instances ?? []).map((i) => [i.id, i]));
    this.#hub.applyParts({ ...this.#accessPart(), instances: loaded.instances ?? [], subscriptions: loaded.subscriptions ?? [], followedStops: loaded.followedStops ?? [] },
      ['access', 'trips', 'follows'], { all: true });
  }

  #accessPart(): AccessPart {
    return {
      staffRoles: [...this.#staff.values()].map((r) => ({ ...r, bus: this.#bus.has(r.userId) })),
      driverVehicles: [...this.#drivers.values()],
      memberships: [...this.#members.values()].filter((m) => !m.revoked).map(({ deviceId, audienceId, operatorId }) => ({ deviceId, audienceId, operatorId })),
      audienceRoutes: [...this.#audRoutes.values()],
      tripAudiences: [...this.#tripAud.values()],
    };
  }

  /** Applies a batch of replicated changes and tells the hub once. */
  apply(changes: readonly RowChange[]): void {
    let access = false;
    let follows = false;
    let truncated = false;
    const trips = new Set<string>();
    const fetch = new Set<string>();
    for (const c of changes) {
      this.metrics.applied++;
      if (c.op === 'truncate') { truncated = true; continue; }
      if (c.table === 'replication_heartbeat') {
        const at = d(c.row.at);
        if (at) this.metrics.heartbeatLagMs = Date.now() - at.getTime();
        this.#hub.markFresh(['access', 'trips', 'follows']);
        continue;
      }
      if (ACCESS_TABLES.has(c.table)) { this.#applyAccess(c); access = true; continue; }
      if (FOLLOWS_TABLES.has(c.table)) {
        // Reload only the devices whose follows changed; a row without its device (a log delete) reloads all.
        const dev = c.row.device_id;
        if (c.table === 'subscription_route' && c.row.subscription_id) this.#pendingSubs.add(s(c.row.subscription_id));
        else if (dev) this.#pendingDevices.add(s(dev));
        else follows = true;
        continue;
      }
      if (TRIPS_TABLES.has(c.table)) this.#applyTrip(c, trips, fetch);
      // An audience's stop use depends on trip_instance_audience and trip_instance_stop.
      if (c.table === 'trip_instance_stop') follows = true;
    }
    if (truncated) throw new Error('a published table was truncated');
    if (access) {
      this.#hub.applyParts(this.#accessPart(), [], { all: true });
    }
    if (trips.size > 0) {
      const routeIds = new Set<string>();
      for (const id of trips) { const r = this.#instances.get(id)?.routeId; if (r) routeIds.add(r); }
      this.#hub.applyParts({ instances: [...this.#instances.values()] }, [], { all: false, routeIds: [...routeIds], tripIds: [...trips] });
    }
    if (fetch.size > 0) void this.#fetchInstances([...fetch]);
    if (follows) this.#reloadFollowsSoon();
    else void this.#reloadDevices();
  }

  /** One device-scoped follows read at a time, so an older read never overwrites a newer one. */
  async #reloadDevices(): Promise<void> {
    if (this.#deviceLoading || (this.#pendingDevices.size === 0 && this.#pendingSubs.size === 0)) return;
    this.#deviceLoading = true;
    const devices = new Set(this.#pendingDevices);
    const subs = [...this.#pendingSubs];
    this.#pendingDevices.clear();
    this.#pendingSubs.clear();
    try {
      if (subs.length > 0) {
        const rows = await this.#sql<{ device_id: string }[]>`select device_id from public.subscription where id = any(${subs}::uuid[])`;
        for (const r of rows) devices.add(r.device_id);
      }
      if (devices.size > 0) {
        this.metrics.deviceFollowsReloads++;
        const loaded = await loadDeviceFollows(this.#sql, [...devices]);
        const cur = this.#hub.snapshot;
        if (!cur) throw new Error('the live snapshot is not loaded yet');
        this.#hub.applyParts({
          subscriptions: [...cur.subscriptions.filter((x) => !devices.has(x.deviceId)), ...(loaded.subscriptions ?? [])],
          followedStops: [...cur.followedStops.filter((x) => !devices.has(x.deviceId)), ...(loaded.followedStops ?? [])],
        }, [], { all: true });
      }
    } catch (err) {
      this.#log.warn('device follows reload failed', { error: errorMessage(err) });
      this.#reloadFollowsSoon();
    } finally {
      this.#deviceLoading = false;
    }
    void this.#reloadDevices();
  }

  #applyAccess(c: Exclude<RowChange, { op: 'truncate' }>): void {
    const r = c.row;
    const del = c.op === 'delete';
    switch (c.table) {
      case 'staff_role': {
        const k = `${s(r.operator_id)}|${s(r.user_id)}`;
        if (c.op === 'update' && c.old) this.#staff.delete(`${s(c.old.operator_id)}|${s(c.old.user_id)}`);
        if (del) this.#staff.delete(k); else this.#staff.set(k, { operatorId: s(r.operator_id), userId: s(r.user_id), role: r.role as StaffRole });
        break;
      }
      case 'bus_account':
        if (del) this.#bus.delete(s(r.user_id)); else this.#bus.add(s(r.user_id));
        break;
      case 'driver_vehicle': {
        const k = `${s(r.operator_id)}|${s(r.user_id)}|${s(r.vehicle_id)}`;
        if (del) this.#drivers.delete(k); else this.#drivers.set(k, { operatorId: s(r.operator_id), userId: s(r.user_id), vehicleId: s(r.vehicle_id) });
        break;
      }
      case 'membership':
        if (del) this.#members.delete(s(r.id));
        else this.#members.set(s(r.id), { deviceId: s(r.device_id), audienceId: s(r.audience_id), operatorId: s(r.operator_id), revoked: r.revoked_at !== null });
        break;
      case 'audience_route': {
        const k = `${s(r.audience_id)}|${s(r.route_id)}`;
        if (del) this.#audRoutes.delete(k); else this.#audRoutes.set(k, { audienceId: s(r.audience_id), routeId: s(r.route_id), canSeeMap: r.can_see_map === true });
        break;
      }
      case 'trip_instance_audience': {
        const k = `${s(r.trip_instance_id)}|${s(r.audience_id)}`;
        if (del) this.#tripAud.delete(k); else this.#tripAud.set(k, { tripInstanceId: s(r.trip_instance_id), audienceId: s(r.audience_id), canSeeMap: r.can_see_map === true });
        break;
      }
    }
  }

  /** The trips part's conditions (store/live.ts tripsPartConditions) in memory, without "has a subscription". */
  #inPart(r: Row): boolean {
    const now = this.#now().getTime();
    const day = (offset: number): string => new Date(now + offset * DAY_MS).toISOString().slice(0, 10);
    const date = dateText(r.service_date);
    const ended = d(r.ended_at);
    return (date >= day(-2) && date <= day(2))
      || r.status === 'active'
      || (r.status === 'planned' && date >= day(-1))
      || (ended !== null && ended.getTime() > now - DAY_MS);
  }

  #applyTrip(c: Exclude<RowChange, { op: 'truncate' }>, touched: Set<string>, fetch: Set<string>): void {
    const r = c.row;
    if (c.table === 'trip_instance') {
      const id = s(r.id);
      if (c.op === 'delete' || !this.#inPart(r)) {
        if (this.#instances.delete(id)) touched.add(id);
        return;
      }
      const prev = this.#instances.get(id);
      // Entering the part from outside: its stop events and planned stops were never loaded.
      if (!prev && c.op === 'update') { fetch.add(id); return; }
      // Unchanged TOASTed columns arrive as undefined: keep the old value.
      const pick = <T>(col: string, cur: T | undefined, map: (v: unknown) => T): T => (r[col] === undefined && cur !== undefined ? cur : map(r[col]));
      this.#instances.set(id, {
        id, operatorId: s(r.operator_id), kind: r.kind as LiveInstanceRow['kind'],
        tripId: (r.trip_id ?? null) as string | null, patternId: (r.pattern_id ?? null) as string | null, routeId: (r.route_id ?? null) as string | null,
        serviceDate: dateText(r.service_date), status: r.status as LiveInstanceRow['status'], vehicleId: (r.vehicle_id ?? null) as string | null,
        visibleUntil: d(r.visible_until), title: pick('title', prev?.title, (v) => (v ?? null) as LiveInstanceRow['title']),
        startedAt: d(r.started_at), endedAt: d(r.ended_at), offRouteSince: d(r.off_route_since),
        stopEvents: prev?.stopEvents ?? [], plannedStops: prev?.plannedStops ?? [],
      });
      touched.add(id);
      return;
    }
    const inst = this.#instances.get(s(r.trip_instance_id));
    if (!inst) return;
    const seq = Number(r.stop_sequence);
    if (c.table === 'stop_event') {
      const events = inst.stopEvents.filter((e) => e.sequence !== seq);
      const blank = r.state === 'upcoming' && r.eta == null && r.arrived_at == null && r.departed_at == null && r.passed_at == null;
      if (c.op !== 'delete' && !blank) {
        events.push({ sequence: seq, state: r.state as LiveInstanceRow['stopEvents'][number]['state'], eta: d(r.eta), arrivedAt: d(r.arrived_at), departedAt: d(r.departed_at), passedAt: d(r.passed_at) });
      }
      inst.stopEvents = events;
    } else {
      const planned = inst.plannedStops.filter((p) => p.sequence !== seq);
      if (c.op !== 'delete') planned.push({ sequence: seq, stopId: s(r.stop_id), plannedArrival: d(r.planned_arrival), plannedDeparture: d(r.planned_departure) });
      inst.plannedStops = planned.sort((a, b) => a.sequence - b.sequence);
    }
    touched.add(inst.id);
  }

  async #fetchInstances(ids: string[]): Promise<void> {
    this.metrics.instanceFetches++;
    try {
      const rows = await loadLiveInstances(this.#sql, ids);
      for (const i of rows) this.#instances.set(i.id, i);
      this.#hub.applyParts({ instances: [...this.#instances.values()] }, [], { all: false, routeIds: rows.flatMap((i) => (i.routeId ? [i.routeId] : [])), tripIds: ids });
    } catch (err) {
      this.#log.warn('reading trip instances that entered the trips part failed', { error: errorMessage(err) });
    }
  }

  #reloadFollowsSoon(): void {
    if (this.#followsTimer) return;
    this.#followsTimer = setTimeout(() => {
      this.#followsTimer = null;
      this.metrics.followsReloads++;
      loadLiveSnapshot(this.#sql, ['follows'])
        .then((loaded) => { this.#hub.applyParts({ subscriptions: loaded.subscriptions ?? [], followedStops: loaded.followedStops ?? [] }, [], { all: true }); })
        .catch((err: unknown) => { this.#log.warn('follows reload after a change failed', { error: errorMessage(err) }); this.#reloadFollowsSoon(); });
    }, 500);
    this.#followsTimer.unref();
  }

  close(): void {
    if (this.#followsTimer) clearTimeout(this.#followsTimer);
  }
}
