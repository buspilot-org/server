/**
 * The live API's in-memory state (engine.md, "Live API"): the directory
 * (names, schedule, trips, access) loaded from the database, plus the
 * engine's trip state and the latest fix of each vehicle, which arrive as the
 * engine processes positions. Requests are answered from here, without
 * database reads.
 *
 * Reloads: a change notification (LISTEN buspilot_live, payload = table)
 * reloads only the part of the snapshot that table belongs to, debounced and
 * at most every `minReloadIntervalMs`. As a safety net (`periodicReload`),
 * access and follows are reloaded every `LIVE_RELOAD_SECONDS`, schedule and
 * trips only every `slowReloadS` (`LIVE_SLOW_RELOAD_SECONDS`): they are the
 * bulk of the rows, their rows and trip status changes are notified, and the
 * progress of tracked trips comes from the engine (server#239). Everything
 * is reloaded each time while LISTEN is not set up.
 *
 * Fails closed: if access or follows could not be loaded for `maxAgeS`, or
 * schedule or trips for `maxAgeS + slowReloadS` (Supabase outage, broken
 * query), `fresh` turns false and member endpoints answer 503 rather than
 * serve memberships that may have been revoked meanwhile.
 *
 * Listeners (SSE streams) are told which routes and trips changed.
 */
import type { ImportedLookup } from '../timetables/directory.ts';
import type { TripObserver, TripUpdate } from '../alerts/types.ts';
import type { AtStartStop, Clock } from '../core/engine.ts';
import type { TripInstance, TripRuntime } from '../core/types.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { Directory } from './directory.ts';
import type { LivePart, LiveSnapshot, LiveStore, VehicleFix } from './types.ts';
import { FAST_PARTS, LIVE_PARTS, PART_OF_TABLE, SLOW_PARTS } from './types.ts';
import type { ViewContext } from './views.ts';

/** What changed: specific routes and trips, or everything (a reload). */
export type Change = { all: true } | { all: false; routeIds: readonly string[]; tripIds: readonly string[] };

export type ChangeListener = (c: Change) => void;

export interface HubOptions {
  store: LiveStore;
  clock: Clock;
  log: Logger;
  /** The engine's trips (Engine.trips). */
  trips: () => ReadonlyMap<string, TripRuntime>;
  /** The vehicle waiting at a planned trip's first stop (Engine.atStartStop). */
  atStartStop?: (tripInstanceId: string) => AtStartStop | undefined;
  staleAfterS: number;
  /** Wait this long after a change notification before reloading (coalesces bursts) (ms). */
  debounceMs?: number;
  /** At least this long between reloads caused by notifications (ms). */
  minReloadIntervalMs?: number;
  /** Access data older than this (s) is not used for members (503). */
  maxAgeS?: number;
  /** Schedule and trips are reloaded by `periodicReload` only this often (s); default 900. */
  slowReloadS?: number;
  /**
   * Called (debounced, with the reload it causes) after a change to a table
   * the engine's trips are built from (TIMETABLE_TABLES), or after LISTEN
   * (re)connects: the engine reloads its cache, so a trip that starts after
   * an edit of its pattern uses the new stops (server#76).
   */
  onTimetableChange?: () => void;
  /** Imported operators from the timetable file (server#173). */
  imported?: ImportedLookup;
}

/** Tables the engine's cache is built from (patterns, their stops, trips, active routes, stop locations). */
export const TIMETABLE_TABLES: ReadonlySet<string> = new Set(['route', 'stop', 'trip_pattern', 'pattern_stop', 'trip']);

export class LiveHub implements TripObserver {
  readonly #store: LiveStore;
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #trips: () => ReadonlyMap<string, TripRuntime>;
  readonly #imported: ImportedLookup | null;
  readonly #atStartStop: (tripInstanceId: string) => AtStartStop | undefined;
  readonly #staleAfterS: number;
  readonly #debounceMs: number;
  readonly #minReloadIntervalMs: number;
  readonly #maxAgeS: number;
  readonly #slowReloadS: number;
  readonly #onTimetableChange: () => void;
  /** A timetable table changed since the last debounced reload. */
  #timetableChanged = false;
  #lastReloadStart = 0;
  #snapshot: LiveSnapshot | null = null;
  #dir: Directory | null = null;
  /** When each part was last loaded (clock time at the start of the load: the data is as of then). */
  readonly #partLoadedAt = new Map<LivePart, Date>();
  readonly #fixes = new Map<string, VehicleFix>();
  readonly #listeners = new Set<ChangeListener>();
  #reloading: Promise<void> | null = null;
  /** Parts asked for and not loaded yet. */
  readonly #queued = new Set<LivePart>();
  #timer: NodeJS.Timeout | null = null;
  #unlisten: (() => Promise<void>) | null = null;
  readonly metrics = { reloads: 0, reloadFailures: 0, notifications: 0, lastReloadAt: null as string | null };

