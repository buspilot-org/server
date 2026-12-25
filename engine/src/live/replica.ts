/**
 * Keeps the live hub's access, follows and trips parts current from the
 * change log (store/replication.ts, server#283), instead of reloading them
 * on every notification and every LIVE_RELOAD_SECONDS.
 *
 * - access: applied row by row (keyed maps; deletes carry only the key).
 * - trips: trip_instance, trip_instance_stop and stop_event rows applied to
 *   the instances in memory. A changed instance is a new object (older
 *   directories keep theirs). An instance that enters the part from outside
 *   (its events were never loaded) is read once by id. Time moves the part's
 *   window without any row changing: a prune every few minutes, and a
 *   re-read of the part when the date changes.
 * - follows: rows built by joins (a follow's pattern, whether an audience
 *   still uses a stop), so a change reads that device's follows again. What
 *   changes an audience's stop use (an audience trip's planned stops, its
 *   audiences) reads the whole part again, debounced, as does a slow timer.
 *
 * Reads that started before a sync are dropped when they finish (epoch).
 * Logs hold table names and counts, never row contents.
 */
import type postgres from 'postgres';
import { NO_GATE, type LoadGate } from '../core/load-gate.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { localDate } from '../core/time.ts';
import type { RowChange } from '../store/replication.ts';
import { loadDeviceFollows, loadLiveInstances, loadLiveSnapshot } from '../store/live.ts';
import type { AccessGroup } from './access.ts';
import type { LiveHub } from './hub.ts';
import type { LiveInstanceRow, LivePart, LiveSnapshot, StaffRole } from './types.ts';

type Change = Exclude<RowChange, { op: 'truncate' }>;
type AccessPart = Pick<LiveSnapshot, 'staffRoles' | 'driverVehicles' | 'memberships' | 'audienceRoutes' | 'tripAudiences'>;

/** The parts the change log keeps current. */
export const REPLICATED_PARTS: readonly LivePart[] = ['access', 'trips', 'follows'];
const ACCESS_TABLES: ReadonlySet<string> = new Set(['staff_role', 'bus_account', 'driver_vehicle', 'membership', 'audience_route', 'trip_instance_audience']);
const FOLLOWS_TABLES: ReadonlySet<string> = new Set(['subscription', 'subscription_route', 'followed_stop_log']);
const TRIPS_TABLES: ReadonlySet<string> = new Set(['trip_instance', 'trip_instance_stop', 'stop_event']);
/** A whole follows read after an audience change waits this long (coalesces bursts, e.g. new instances) (ms). */
const FOLLOWS_DEBOUNCE_MS = 500;
/** The follows part depends on time (an audience trip's visible_until): read whole this often anyway (ms). */
const FOLLOWS_SLOW_MS = 15 * 60_000;
/** Instances that left the trips part's window by time alone are dropped this often (ms). */
const PRUNE_MS = 5 * 60_000;

const s = (v: unknown): string => String(v);
const d = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(s(v)));
const dateText = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : s(v));
const DAY_MS = 86_400_000;

export interface ReplicaOptions {
  sql: postgres.Sql;
  hub: LiveHub;
  log: Logger;
  /** Asks the change log for a fresh snapshot (something could not be applied). */
  resync: () => void;
  now?: () => Date;
  /** One large load at a time (server#324). */
  loadGate?: Pick<LoadGate, 'run'>;
}

