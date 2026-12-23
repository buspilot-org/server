/**
 * Keeps the engine's cache of trip instances current from the change log
 * (store/replication.ts, server#283), instead of reading every trip
 * instance with its stop events every CACHE_RELOAD_SECONDS and on every
 * trip end.
 *
 * Per batch, the trip_instance and stop_event rows are applied to copies of
 * the cached rows, and each changed instance is merged once (the last
 * state per instance: a replayed older image never acts on its own, so a
 * cancellation undone within the batch sends nothing). An instance the
 * cache does not have yet (a new trip, one that entered the window), whose
 * trip changed, or whose planned stops changed (their positions come from
 * the stop table) is read by id; changes that arrive during that read are
 * replayed on top of it.
 *
 * A full reload stays for the start and every reconnect (the change log's
 * sync), timetable changes, the date change, and as a slow fallback.
 */
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { RowChange } from '../store/replication.ts';
import type { InstanceRow, StopEventRow } from '../store/store.ts';
import type { TripStatus } from './types.ts';

type Change = Exclude<RowChange, { op: 'truncate' }>;

/** What the replica needs of the engine (core/engine.ts). */
export interface CacheTarget {
  reloadHooks: { started(): void; finished(ok: boolean): void } | null;
  instanceRow(id: string): InstanceRow | undefined;
  applyInstanceRows(rows: readonly InstanceRow[], removed: readonly string[]): boolean;
  reload(): Promise<void>;
}

export interface EngineReplicaOptions {
  engine: CacheTarget;
  /** Trip instances in the cache's window by id, with stop events and planned stops (PgStore.loadInstanceRows). */
  loadInstanceRows: (now: Date, ids: readonly string[]) => Promise<InstanceRow[]>;
  log: Logger;
  now?: () => Date;
}

const DAY_MS = 86_400_000;
const s = (v: unknown): string => String(v);
const d = (v: unknown): Date | null => (v === null || v === undefined ? null : v instanceof Date ? v : new Date(s(v)));
const n = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const dateText = (v: unknown): string => (v instanceof Date ? v.toISOString().slice(0, 10) : s(v));

export class EngineReplica {
  readonly #engine: CacheTarget;
  readonly #load: EngineReplicaOptions['loadInstanceRows'];
  readonly #log: Logger;
  readonly #now: () => Date;
  #epoch = 0;
  /** Instances being read by id, with the changes that arrived meanwhile. */
  readonly #fetching = new Map<string, Change[]>();
  /** Instances changed while a full reload runs: read again after it (its snapshot may be older). */
  #touched: Set<string> | null = null;
  readonly metrics = { applied: 0, instanceFetches: 0, fullReloads: 0, readFailures: 0, rereadAfterReload: 0 };