  constructor(o: HubOptions) {
    this.#store = o.store;
    this.#clock = o.clock;
    this.#log = o.log;
    this.#trips = o.trips;
    this.#imported = o.imported ?? null;
    this.#atStartStop = o.atStartStop ?? (() => undefined);
    this.#staleAfterS = o.staleAfterS;
    this.#debounceMs = o.debounceMs ?? 500;
    this.#minReloadIntervalMs = o.minReloadIntervalMs ?? 2000;
    this.#maxAgeS = o.maxAgeS ?? 300;
    this.#slowReloadS = o.slowReloadS ?? 900;
    this.#onTimetableChange = o.onTimetableChange ?? (() => undefined);
  }

  get loaded(): boolean {
    return this.#dir !== null;
  }

  /**
   * Age (s) of the older of access and follows, which the safety net reloads
   * every `LIVE_RELOAD_SECONDS`; null before the first load. Schedule and
   * trips are reloaded less often (`fresh` allows for that), so they are not
   * counted here (server#239).
   */
  get ageS(): number | null {
    if (this.#partLoadedAt.size < LIVE_PARTS.length) return null;
    const oldest = Math.min(...FAST_PARTS.map((p) => this.#partLoadedAt.get(p)?.getTime() ?? 0));
    return Math.max(0, (this.#clock.now().getTime() - oldest) / 1000);
  }

  /**
   * Loaded, and every part is recent enough to answer members: access and
   * follows within `maxAgeS`, schedule and trips (reloaded less often by
   * `periodicReload`) within `maxAgeS + slowReloadS`.
   */
  get fresh(): boolean {
    if (this.#partLoadedAt.size < LIVE_PARTS.length) return false;
    const now = this.#clock.now().getTime();
    for (const [part, at] of this.#partLoadedAt) {
      const limitS = this.#maxAgeS + (SLOW_PARTS.includes(part) ? this.#slowReloadS : 0);
      if ((now - at.getTime()) / 1000 > limitS) return false;
    }
    return true;
  }

  /**
   * The safety-net reload, run every `LIVE_RELOAD_SECONDS`: access and
   * follows each time, schedule and trips when they were last loaded
   * `slowReloadS` ago or more (a notification reloads them sooner).
   * Everything while LISTEN is not set up: no notification would come.
   */
  async periodicReload(): Promise<void> {
    if (!this.listening) { await this.reload(); return; }
    const now = this.#clock.now().getTime();
    const due = SLOW_PARTS.filter((p) => {
      const at = this.#partLoadedAt.get(p);
      return at === undefined || (now - at.getTime()) / 1000 >= this.#slowReloadS;
    });
    await this.reload([...FAST_PARTS, ...due]);
  }

  /** A consistent view of the current state for one request. Null until the first load. */
  context(): ViewContext | null {
    const dir = this.#dir;
    if (!dir) return null;
    const trips = this.#trips();
    return {
      dir,
      runtime: (id) => trips.get(id),
      fix: (vehicleId) => this.#fixes.get(vehicleId),
      atStartStop: (id) => this.#atStartStop(id),
      now: this.#clock.now(),
      staleAfterS: this.#staleAfterS,
    };
  }

  /**
   * Another timetable file was opened (server#173): the directory is built
   * again with its operators and routes, listeners are told everything may
   * have changed.
   */
  importedChanged(): void {
    if (!this.#snapshot) return;
    // Imported operators and routes come from the file: build the directory again.
    this.#dir = new Directory(this.#snapshot, this.#imported);
    this.#emit({ all: true });
  }

  onChange(l: ChangeListener): () => void {
    this.#listeners.add(l);
    return () => { this.#listeners.delete(l); };
  }

  #emit(c: Change): void {
    for (const l of this.#listeners) {
      try {
        l(c);
      } catch (err) {
        this.#log.error('live listener failed', { error: errorMessage(err) });
      }
    }
  }

  /**
   * Loads the given parts (default: all) now. Concurrent calls share the
   * running load; parts asked for meanwhile are loaded right after it. Rejects
   * if the last load attempt failed; the last good directory stays in use.
   */
  async reload(parts: readonly LivePart[] = LIVE_PARTS): Promise<void> {
    for (const p of parts) this.#queued.add(p);
    if (this.#reloading) return this.#reloading;
    this.#reloading = (async () => {
      while (this.#queued.size > 0) {
        // Without a full snapshot yet, everything is loaded.
        const take = this.#snapshot === null ? [...LIVE_PARTS] : [...this.#queued];
        this.#queued.clear();
        this.#lastReloadStart = Date.now();
        const startedAt = this.#clock.now();
        try {
          const loaded = await this.#store.loadLiveSnapshot(take);
          const merged = { ...(this.#snapshot ?? {}), ...loaded } as LiveSnapshot;
          this.#dir = new Directory(merged, this.#imported);
          this.#snapshot = merged;
          for (const p of take) this.#partLoadedAt.set(p, startedAt);
          this.metrics.reloads++;
          this.metrics.lastReloadAt = this.#clock.now().toISOString();
          this.#emit({ all: true });
        } catch (err) {
          this.metrics.reloadFailures++;
          // Keep serving the last directory (until it is too old for members).
          this.#log.error('live directory reload failed', { error: errorMessage(err), parts: take.join(',') });
          if (this.#queued.size === 0) {
            // Retried with the next reload.
            for (const p of take) this.#queued.add(p);
            throw err;
          }
          for (const p of take) this.#queued.add(p);
        }
      }
    })().finally(() => { this.#reloading = null; });
    return this.#reloading;
  }

  /**
   * First load in the background: retried every `retryMs` until it works,
   * so a broken live snapshot (e.g. the engine deployed before its migration)
   * never blocks the engine's start. The live API answers 503 until then.
   */
  async loadInBackground(retryMs: number, isStopped: () => boolean = () => false): Promise<void> {
    while (!this.loaded && !isStopped()) {
      try {
        await this.reload();
      } catch {
        await new Promise((r) => setTimeout(r, retryMs).unref());
      }
    }
  }

  /** Debounced reload of a table's part after a database change notification. */
  #scheduleReload(table: string | null): void {
    this.metrics.notifications++;
    const part = table === null ? undefined : PART_OF_TABLE[table];
    if (part) this.#queued.add(part);
    else for (const p of LIVE_PARTS) this.#queued.add(p);
    if (table === null || TIMETABLE_TABLES.has(table)) this.#timetableChanged = true;
    if (this.#timer) return;
    const wait = Math.max(this.#debounceMs, this.#lastReloadStart + this.#minReloadIntervalMs - Date.now());
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#timetableChanged) {
        this.#timetableChanged = false;
        try {
          this.#onTimetableChange();
        } catch (err) {
          this.#log.error('timetable change listener failed', { error: errorMessage(err) });
        }
      }
      this.reload([]).catch(() => undefined);
    }, wait);
  }

  /** Whether LISTEN is set up (it is retried by the periodic reload otherwise). */
  get listening(): boolean {
    return this.#unlisten !== null;
  }

  /** Listens for change notifications (LISTEN buspilot_live); reloads everything on every (re)connect too. */
  async listen(): Promise<void> {
    this.#unlisten = await this.#store.listenLiveChanges(
      (table) => { this.#scheduleReload(table); },
      () => { this.#scheduleReload(null); },
    );
  }

  async close(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#unlisten?.().catch(() => undefined);
    this.#unlisten = null;
  }

  // --- TripObserver (from the engine) -----------------------------------

  tripUpdated(u: TripUpdate): void {
    this.#emit({ all: false, routeIds: u.instance.routeId === null ? [] : [u.instance.routeId], tripIds: [u.instance.id] });
  }

  tripsReloaded(): void {
    this.#emit({ all: true });
  }

  vehicleUpdated(fix: VehicleFix): void {
    const prev = this.#fixes.get(fix.vehicleId);
    if (prev && prev.at >= fix.at) return;
    this.#fixes.set(fix.vehicleId, fix);
    // Only a position linked to a trip is shown to anyone.
    this.#emitTrips([fix.tripInstanceId, prev?.tripInstanceId]);
  }

  /** The vehicle is off its trip (privacy windows): its last fix is not kept. */
  vehicleCleared(vehicleId: string): void {
    const prev = this.#fixes.get(vehicleId);
    if (!prev) return;
    this.#fixes.delete(vehicleId);
    this.#emitTrips([prev.tripInstanceId]);
  }

  atStartStopChanged(instance: TripInstance): void {
    this.#emitTrips([instance.id]);
  }

  #emitTrips(ids: (string | null | undefined)[]): void {
    const tripIds = ids.filter((x): x is string => x !== null && x !== undefined);
    if (tripIds.length === 0) return;
    const routeIds = new Set<string>();
    for (const id of tripIds) {
      const routeId = this.#trips().get(id)?.instance.routeId ?? this.#dir?.instances.get(id)?.routeId;
      if (routeId) routeIds.add(routeId);
    }
    this.#emit({ all: false, routeIds: [...routeIds], tripIds: [...new Set(tripIds)] });
  }
}