export class LiveReplica {
  readonly #gate: Pick<LoadGate, 'run'>;
  readonly #sql: postgres.Sql;
  readonly #hub: LiveHub;
  readonly #log: Logger;
  readonly #resync: () => void;
  readonly #now: () => Date;
  /** Increased by every sync: reads started before it are dropped. */
  #epoch = 0;
  // access, by key
  #staff = new Map<string, { operatorId: string; userId: string; role: StaffRole }>();
  #bus = new Set<string>();
  #drivers = new Map<string, { operatorId: string; userId: string; vehicleId: string }>();
  #members = new Map<string, { deviceId: string; audienceId: string; operatorId: string }>();
  #audRoutes = new Map<string, { audienceId: string; routeId: string; canSeeMap: boolean }>();
  #tripAud = new Map<string, { tripInstanceId: string; audienceId: string; canSeeMap: boolean }>();
  // trips
  #instances = new Map<string, LiveInstanceRow>();
  /** subscription id → its trip instance (trip subscriptions keep an instance in the trips part). */
  #subTrips = new Map<string, string>();
  #windowDate = '';
  /** Instances being read by id, with the changes that arrived meanwhile (replayed after the read). */
  #fetching = new Map<string, Change[]>();
  // follows
  #pendingDevices = new Set<string>();
  #pendingSubs = new Set<string>();
  #deviceLoading = false;
  #followsTimer: NodeJS.Timeout | null = null;
  /** Devices whose follows were read while a read of the whole follows part ran: read again after it (it may be older). */
  #followsReadDevices: Set<string> | null = null;
  /** Wait before reading the whole follows part again after a failure (doubles up to a minute). */
  #followsRetryMs = FOLLOWS_DEBOUNCE_MS;
  readonly #timers: NodeJS.Timeout[] = [];
  readonly metrics = { applied: 0, syncs: 0, instanceFetches: 0, followsReloads: 0, deviceFollowsReloads: 0, pruned: 0, readFailures: 0 };

  constructor(o: ReplicaOptions) {
    this.#sql = o.sql;
    this.#hub = o.hub;
    this.#log = o.log;
    this.#resync = o.resync;
    this.#now = o.now ?? (() => new Date());
    this.#gate = o.loadGate ?? NO_GATE;
  }