  constructor(o: EngineReplicaOptions) {
    this.#engine = o.engine;
    this.#load = o.loadInstanceRows;
    this.#log = o.log;
    this.#now = o.now ?? (() => new Date());
    o.engine.reloadHooks = {
      started: () => { this.#touched ??= new Set(); },
      finished: (ok) => {
        const ids = this.#touched;
        this.#touched = null;
        if (!ok || !ids) return;
        const again = [...ids].filter((id) => !this.#fetching.has(id));
        this.metrics.rereadAfterReload += again.length;
        if (again.length > 0) void this.#fetchRows(again);
      },
    };
  }

  /** After each (re)connect: a full reload (the slot already exists, so nothing after it is missed). */
  async sync(current: () => boolean = () => true): Promise<void> {
    ++this.#epoch;
    this.#fetching.clear();
    if (!current()) return;
    await this.#engine.reload();
  }

  /** Applies a batch of changes. Throws on what it cannot apply (the follower reads the snapshot again). */
  apply(changes: readonly RowChange[]): void {
    const next = new Map<string, InstanceRow | null>();
    const fetch = new Set<string>();
    for (const c of changes) {
      if (c.op === 'truncate') {
        if (c.table === 'trip_instance' || c.table === 'stop_event' || c.table === 'trip_instance_stop') throw new Error(`table ${c.table} was truncated`);
        continue;
      }
      if (c.table !== 'trip_instance' && c.table !== 'stop_event' && c.table !== 'trip_instance_stop') continue;
      this.metrics.applied++;
      const id = s(c.table === 'trip_instance' ? c.row.id : c.row.trip_instance_id);
      const waiting = this.#fetching.get(id);
      if (waiting) waiting.push(c);
      // To be read after this batch: the read holds this change too (it committed before it arrived).
      else if (!fetch.has(id)) this.#applyOne(c, id, next, fetch);
    }
    this.#commit(next);
    const toFetch = [...fetch].filter((id) => !this.#fetching.has(id));
    if (this.#touched) for (const id of fetch) this.#touched.add(id);
    if (toFetch.length > 0) void this.#fetchRows(toFetch);
  }

  /** The cache's window (store/pg.ts #loadInstanceRows): service dates within two days of now, UTC. */
  #inWindow(serviceDate: string): boolean {
    const now = this.#now().getTime();
    const day = (offset: number): string => new Date(now + offset * DAY_MS).toISOString().slice(0, 10);
    return serviceDate >= day(-2) && serviceDate <= day(2);
  }

  #applyOne(c: Change, id: string, next: Map<string, InstanceRow | null>, fetch: Set<string>): void {
    const r = c.row;
    const cached = next.has(id) ? next.get(id) ?? undefined : this.#engine.instanceRow(id);
    if (c.table === 'trip_instance') {
      if (c.op === 'delete') {
        if (cached) next.set(id, null);
        return;
      }
      const kind = r.kind as InstanceRow['kind'];
      const tripId = (r.trip_id ?? null) as string | null;
      // Not cached, or what the row joins changed (the trip's pattern and start, a route): read it.
      if (!cached || cached.kind !== kind || cached.tripId !== tripId || cached.routeId !== (r.route_id ?? null)
        || (kind === 'live' && cached.patternId !== (r.pattern_id ?? null))) {
        if (cached) next.delete(id);
        fetch.add(id);
        return;
      }
      const serviceDate = dateText(r.service_date);
      if (!this.#inWindow(serviceDate)) {
        next.set(id, null);
        return;
      }
      next.set(id, {
        ...cached,
        operatorId: s(r.operator_id),
        serviceDate,
        vehicleId: (r.vehicle_id ?? null) as string | null,
        status: r.status as TripStatus,
        startedBy: r.started_by as InstanceRow['startedBy'],
        progressM: Number(r.progress_m),
        progressAt: d(r.progress_at),
        lastConfirmedStopSequence: n(r.last_confirmed_stop_sequence),
        offRouteSince: d(r.off_route_since),
        startedAt: d(r.started_at),
        endedAt: d(r.ended_at),
        run: Number(r.run),
        createdAt: d(r.created_at) ?? cached.createdAt,
        ...(kind === 'live' ? {
          // Unchanged TOASTed columns (a long title) arrive as undefined: keep the old value.
          title: r.title === undefined ? cached.title : (r.title ?? null) as InstanceRow['title'],
          visibleUntil: d(r.visible_until),
          notBefore: d(r.not_before),
          plannedStart: d(r.planned_start),
        } : {}),
      });
      return;
    }
    if (!cached) return;
    if (c.table === 'trip_instance_stop') {
      // Planned stops (live trips) carry positions from the stop table: read the instance.
      if (cached.kind === 'live') {
        next.delete(id);
        fetch.add(id);
      }
      return;
    }
    const seq = Number(r.stop_sequence);
    const stopEvents = cached.stopEvents.filter((e) => e.sequence !== seq);
    // Blank rows read like missing ones (the snapshot skips them too, server#239).
    const blank = r.state === 'upcoming' && r.eta == null && r.arrived_at == null && r.departed_at == null && r.passed_at == null;
    if (c.op !== 'delete' && !blank) {
      stopEvents.push({
        sequence: seq, state: r.state as StopEventRow['state'], eta: d(r.eta), arrivedAt: d(r.arrived_at), departedAt: d(r.departed_at), passedAt: d(r.passed_at),
      });
    }
    next.set(id, { ...cached, stopEvents });
  }

  #commit(next: ReadonlyMap<string, InstanceRow | null>): void {
    if (next.size === 0) return;
    if (this.#touched) for (const id of next.keys()) this.#touched.add(id);
    const rows: InstanceRow[] = [];
    const removed: string[] = [];
    for (const [id, row] of next) {
      if (row === null) removed.push(id);
      else rows.push(row);
    }
    if (!this.#engine.applyInstanceRows(rows, removed)) this.#reload();
  }

  async #fetchRows(ids: string[]): Promise<void> {
    const epoch = this.#epoch;
    this.metrics.instanceFetches++;
    for (const id of ids) this.#fetching.set(id, []);
    try {
      const rows = await this.#load(this.#now(), ids);
      if (epoch !== this.#epoch) return;
      const next = new Map<string, InstanceRow | null>();
      for (const id of ids) if (this.#engine.instanceRow(id)) next.set(id, null); // left the window, or deleted
      for (const row of rows) next.set(row.id, row);
      // Changes that arrived during the read, replayed on top of it: the
      // last image per key is the newest, so older ones the read holds converge.
      const fetch = new Set<string>();
      for (const id of ids) {
        const waiting = this.#fetching.get(id) ?? [];
        this.#fetching.delete(id);
        for (const c of waiting) if (!fetch.has(id)) this.#applyOne(c, id, next, fetch);
      }
      this.#commit(next);
      if (fetch.size > 0) void this.#fetchRows([...fetch].filter((id) => !this.#fetching.has(id)));
    } catch (err) {
      if (epoch !== this.#epoch) return;
      for (const id of ids) this.#fetching.delete(id);
      this.metrics.readFailures++;
      this.#log.warn('reading trip instances for the cache failed; reloading the cache', { error: errorMessage(err), count: ids.length });
      this.#reload();
    }
  }

  #reload(): void {
    this.metrics.fullReloads++;
    this.#engine.reload().catch((err: unknown) => { this.#log.warn('cache reload after a change failed', { error: errorMessage(err) }); });
  }
}