  /** Starts the prune and slow follows timers. */
  start(): void {
    const prune = setInterval(() => { this.#prune(); }, PRUNE_MS);
    const follows = setInterval(() => { this.#reloadFollowsSoon(); }, FOLLOWS_SLOW_MS);
    prune.unref();
    follows.unref();
    this.#timers.push(prune, follows);
  }

  /** After each (re)connect: access with keys, trips and follows; applies nothing once `current()` is false. */
  async sync(current: () => boolean = () => true): Promise<void> {
    return this.#gate.run(() => this.#sync(current));
  }

  async #sync(current: () => boolean): Promise<void> {
    const epoch = ++this.#epoch;
    const access = await this.#sql.begin('isolation level repeatable read read only', async (tx) => {
      await tx`set local statement_timeout = '30s'`;
      const [staff, bus, drivers, members, audRoutes, tripAud, subTrips] = await Promise.all([
        tx<{ operator_id: string; user_id: string; role: StaffRole }[]>`select operator_id, user_id, role from public.staff_role`,
        tx<{ user_id: string }[]>`select user_id from private.bus_account`,
        tx<{ operator_id: string; user_id: string; vehicle_id: string }[]>`select operator_id, user_id, vehicle_id from public.driver_vehicle`,
        tx<{ id: string; device_id: string; audience_id: string; operator_id: string }[]>`
          select id, device_id, audience_id, operator_id from public.membership where revoked_at is null`,
        tx<{ audience_id: string; route_id: string; can_see_map: boolean }[]>`select audience_id, route_id, can_see_map from public.audience_route`,
        tx<{ trip_instance_id: string; audience_id: string; can_see_map: boolean }[]>`
          select trip_instance_id, audience_id, can_see_map from public.trip_instance_audience`,
        tx<{ id: string; trip_instance_id: string }[]>`select id, trip_instance_id from public.subscription where trip_instance_id is not null`,
      ]);
      return { staff, bus, drivers, members, audRoutes, tripAud, subTrips };
    });
    const loaded = await loadLiveSnapshot(this.#sql, ['trips', 'follows']);
    if (!current() || epoch !== this.#epoch) return;
    this.#staff = new Map(access.staff.map((r) => [`${r.operator_id}|${r.user_id}`, { operatorId: r.operator_id, userId: r.user_id, role: r.role }]));
    this.#bus = new Set(access.bus.map((r) => r.user_id));
    this.#drivers = new Map(access.drivers.map((r) => [`${r.operator_id}|${r.user_id}|${r.vehicle_id}`, { operatorId: r.operator_id, userId: r.user_id, vehicleId: r.vehicle_id }]));
    this.#members = new Map(access.members.map((r) => [r.id, { deviceId: r.device_id, audienceId: r.audience_id, operatorId: r.operator_id }]));
    this.#audRoutes = new Map(access.audRoutes.map((r) => [`${r.audience_id}|${r.route_id}`, { audienceId: r.audience_id, routeId: r.route_id, canSeeMap: r.can_see_map }]));
    this.#tripAud = new Map(access.tripAud.map((r) => [`${r.trip_instance_id}|${r.audience_id}`, { tripInstanceId: r.trip_instance_id, audienceId: r.audience_id, canSeeMap: r.can_see_map }]));
    this.#subTrips = new Map(access.subTrips.map((r) => [r.id, r.trip_instance_id]));
    this.#instances = new Map((loaded.instances ?? []).map((i) => [i.id, i]));
    this.#windowDate = this.#today();
    this.#pendingDevices.clear();
    this.#pendingSubs.clear();
    this.#fetching.clear();
    this.metrics.syncs++;
    this.#hub.applyChangeLog(
      { ...this.#accessPart(), instances: loaded.instances ?? [], subscriptions: loaded.subscriptions ?? [], followedStops: loaded.followedStops ?? [], pausedFollows: loaded.pausedFollows ?? [] },
      { loadedParts: REPLICATED_PARTS },
      { all: true },
    );
  }

  #accessPart(): AccessPart {
    return {
      staffRoles: [...this.#staff.values()].map((r) => ({ ...r, bus: this.#bus.has(r.userId) })),
      driverVehicles: [...this.#drivers.values()],
      memberships: [...this.#members.values()],
      audienceRoutes: [...this.#audRoutes.values()],
      tripAudiences: [...this.#tripAud.values()],
    };
  }

  /** Applies a batch of changes and tells the hub once per kind. Throws on what it cannot apply (the caller resyncs). */
  apply(changes: readonly RowChange[]): void {
    let access = false;
    let followsAll = false;
    const next = new Map<string, LiveInstanceRow | null>();
    const fetch = new Set<string>();
    for (const c of changes) {
      this.metrics.applied++;
      if (c.op === 'truncate') throw new Error(`table ${c.table} was truncated`);
      if (ACCESS_TABLES.has(c.table)) {
        this.#applyAccess(c);
        access = true;
        // Which audience trips use a stop (the follows part).
        if (c.table === 'trip_instance_audience') followsAll = true;
      } else if (FOLLOWS_TABLES.has(c.table)) {
        this.#applyFollow(c, fetch);
      } else if (TRIPS_TABLES.has(c.table)) {
        const id = s(c.table === 'trip_instance' ? c.row.id : c.row.trip_instance_id);
        if (c.table === 'trip_instance_stop' && this.#hasAudience(id)) followsAll = true;
        const waiting = this.#fetching.get(id);
        if (waiting) waiting.push(c);
        else this.#applyTrip(c, next, fetch);
      }
    }
    if (access) this.#hub.applyChangeLog(this.#accessPart(), { changed: new Set<AccessGroup>(['people']) }, { all: true });
    if (next.size > 0) this.#commitInstances(next);
    const toFetch = [...fetch].filter((id) => !this.#fetching.has(id));
    if (toFetch.length > 0) void this.#fetchInstances(toFetch);
    if (followsAll) this.#reloadFollowsSoon();
    void this.#reloadDevices();
  }

  #hasAudience(tripInstanceId: string): boolean {
    for (const k of this.#tripAud.keys()) if (k.startsWith(`${tripInstanceId}|`)) return true;
    return false;
  }

  #applyAccess(c: Change): void {
    const r = c.row;
    const del = c.op === 'delete';
    const old = c.op === 'update' ? c.old ?? null : null;
    switch (c.table) {
      case 'staff_role':
        if (old) this.#staff.delete(`${s(old.operator_id)}|${s(old.user_id)}`);
        if (del) this.#staff.delete(`${s(r.operator_id)}|${s(r.user_id)}`);
        else this.#staff.set(`${s(r.operator_id)}|${s(r.user_id)}`, { operatorId: s(r.operator_id), userId: s(r.user_id), role: r.role as StaffRole });
        break;
      case 'bus_account':
        if (old) this.#bus.delete(s(old.user_id));
        if (del) this.#bus.delete(s(r.user_id)); else this.#bus.add(s(r.user_id));
        break;
      case 'driver_vehicle':
        if (old) this.#drivers.delete(`${s(old.operator_id)}|${s(old.user_id)}|${s(old.vehicle_id)}`);
        if (del) this.#drivers.delete(`${s(r.operator_id)}|${s(r.user_id)}|${s(r.vehicle_id)}`);
        else this.#drivers.set(`${s(r.operator_id)}|${s(r.user_id)}|${s(r.vehicle_id)}`, { operatorId: s(r.operator_id), userId: s(r.user_id), vehicleId: s(r.vehicle_id) });
        break;
      case 'membership':
        // Revoked memberships give no access: as the sync reads them.
        if (del || r.revoked_at !== null) this.#members.delete(s(r.id));
        else this.#members.set(s(r.id), { deviceId: s(r.device_id), audienceId: s(r.audience_id), operatorId: s(r.operator_id) });
        break;
      case 'audience_route':
        if (old) this.#audRoutes.delete(`${s(old.audience_id)}|${s(old.route_id)}`);
        if (del) this.#audRoutes.delete(`${s(r.audience_id)}|${s(r.route_id)}`);
        else this.#audRoutes.set(`${s(r.audience_id)}|${s(r.route_id)}`, { audienceId: s(r.audience_id), routeId: s(r.route_id), canSeeMap: r.can_see_map === true });
        break;
      case 'trip_instance_audience':
        if (old) this.#tripAud.delete(`${s(old.trip_instance_id)}|${s(old.audience_id)}`);
        if (del) this.#tripAud.delete(`${s(r.trip_instance_id)}|${s(r.audience_id)}`);
        else this.#tripAud.set(`${s(r.trip_instance_id)}|${s(r.audience_id)}`, { tripInstanceId: s(r.trip_instance_id), audienceId: s(r.audience_id), canSeeMap: r.can_see_map === true });
        break;
    }
  }

  #applyFollow(c: Change, fetch: Set<string>): void {
    const r = c.row;
    if (c.table === 'subscription_route') {
      if (r.subscription_id != null) this.#pendingSubs.add(s(r.subscription_id));
      return;
    }
    if (r.device_id != null) this.#pendingDevices.add(s(r.device_id));
    if (c.table !== 'subscription') return;
    const id = s(r.id);
    if (c.op === 'delete') { this.#subTrips.delete(id); return; }
    const trip = r.trip_instance_id == null ? null : s(r.trip_instance_id);
    if (trip === null) { this.#subTrips.delete(id); return; }
    this.#subTrips.set(id, trip);
    // A trip subscription keeps its instance in the trips part, also outside the window.
    if (!this.#instances.has(trip)) fetch.add(trip);
  }

  #today(): string {
    return this.#now().toISOString().slice(0, 10);
  }

  #subscribed(id: string): boolean {
    for (const t of this.#subTrips.values()) if (t === id) return true;
    return false;
  }

  /** The trips part's conditions (store/live.ts tripsPartConditions) in memory. */
  #inPart(r: Pick<LiveInstanceRow, 'id' | 'serviceDate' | 'status' | 'endedAt'>): boolean {
    const now = this.#now().getTime();
    const day = (offset: number): string => new Date(now + offset * DAY_MS).toISOString().slice(0, 10);
    return (r.serviceDate >= day(-2) && r.serviceDate <= day(2))
      || r.status === 'active'
      || (r.status === 'planned' && r.serviceDate >= day(-1))
      || (r.endedAt !== null && r.endedAt.getTime() > now - DAY_MS)
      || this.#subscribed(r.id);
  }

  /**
   * Whether the trips part holds this instance's stop events (store/live.ts
   * loadInstances: active, or of the operator's today or later).
   */
  #shown(r: Pick<LiveInstanceRow, 'operatorId' | 'serviceDate' | 'status'>): boolean {
    if (r.status === 'active') return true;
    const tz = this.#hub.snapshot?.operators.find((o) => o.id === r.operatorId)?.timezone;
    return tz === undefined || r.serviceDate >= localDate(this.#now(), tz);
  }

  /** `next`: the instances changed in this batch (null: removed), as new objects. */
  #applyTrip(c: Change, next: Map<string, LiveInstanceRow | null>, fetch: Set<string>): void {
    const r = c.row;
    const current = (id: string): LiveInstanceRow | undefined => {
      const n = next.get(id);
      return n === null ? undefined : n ?? this.#instances.get(id);
    };
    if (c.table === 'trip_instance') {
      const id = s(r.id);
      const prev = current(id);
      if (c.op === 'delete') {
        if (prev) next.set(id, null);
        return;
      }
      // Unchanged TOASTed columns (a long title) arrive as undefined: keep the old value.
      const title = r.title === undefined ? prev?.title ?? null : (r.title ?? null) as LiveInstanceRow['title'];
      const row: LiveInstanceRow = {
        id, operatorId: s(r.operator_id), kind: r.kind as LiveInstanceRow['kind'],
        tripId: (r.trip_id ?? null) as string | null, patternId: (r.pattern_id ?? null) as string | null, routeId: (r.route_id ?? null) as string | null,
        serviceDate: dateText(r.service_date), status: r.status as LiveInstanceRow['status'], vehicleId: (r.vehicle_id ?? null) as string | null,
        visibleUntil: d(r.visible_until), title, plannedStart: d(r.planned_start), startedAt: d(r.started_at), endedAt: d(r.ended_at), offRouteSince: d(r.off_route_since),
        stopEvents: prev?.stopEvents ?? [], plannedStops: prev?.plannedStops ?? [],
      };
      const shown = this.#shown(row);
      if (!shown) row.stopEvents = [];
      if (!this.#inPart(row)) {
        if (prev) next.set(id, null);
        return;
      }
      // Entering the part from outside: its stop events and planned stops were never read.
      // Shown again (e.g. active again on an earlier day): its stop events were not kept.
      if ((!prev && c.op === 'update') || (prev && shown && !this.#shown(prev))) { fetch.add(id); return; }
      next.set(id, row);
      return;
    }
    const id = s(r.trip_instance_id);
    const inst = current(id);
    if (!inst) return;
    const seq = Number(r.stop_sequence);
    if (c.table === 'stop_event') {
      if (!this.#shown(inst)) return;
      const stopEvents = inst.stopEvents.filter((e) => e.sequence !== seq);
      // Blank rows read like missing ones (store/live.ts skips them too).
      const blank = r.state === 'upcoming' && r.eta == null && r.arrived_at == null && r.departed_at == null && r.passed_at == null;
      if (c.op !== 'delete' && !blank) {
        stopEvents.push({ sequence: seq, state: r.state as LiveInstanceRow['stopEvents'][number]['state'], eta: d(r.eta), arrivedAt: d(r.arrived_at), departedAt: d(r.departed_at), passedAt: d(r.passed_at) });
      }
      next.set(id, { ...inst, stopEvents });
    } else {
      const plannedStops = inst.plannedStops.filter((p) => p.sequence !== seq);
      if (c.op !== 'delete') plannedStops.push({ sequence: seq, stopId: s(r.stop_id), plannedArrival: d(r.planned_arrival), plannedDeparture: d(r.planned_departure), anyOrder: r.any_order === true });
      next.set(id, { ...inst, plannedStops: plannedStops.sort((a, b) => a.sequence - b.sequence) });
    }
  }

  /** Swaps changed instances into the hub: only their lookups are rebuilt. */
  #commitInstances(next: ReadonlyMap<string, LiveInstanceRow | null>): void {
    const upserts: LiveInstanceRow[] = [];
    const removed: string[] = [];
    const routeIds = new Set<string>();
    for (const [id, row] of next) {
      const before = this.#instances.get(id);
      if (before?.routeId) routeIds.add(before.routeId);
      if (row === null) {
        if (this.#instances.delete(id)) removed.push(id);
        continue;
      }
      this.#instances.set(id, row);
      upserts.push(row);
      if (row.routeId) routeIds.add(row.routeId);
    }
    if (upserts.length === 0 && removed.length === 0) return;
    this.#hub.applyChangeLog(
      { instances: [...this.#instances.values()] },
      { changed: new Set<AccessGroup>(['instances']), delta: { upserts, removed } },
      { all: false, routeIds: [...routeIds], tripIds: [...next.keys()] },
    );
  }

  async #fetchInstances(ids: string[]): Promise<void> {
    const epoch = this.#epoch;
    this.metrics.instanceFetches++;
    for (const id of ids) this.#fetching.set(id, []);
    try {
      const rows = await loadLiveInstances(this.#sql, ids);
      if (epoch !== this.#epoch) return;
      const next = new Map<string, LiveInstanceRow | null>();
      for (const i of rows) next.set(i.id, i);
      // Changes that arrived during the read, replayed on top of it: the last
      // image per key is the newest, so older ones the read holds converge.
      const fetch = new Set<string>();
      for (const id of ids) {
        const waiting = this.#fetching.get(id) ?? [];
        this.#fetching.delete(id);
        for (const c of waiting) this.#applyTrip(c, next, fetch);
      }
      this.#commitInstances(next);
    } catch (err) {
      for (const id of ids) this.#fetching.delete(id);
      this.metrics.readFailures++;
      this.#log.warn('reading trip instances that entered the trips part failed; reading the snapshot again', { error: errorMessage(err), count: ids.length });
      this.#resync();
    }
  }

  /** Drops instances that left the trips part by time alone; re-reads the part when the date changed. */
  #prune(): void {
    if (this.#windowDate !== '' && this.#windowDate !== this.#today()) {
      // Instances of the new edge date that existed before were never in the part.
      this.#resync();
      return;
    }
    const next = new Map<string, LiveInstanceRow | null>();
    for (const [id, i] of this.#instances) {
      if (!this.#inPart(i)) next.set(id, null);
      // The operator's day ended: a finished trip's stop events leave the part.
      else if (i.stopEvents.length > 0 && !this.#shown(i)) next.set(id, { ...i, stopEvents: [] });
    }
    this.metrics.pruned += next.size;
    if (next.size > 0) this.#commitInstances(next);
  }

  /** One device-scoped follows read at a time, so an older read never overwrites a newer one. */
  async #reloadDevices(): Promise<void> {
    if (this.#deviceLoading || (this.#pendingDevices.size === 0 && this.#pendingSubs.size === 0)) return;
    this.#deviceLoading = true;
    const epoch = this.#epoch;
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
        if (this.#followsReadDevices) for (const d of devices) this.#followsReadDevices.add(d);
        if (cur && epoch === this.#epoch) {
          this.#hub.applyChangeLog({
            subscriptions: [...cur.subscriptions.filter((x) => !devices.has(x.deviceId)), ...(loaded.subscriptions ?? [])],
            followedStops: [...cur.followedStops.filter((x) => !devices.has(x.deviceId)), ...(loaded.followedStops ?? [])],
            pausedFollows: [...(cur.pausedFollows ?? []).filter((x) => !devices.has(x.deviceId)), ...(loaded.pausedFollows ?? [])],
          }, { changed: new Set<AccessGroup>(['follows']) }, { all: true });
        }
      }
    } catch (err) {
      this.metrics.readFailures++;
      this.#log.warn('reading changed follows failed; reading all follows', { error: errorMessage(err), devices: devices.size });
      this.#reloadFollowsSoon();
    } finally {
      this.#deviceLoading = false;
    }
    void this.#reloadDevices();
  }

  #reloadFollowsSoon(): void {
    if (this.#followsTimer) return;
    this.#followsTimer = setTimeout(() => {
      this.#followsTimer = null;
      const epoch = this.#epoch;
      this.metrics.followsReloads++;
      const readMeanwhile = new Set<string>();
      this.#followsReadDevices = readMeanwhile;
      this.#gate.run(() => loadLiveSnapshot(this.#sql, ['follows']))
        .then((loaded) => {
          this.#followsRetryMs = FOLLOWS_DEBOUNCE_MS;
          if (epoch !== this.#epoch) return;
          this.#hub.applyChangeLog(
            { subscriptions: loaded.subscriptions ?? [], followedStops: loaded.followedStops ?? [], pausedFollows: loaded.pausedFollows ?? [] },
            { loadedParts: ['follows'], changed: new Set<AccessGroup>(['follows']) },
            { all: true },
          );
          // Devices read on their own meanwhile may be newer than this read.
          for (const d of readMeanwhile) this.#pendingDevices.add(d);
          void this.#reloadDevices();
        })
        .catch((err: unknown) => {
          this.metrics.readFailures++;
          this.#followsRetryMs = Math.min(this.#followsRetryMs * 2, 60_000);
          this.#log.warn('reading the follows part failed; retrying', { error: errorMessage(err), retryInMs: this.#followsRetryMs });
          this.#reloadFollowsSoon();
        })
        .finally(() => { if (this.#followsReadDevices === readMeanwhile) this.#followsReadDevices = null; });
    }, this.#followsRetryMs);
    this.#followsTimer.unref();
  }

  close(): void {
    if (this.#followsTimer) clearTimeout(this.#followsTimer);
    for (const t of this.#timers) clearInterval(t);
  }
}

/** Rows per replicated part, and how many differ from a fresh read (the SIGUSR1 consistency check). Counts only, no contents. */
export function compareParts(mine: LiveSnapshot, fresh: Partial<LiveSnapshot>): { name: string; mine: number; fresh: number; onlyMine: number; onlyFresh: number }[] {
  const norm = (xs: readonly unknown[]): string[] => xs.map((x) => JSON.stringify(x, (_k, v: unknown) => (
    Array.isArray(v) && v.length > 0 && typeof v[0] === 'object' ? v.map((e) => JSON.stringify(e)).sort() : v
  ))).sort();
  const names = ['staffRoles', 'driverVehicles', 'memberships', 'audienceRoutes', 'tripAudiences', 'instances', 'subscriptions', 'followedStops', 'pausedFollows'] as const;
  return names.map((name) => {
    const a = norm(mine[name] ?? []);
    const b = norm((fresh[name] ?? []));
    const sa = new Set(a);
    const sb = new Set(b);
    return { name, mine: a.length, fresh: b.length, onlyMine: a.filter((x) => !sb.has(x)).length, onlyFresh: b.filter((x) => !sa.has(x)).length };
  });
}
