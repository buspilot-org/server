/**
 * The live API's in-memory state (engine.md, "Live API"): the directory
 * (names, schedule, trips, access) loaded from the database, plus the
 * engine's trip state and the latest fix of each vehicle, which arrive as the
 * engine processes positions. Requests are answered from here, without
 * database reads.
 *
 * Reloads: a change notification (LISTEN buspilot_live, payload = table)
 * reloads only the part of the snapshot that table belongs to, debounced and
 * at most every `minReloadIntervalMs` (`shape` belongs to no part: only the
 * engine's cache reloads, server#264). A payload `trip_instance:<id>`
 * (server#241) reloads only that trip instance, with its stop events and
 * planned stops, and merges it into the snapshot; more than
 * `MAX_INSTANCE_IDS` of them in one reload, or a table payload of the trips
 * part, reload the whole trips part instead. As a safety net (`periodicReload`),
 * access and follows are reloaded every `LIVE_RELOAD_SECONDS`, schedule and
 * trips only every `slowReloadS` (`LIVE_SLOW_RELOAD_SECONDS`): they are the
 * bulk of the rows, their rows and trip status changes are notified, and the
 * progress of tracked trips comes from the engine (server#239). Everything
 * is reloaded each time while LISTEN is not set up. The catalog versions
 * (payload `catalog_version`, server#253) are a part of their own: one
 * small row per Office operator, reloaded whole, in a query of their own
 * and kept apart from the directory. They never decide access, so they
 * count neither for `loaded` nor for `fresh`: a failing versions load only
 * makes GET /v1/live/catalog-versions answer 503 (`catalogVersions()`)
 * and operator topics of the topic stream wait (`onVersionsChange`).
 *
 * Fails closed: if access or follows could not be loaded for `maxAgeS`, or
 * schedule or trips for `maxAgeS + slowReloadS` (Supabase outage, broken
 * query), `fresh` turns false and member endpoints answer 503 rather than
 * serve memberships that may have been revoked meanwhile.
 *
 * Listeners (SSE streams) are told which routes and trips changed, or
 * everything after a part load (`onChange`), and when versions were loaded
 * (`onVersionsChange`).
 */
import { randomBytes } from 'node:crypto';
import { NO_GATE, type LoadGate } from '../core/load-gate.ts';
import type { OpenShift } from '../core/shifts.ts';
import type { ImportedLookup } from '../timetables/directory.ts';
import type { TripObserver, TripUpdate } from '../alerts/types.ts';
import type { AtStartStop, Clock } from '../core/engine.ts';
import type { TripInstance, TripRuntime } from '../core/types.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { AccessGroup } from './access.ts';
import type { InstanceDelta } from './directory.ts';
import { Directory } from './directory.ts';
import type { CatalogVersions, LiveInstanceRow, LivePart, LiveSnapshot, LiveStore, VehicleFix } from './types.ts';
import { CORE_PARTS, FAST_PARTS, LIVE_PARTS, PART_OF_TABLE, SLOW_PARTS } from './types.ts';
import type { PublisherSource } from './publisher-views.ts';
import type { ViewContext } from './views.ts';

/** What changed: specific routes and trips, or everything (a reload). */
export type Change = { all: true } | { all: false; routeIds: readonly string[]; tripIds: readonly string[] };

export type ChangeListener = (c: Change) => void;

/** What a staff topic counts (server#286): changes of an operator's trips, its vehicles' positions, its open shifts and the last build of its published timetable (gtfs_feed, server#44). */
export interface StaffCounters { trips: number; positions: number; shifts: number; feed: number; messages: number }
export type StaffPart = keyof StaffCounters;
/** Operators whose staff counter `part` moved; null: all of them (a part reload). */
export type StaffListener = (operatorIds: ReadonlySet<string> | null, part: StaffPart) => void;

export interface HubOptions {
  store: LiveStore;
  /** One large load at a time with the engine's cache and the alert follows (server#324). */
  loadGate?: Pick<LoadGate, 'run'>;
  clock: Clock;
  log: Logger;
  /** The engine's trips (Engine.trips). */
  trips: () => ReadonlyMap<string, TripRuntime>;
  /** The vehicle waiting at a planned trip's first stop (Engine.atStartStop). */
  atStartStop?: (tripInstanceId: string) => AtStartStop | undefined;
  /** Two shifts share the vehicle (Engine.withheld). */
  withheld?: (vehicleId: string) => boolean;
  /** An Office pattern's shape as [lon, lat] pairs (Engine.patternLine, server#263). */
  patternLine?: (patternId: string) => readonly (readonly [number, number])[] | undefined;
  /** False until the engine has loaded its timetables (Engine.loaded). */
  linesLoaded?: () => boolean;
  /** The open shifts (Engine.openShifts), for `shift:` topics (server#286). */
  shifts?: () => readonly OpenShift[];
  staleAfterS: number;
  /** Route views list only trips around now (server#298); undefined: the whole day. */
  routeWindowS?: number;
  /** Wait this long after a change notification before reloading (coalesces bursts) (ms). */
  debounceMs?: number;
  /** At least this long between reloads caused by notifications (ms). */
  minReloadIntervalMs?: number;
  /** Access data older than this (s) is not used for members (503). */
  maxAgeS?: number;
  /** Schedule and trips are reloaded by `periodicReload` only this often (s); default 900. */
  slowReloadS?: number;
  /** After a failed load of the catalog versions (tests). */
  versionsRetryMs?: number;
  /**
   * Called (debounced, with the reload it causes) after a change to a table
   * the engine's trips are built from (TIMETABLE_TABLES), or after LISTEN
   * (re)connects: the engine reloads its cache, so a trip that starts after
   * an edit of its pattern uses the new stops (server#76).
   */
  onTimetableChange?: () => void;
  /** Imported operators from the timetable file (server#173). */
  imported?: ImportedLookup;
  /** Publishers' live data for imported routes (server#47). */
  publisher?: PublisherSource;
  /**
   * Parts the change log keeps current (live/replica.ts, server#283): while
   * it is live (setReplicationLive), notifications and the periodic reload
   * leave them alone.
   */
  replicated?: readonly LivePart[];
}

/** More trip instance ids than this waiting for one reload: the whole trips part is reloaded instead (server#241). */
export const MAX_INSTANCE_IDS = 200;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A buspilot_live payload: `<table>` or `<table>:<id>`. Null (a LISTEN
 * reconnect) and anything else unknown reload everything.
 */
export function parseLivePayload(payload: string | null): { table: string | null; id: string | null } {
  if (payload === null) return { table: null, id: null };
  const sep = payload.indexOf(':');
  if (sep < 0) return { table: payload, id: null };
  const id = payload.slice(sep + 1);
  return { table: payload.slice(0, sep), id: UUID.test(id) ? id.toLowerCase() : null };
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(errorMessage(err));
}

/** Tables the engine's cache is built from (patterns, their stops and shapes, trips, active routes, stop locations). */
export const TIMETABLE_TABLES: ReadonlySet<string> = new Set(['route', 'stop', 'trip_pattern', 'pattern_stop', 'trip', 'shape']);

/** Which part a snapshot key the change log sets belongs to (live/replica.ts). */
const CHANGE_LOG_KEY_PART: Partial<Record<string, LivePart>> = {
  staffRoles: 'access', driverVehicles: 'access', memberships: 'access', audienceRoutes: 'access', tripAudiences: 'access',
  instances: 'trips', subscriptions: 'follows', followedStops: 'follows', pausedFollows: 'follows',
};

/** A failed load of the catalog versions is tried again after this time (server#113). */
const VERSIONS_RETRY_MS = 5000;

export class LiveHub implements TripObserver {
  readonly #gate: Pick<LoadGate, 'run'>;
  readonly #store: LiveStore;
  readonly #clock: Clock;
  readonly #log: Logger;
  readonly #trips: () => ReadonlyMap<string, TripRuntime>;
  readonly #shifts: () => readonly OpenShift[];
  readonly #imported: ImportedLookup | null;
  readonly #publisher: PublisherSource | undefined;
  readonly #atStartStop: (tripInstanceId: string) => AtStartStop | undefined;
  readonly #withheld: (vehicleId: string) => boolean;
  readonly #patternLine: (patternId: string) => readonly (readonly [number, number])[] | undefined;
  readonly #linesLoaded: () => boolean;
  readonly #staleAfterS: number;
  readonly #routeWindowS: number | undefined;
  readonly #debounceMs: number;
  readonly #minReloadIntervalMs: number;
  readonly #maxAgeS: number;
  readonly #slowReloadS: number;
  readonly #versionsRetryMs: number;
  readonly #onTimetableChange: () => void;
  readonly #replicated: ReadonlySet<LivePart>;
  /** The change log is streaming and recent (store/replication.ts `live`). */
  #replicationLive = false;
  /**
   * Change-log applies per part: a reload of a part that overlapped one
   * keeps the change log's rows of it (the read may be older).
   */
  readonly #changeLogGen = new Map<LivePart, number>();
  /** A timetable table changed since the last debounced reload. */
  #timetableChanged = false;
  #lastReloadStart = 0;
  #snapshot: LiveSnapshot | null = null;
  #dir: Directory | null = null;
  /** Catalog versions by operator (server#253); null until first loaded. */
  #versions: ReadonlyMap<string, CatalogVersions> | null = null;
  /** Since when a change of them is known but not loaded; null: none (server#113). */
  #versionsBehindSince: Date | null = null;
  #versionsRetry: NodeJS.Timeout | undefined;
  /** When each part was last loaded (clock time at the start of the load: the data is as of then). */
  readonly #partLoadedAt = new Map<LivePart, Date>();
  readonly #partLoads = new Map<LivePart, number>();
  readonly #fixes = new Map<string, VehicleFix>();
  readonly #listeners = new Set<ChangeListener>();
  /** Told after each good versions load (operator topics of the topic stream, server#253). */
  readonly #versionListeners = new Set<() => void>();
  readonly #staff = new Map<string, StaffCounters>();
  /** Part reloads: added to every operator's trips counter (the reload may hold any trip change). */
  #staffReloads = 0;
  /** As `#staffReloads`, for `messages`. */
  #messageReloads = 0;
  readonly #staffListeners = new Set<StaffListener>();
  /** The running reload, or the last one. */
  #reloading: Promise<void> | null = null;
  /** Whether it runs. Not told by the promise: a reload with nothing to load is over before there is one. */
  #isReloading = false;
  /** Parts asked for and not loaded yet. */
  readonly #queued = new Set<LivePart>();
  /** Trip instances notified and not loaded yet (server#241); dropped when the whole trips part is loaded. */
  readonly #queuedInstances = new Set<string>();
  #timer: NodeJS.Timeout | null = null;
  #unlisten: (() => Promise<void>) | null = null;
  readonly metrics = {
    reloads: 0, changeLogApplies: 0, reloadsDropped: 0, instanceReloads: 0, versionReloads: 0, reloadFailures: 0, notifications: 0, lastReloadAt: null as string | null,
  };

  constructor(o: HubOptions) {
    this.#store = o.store;
    this.#gate = o.loadGate ?? NO_GATE;
    this.#clock = o.clock;
    this.#log = o.log;
    this.#trips = o.trips;
    this.#shifts = o.shifts ?? (() => []);
    this.#imported = o.imported ?? null;
    this.#publisher = o.publisher;
    this.#atStartStop = o.atStartStop ?? (() => undefined);
    this.#withheld = o.withheld ?? (() => false);
    this.#patternLine = o.patternLine ?? (() => undefined);
    this.#linesLoaded = o.linesLoaded ?? (() => true);
    this.#staleAfterS = o.staleAfterS;
    this.#routeWindowS = o.routeWindowS;
    this.#debounceMs = o.debounceMs ?? 500;
    this.#minReloadIntervalMs = o.minReloadIntervalMs ?? 2000;
    this.#maxAgeS = o.maxAgeS ?? 300;
    this.#slowReloadS = o.slowReloadS ?? 900;
    this.#versionsRetryMs = o.versionsRetryMs ?? VERSIONS_RETRY_MS;
    this.#onTimetableChange = o.onTimetableChange ?? (() => undefined);
    this.#replicated = new Set(o.replicated ?? []);
  }

  /**
   * Swaps in parts worked out from the change log (live/replica.ts,
   * server#283), without a database read. `loadedParts`: parts that count as
   * freshly loaded (a sync). `changed` (with `delta` for trip instances): the
   * directory reuses everything else of the one before; without it, the
   * directory is built again. Before the first load of the other parts (the
   * change log's first sync at startup, server#324), the parts are kept and
   * the directory is built when the hub loads the rest.
   */
  applyChangeLog(
    loaded: Partial<LiveSnapshot>, opts: { loadedParts?: readonly LivePart[]; changed?: ReadonlySet<AccessGroup>; delta?: InstanceDelta }, change: Change,
  ): void {
    const now = this.#clock.now();
    const merged = { ...(this.#snapshot ?? { loadedAt: now }), ...loaded } as LiveSnapshot;
    for (const p of opts.loadedParts ?? []) {
      this.#partLoadedAt.set(p, now);
      this.#partLoads.set(p, (this.#partLoads.get(p) ?? 0) + 1);
    }
    const base = this.#dir;
    if (base || this.#coreLoaded) {
      this.#dir = base && opts.changed ? new Directory(merged, this.#imported, base, opts.changed, opts.delta) : new Directory(merged, this.#imported);
    }
    this.#snapshot = merged;
    const parts = new Set<LivePart>(opts.loadedParts ?? []);
    for (const k of Object.keys(loaded)) {
      const part = CHANGE_LOG_KEY_PART[k];
      if (part) parts.add(part);
    }
    for (const p of parts) this.#changeLogGen.set(p, (this.#changeLogGen.get(p) ?? 0) + 1);
    this.metrics.changeLogApplies++;
    this.#emit(change);
  }

  /** The current snapshot (the change log's consistency check, follows per device). */
  get snapshot(): LiveSnapshot | null {
    return this.#snapshot;
  }

  /** Replicated parts are current as of now (the change log's heartbeat arrived). */
  markFresh(): void {
    if (this.#snapshot === null || !this.#replicationLive) return;
    const now = this.#clock.now();
    for (const p of this.#replicated) if (this.#partLoadedAt.has(p)) this.#partLoadedAt.set(p, now);
  }

  /**
   * The change log went live or down. Down: the replicated parts are
   * reloaded at once and follow notifications and the periodic reload
   * again, as without a change log.
   */
  setReplicationLive(live: boolean): void {
    if (live === this.#replicationLive) return;
    this.#replicationLive = live;
    if (!live && this.#snapshot !== null && this.#replicated.size > 0) {
      for (const p of this.#replicated) this.#queued.add(p);
      this.#arm();
    }
  }

  /** Left to the change log right now. */
  #skip(p: LivePart): boolean {
    return this.#replicationLive && this.#replicated.has(p);
  }

  get loaded(): boolean {
    return this.#dir !== null;
  }

  /** `loaded` as a call, read again after awaits. */
  #isLoaded(): boolean {
    return this.#dir !== null;
  }

  /**
   * Counts the good loads of a part (0: never), e.g. to drop answers worked
   * out from the access data after it was reloaded (server#249).
   */
  partLoads(part: LivePart): number {
    return this.#partLoads.get(part) ?? 0;
  }

  /**
   * Age (s) of the older of access and follows, which the safety net reloads
   * every `LIVE_RELOAD_SECONDS`; null before the first load. Schedule and
   * trips are reloaded less often (`fresh` allows for that), so they are not
   * counted here (server#239).
   */
  get ageS(): number | null {
    if (!this.#coreLoaded) return null;
    const oldest = Math.min(...FAST_PARTS.map((p) => this.#partLoadedAt.get(p)?.getTime() ?? 0));
    return Math.max(0, (this.#clock.now().getTime() - oldest) / 1000);
  }

  /**
   * Loaded, and every part is recent enough to answer members: access and
   * follows within `maxAgeS`, schedule and trips (reloaded less often by
   * `periodicReload`) within `maxAgeS + slowReloadS`.
   */
  get fresh(): boolean {
    if (!this.#coreLoaded) return false;
    const now = this.#clock.now().getTime();
    for (const [part, at] of this.#partLoadedAt) {
      if (part === 'versions') continue;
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
    if (!this.listening) { await this.reload(LIVE_PARTS.filter((p) => !this.#skip(p))); return; }
    const now = this.#clock.now().getTime();
    const due = SLOW_PARTS.filter((p) => {
      const at = this.#partLoadedAt.get(p);
      return at === undefined || (now - at.getTime()) / 1000 >= this.#slowReloadS;
    });
    await this.reload([...FAST_PARTS, ...due].filter((p) => !this.#skip(p)));
  }

  get #coreLoaded(): boolean {
    return CORE_PARTS.every((p) => this.#partLoadedAt.has(p));
  }

  /**
   * The catalog versions by operator (server#253), or null if they were never
   * loaded or not for `maxAgeS + slowReloadS` (then only the catalog-versions
   * endpoint answers 503).
   */
  catalogVersions(): ReadonlyMap<string, CatalogVersions> | null {
    const at = this.#partLoadedAt.get('versions');
    if (this.#versions === null || at === undefined) return null;
    const ageS = (this.#clock.now().getTime() - at.getTime()) / 1000;
    return ageS > this.#maxAgeS + this.#slowReloadS ? null : this.#versions;
  }

  /**
   * Since when the versions were asked for (a notification, a reload) and
   * not loaded, because the read fails or hangs; null: they are up to date
   * as far as the engine knows (server#113, timetables/listed.ts).
   */
  get versionsBehindSince(): Date | null {
    return this.#versionsBehindSince;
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
      withheld: (id) => this.#withheld(id),
      patternLine: (id) => this.#patternLine(id),
      linesLoaded: () => this.#linesLoaded(),
      ...(this.#publisher === undefined ? {} : { publisher: this.#publisher }),
      now: this.#clock.now(),
      staleAfterS: this.#staleAfterS,
      ...(this.#routeWindowS === undefined ? {} : { routeWindowS: this.#routeWindowS }),
    };
  }

  /**
   * Another timetable file was opened (server#173): the directory is built
   * again with its operators and routes, listeners are told everything may
   * have changed.
   */
  importedChanged(): void {
    if (!this.#snapshot || !this.#dir) return;
    // Imported operators and routes come from the file: build the directory again.
    this.#dir = new Directory(this.#snapshot, this.#imported);
    this.#emit({ all: true });
  }

  /** A publisher's live data of these imported routes changed, or grew too old (server#47). */
  publisherChanged(routeIds: readonly string[]): void {
    this.#emit({ all: false, routeIds, tripIds: [] }, null);
  }

  /** Registered listeners (health and tests: a closed stream leaves none behind). */
  get listenerCount(): { change: number; versions: number; staff: number } {
    return { change: this.#listeners.size, versions: this.#versionListeners.size, staff: this.#staffListeners.size };
  }

  onChange(l: ChangeListener): () => void {
    this.#listeners.add(l);
    return () => { this.#listeners.delete(l); };
  }

  /**
   * Called after every good load of the catalog versions (server#253): the
   * topic stream's operator topics compare the counters they last sent. Not
   * a Change: route and trip streams never show versions.
   */
  onVersionsChange(l: () => void): () => void {
    this.#versionListeners.add(l);
    return () => { this.#versionListeners.delete(l); };
  }

  /**
   * An operator's staff counters (server#286): they only go up while the
   * engine runs, and start at 0 again after a restart; a client re-reads
   * everything when its stream (re)connects.
   */
  staffCounters(operatorId: string): StaffCounters {
    const c = this.#staff.get(operatorId);
    return { trips: (c?.trips ?? 0) + this.#staffReloads, positions: c?.positions ?? 0, shifts: c?.shifts ?? 0, feed: c?.feed ?? 0, messages: (c?.messages ?? 0) + this.#messageReloads };
  }

  onStaffChange(l: StaffListener): () => void {
    this.#staffListeners.add(l);
    return () => { this.#staffListeners.delete(l); };
  }

  /** Salts the `shift:` topic's hashes (server#286): random per process, so a hash cannot be checked offline against a guessed phone id. */
  readonly shiftSalt = randomBytes(16).toString('base64url');
  #openShiftsOf: readonly OpenShift[] | null = null;
  #openShiftById = new Map<string, OpenShift>();

  /** An open shift by id (server#286); undefined when the engine does not hold it open (ended, unknown, or not loaded yet). */
  openShift(id: string): OpenShift | undefined {
    const list = this.#shifts();
    if (list !== this.#openShiftsOf) {
      this.#openShiftsOf = list;
      this.#openShiftById = new Map(list.map((s) => [s.id, s]));
    }
    return this.#openShiftById.get(id);
  }

  #bumpStaff(part: StaffPart, operatorIds: Iterable<string>): void {
    const ops = new Set<string>();
    for (const op of operatorIds) {
      const c = this.#staff.get(op) ?? { trips: 0, positions: 0, shifts: 0, feed: 0, messages: 0 };
      c[part]++;
      this.#staff.set(op, c);
      ops.add(op);
    }
    if (ops.size > 0) this.#tellStaff(ops, part);
  }

  #tellStaff(ops: ReadonlySet<string> | null, part: StaffPart): void {
    for (const l of this.#staffListeners) {
      try {
        l(ops, part);
      } catch (err) {
        this.#log.error('live staff listener failed', { error: errorMessage(err) });
      }
    }
  }

  /** The operators of changed routes and trips. */
  #operatorsOf(c: Extract<Change, { all: false }>): Set<string> {
    const ops = new Set<string>();
    const dir = this.#dir;
    for (const id of c.routeIds) {
      const op = dir?.routes.get(id)?.operatorId;
      if (op) ops.add(op);
    }
    for (const id of c.tripIds) {
      const op = this.#trips().get(id)?.instance.operatorId ?? dir?.instances.get(id)?.operatorId;
      if (op) ops.add(op);
    }
    return ops;
  }

  /**
   * Tells listeners. `staff`: the staff counter the change moves; changes
   * driven by a vehicle's position (progress, ETAs, at the first stop) count
   * as positions, so `trips` stays for the rest (starts, ends, cancellations,
   * edits). A reload of any part moves every operator's `trips`.
   */
  #emit(c: Change, staff: StaffPart | null = 'trips'): void {
    if (c.all) {
      this.#staffReloads++;
      this.#tellStaff(null, 'trips');
    } else if (staff !== null) {
      this.#bumpStaff(staff, this.#operatorsOf(c));
    }
    for (const l of this.#listeners) {
      try {
        l(c);
      } catch (err) {
        this.#log.error('live listener failed', { error: errorMessage(err) });
      }
    }
  }

  /**
   * Loads the given parts (default: all) now, and the trip instances
   * notified meanwhile (unless the whole trips part is loaded with them).
   * Concurrent calls share the running load; parts and instances asked for
   * meanwhile are loaded right after it. Rejects if the last load attempt
   * failed; the last good directory stays in use.
   */
  async reload(parts: readonly LivePart[] = LIVE_PARTS): Promise<void> {
    for (const p of parts) this.#queued.add(p);
    // Parts never loaded yet are loaded too: at startup everything, or what
    // the change log's first sync did not bring (server#324).
    for (const p of LIVE_PARTS) if (!this.#partLoadedAt.has(p)) this.#queued.add(p);
    if (this.#queued.has('versions')) this.#versionsBehindSince ??= this.#clock.now();
    if (this.#isReloading && this.#reloading) return this.#reloading;
    this.#reloading = this.#loadQueued();
    return this.#reloading;
  }

  async #loadQueued(): Promise<void> {
    this.#isReloading = true;
    try {
      while (this.#queued.size > 0 || this.#queuedInstances.size > 0) {
        const all = [...LIVE_PARTS.filter((p) => !this.#partLoadedAt.has(p)), ...this.#queued];
        // Versions are loaded on their own: their failure must not fail the other parts (server#253).
        const take = [...new Set(all.filter((p) => p !== 'versions'))];
        const versions = all.includes('versions');
        // The whole trips part has them too.
        const ids = take.includes('trips') ? [] : [...this.#queuedInstances];
        this.#queued.clear();
        this.#queuedInstances.clear();
        this.#lastReloadStart = Date.now();
        let failure: Error | null = null;
        let failedParts: readonly LivePart[] = [];
        let failedIds: readonly string[] = [];
        if (take.length > 0) {
          try {
            await this.#loadParts(take);
          } catch (err) {
            failure = asError(err);
            failedParts = take;
            this.#log.error('live directory reload failed', { error: errorMessage(err), parts: take.join(',') });
          }
        }
        if (versions) {
          try {
            await this.#loadVersions();
          } catch (err) {
            // On its own again soon: a withdrawn route is listed until they are read (server#113).
            clearTimeout(this.#versionsRetry);
            this.#versionsRetry = setTimeout(() => { this.reload(['versions']).catch(() => undefined); }, this.#versionsRetryMs);
            this.#versionsRetry.unref();
            this.metrics.reloadFailures++;
            this.#log.error('live catalog versions reload failed', { error: errorMessage(err) });
          }
        }
        // A failed first load leaves no snapshot to merge into (and then `take` had all parts).
        if (ids.length > 0 && this.#snapshot !== null) {
          try {
            await this.#loadInstances(ids);
          } catch (err) {
            failure = asError(err);
            failedIds = ids;
            this.#log.error('live trip instance reload failed', { error: errorMessage(err), instances: ids.length });
          }
        }
        if (failure === null) continue;
        this.metrics.reloadFailures++;
        // Keep serving the last directory (until it is too old for members).
        const more = this.#queued.size > 0 || this.#queuedInstances.size > 0;
        // Retried with the next reload (at once if more was asked for meanwhile).
        for (const p of failedParts) this.#queued.add(p);
        if (this.#queued.has('trips')) this.#queuedInstances.clear();
        else for (const id of failedIds) this.#queuedInstances.add(id);
        this.#capInstances();
        if (!more) throw failure;
      }
    } finally {
      // In the same step as the last look at the queue: a call right after it must start a new reload, not join this one.
      this.#isReloading = false;
    }
  }

  async #loadParts(parts: readonly LivePart[]): Promise<void> {
    const startedAt = this.#clock.now();
    const gens = new Map(parts.map((p) => [p, this.#changeLogGen.get(p) ?? 0]));
    let take = parts;
    let loaded = await this.#gate.run(() => this.#store.loadLiveSnapshot(take));
    const overlapped = take.filter((p) => (this.#changeLogGen.get(p) ?? 0) !== gens.get(p));
    if (overlapped.length > 0) {
      // The change log applied rows of these parts meanwhile: this read of
      // them may be older, so keep the change log's and read the rest again
      // (rare: a reload that overlapped a sync, the stream's return, or a
      // follows read of the change log while it is down).
      this.metrics.reloadsDropped++;
      take = take.filter((p) => !overlapped.includes(p));
      // While the change log is not live, these parts still follow reloads.
      if (!this.#replicationLive) {
        for (const p of overlapped) this.#queued.add(p);
        this.#arm();
      }
      if (take.length === 0) return;
      loaded = await this.#gate.run(() => this.#store.loadLiveSnapshot(take));
    }
    const merged = { ...(this.#snapshot ?? {}), ...loaded } as LiveSnapshot;
    for (const p of take) {
      this.#partLoadedAt.set(p, startedAt);
      this.#partLoads.set(p, (this.#partLoads.get(p) ?? 0) + 1);
    }
    this.#snapshot = merged;
    // A part that failed to load with the others leaves no directory yet.
    if (!this.#coreLoaded) return;
    this.#dir = new Directory(merged, this.#imported);
    this.metrics.reloads++;
    this.metrics.lastReloadAt = this.#clock.now().toISOString();
    this.#emit({ all: true });
  }

  /** Swaps in the catalog versions; the directory stays, route and trip streams are not woken, operator topics are. */
  async #loadVersions(): Promise<void> {
    const startedAt = this.#clock.now();
    const loaded = await this.#store.loadLiveSnapshot(['versions']);
    this.#versions = new Map((loaded.catalogVersions ?? []).map((v) => [v.operatorId, { timetable: v.timetable, places: v.places, posts: v.posts }]));
    this.#partLoadedAt.set('versions', startedAt);
    // What is queued by now came during this load at the earliest.
    this.#versionsBehindSince = this.#queued.has('versions') ? startedAt : null;
    this.metrics.versionReloads++;
    for (const l of this.#versionListeners) {
      try {
        l();
      } catch (err) {
        this.#log.error('live versions listener failed', { error: errorMessage(err) });
      }
    }
  }

  /**
   * Reloads these trip instances and replaces them in the snapshot; one not
   * returned is dropped (deleted, or out of the trips part's window). Tells
   * listeners about these trips and the routes they were and are on. Does
   * not count as a load of the trips part (`fresh`, `periodicReload`).
   */
  async #loadInstances(ids: readonly string[]): Promise<void> {
    const gen = this.#changeLogGen.get('trips') ?? 0;
    const loaded = await this.#store.loadLiveInstances(ids);
    const snapshot = this.#snapshot;
    // Not loaded yet: the first load reads them.
    if (snapshot === null || this.#dir === null) return;
    if (gen !== (this.#changeLogGen.get('trips') ?? 0)) {
      // The change log applied trips meanwhile: its rows may be newer than this read.
      if (!this.#replicationLive) {
        this.#queued.add('trips');
        this.#arm();
      }
      return;
    }
    const wanted = new Set(ids);
    const routeIds = new Set<string>();
    const keep: LiveInstanceRow[] = [];
    for (const i of snapshot.instances) {
      if (!wanted.has(i.id)) keep.push(i);
      else if (i.routeId !== null) routeIds.add(i.routeId);
    }
    const fresh = loaded.filter((i) => wanted.has(i.id));
    for (const i of fresh) if (i.routeId !== null) routeIds.add(i.routeId);
    const merged: LiveSnapshot = { ...snapshot, instances: [...keep, ...fresh] };
    this.#dir = new Directory(merged, this.#imported);
    this.#snapshot = merged;
    this.metrics.instanceReloads++;
    this.#emit({ all: false, routeIds: [...routeIds], tripIds: [...wanted] });
  }

  /** Too many trip instances waiting: the whole trips part instead. */
  #capInstances(): void {
    if (this.#queuedInstances.size <= MAX_INSTANCE_IDS) return;
    this.#queuedInstances.clear();
    this.#queued.add('trips');
  }

  /**
   * First load in the background: retried every `retryMs` until it works,
   * so a broken live snapshot (e.g. the engine deployed before its migration)
   * never blocks the engine's start. The live API answers 503 until then.
   */
  async loadInBackground(retryMs: number, isStopped: () => boolean = () => false): Promise<void> {
    while (!this.loaded && !isStopped()) {
      try {
        // The parts not loaded yet (all, or what the change log did not bring).
        await this.reload([]);
        // A part failed along with others: wait as after a failure.
        if (!this.#isLoaded()) throw new Error('not loaded');
      } catch {
        await new Promise((r) => setTimeout(r, retryMs).unref());
      }
    }
  }

  /**
   * Debounced reload after a database change notification: of the trip
   * instance (`trip_instance:<id>`), else of the table's part (null: a
   * LISTEN (re)connect, everything).
   */
  #scheduleReload(payload: string | null): void {
    this.metrics.notifications++;
    if (payload?.startsWith('gtfs_feed:')) {
      // Not in the live directory: only Office wants to know.
      this.#bumpStaff('feed', [payload.slice('gtfs_feed:'.length)]);
      return;
    }
    // Before the first directory, the first load reads it anyway; a reload
    // now (and of the engine's timetables) would load the same parts again
    // (server#324).
    const { table, id } = parseLivePayload(payload);
    const part = table === null ? undefined : PART_OF_TABLE[table];
    if (this.#dir === null) {
      // But not the versions, once they are loaded and only the rest failed:
      // the listed area files are served by them (server#113).
      if ((part === undefined || part === 'versions') && this.#partLoadedAt.has('versions')) {
        this.#queued.add('versions');
        this.#versionsBehindSince ??= this.#clock.now();
        this.#arm();
      }
      return;
    }
    if ((part && this.#skip(part)) || (table === 'trip_instance' && this.#skip('trips'))) {
      // The change log has it (server#283).
    } else if (table === 'trip_instance' && id !== null) {
      // A whole trips load still to come has it too.
      if (!this.#queued.has('trips')) {
        this.#queuedInstances.add(id);
        this.#capInstances();
      }
    } else if (part) {
      this.#queued.add(part);
      if (part === 'trips') this.#queuedInstances.clear();
    } else if (part === null) {
      // No part of the live directory (a shape, server#264): only the
      // engine's timetables below.
    } else {
      for (const p of LIVE_PARTS) if (!this.#skip(p)) this.#queued.add(p);
      this.#queuedInstances.clear();
    }
    if (this.#queued.has('versions')) this.#versionsBehindSince ??= this.#clock.now();
    if (table === null || TIMETABLE_TABLES.has(table)) this.#timetableChanged = true;
    this.#arm();
  }

  /** Starts the debounce timer for the queued parts, unless it runs. */
  #arm(): void {
    if (this.#timer) return;
    const wait = Math.max(this.#debounceMs, this.#lastReloadStart + this.#minReloadIntervalMs - Date.now());
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#timetableChanged) {
        this.#timetableChanged = false;
        // Counts as a reload for the throttle, also when no part is queued
        // (a shape only): the engine's cache load is the costly part.
        this.#lastReloadStart = Date.now();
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

  /**
   * Listens for change notifications (LISTEN buspilot_live); reloads
   * everything on every (re)connect too. `beforeFirstLoad`: called at
   * startup before anything is loaded (server#324), so the first connect
   * reloads nothing: the loads that follow it read every change before it.
   */
  async listen(opts: { beforeFirstLoad?: boolean } = {}): Promise<void> {
    let skip = opts.beforeFirstLoad === true;
    this.#unlisten = await this.#store.listenLiveChanges(
      (payload) => { this.#scheduleReload(payload); },
      () => {
        if (skip) { skip = false; return; }
        this.#scheduleReload(null);
      },
    );
    skip = false;
  }

  async close(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    clearTimeout(this.#versionsRetry);
    await this.#unlisten?.().catch(() => undefined);
    this.#unlisten = null;
  }

  // --- TripObserver (from the engine) -----------------------------------

  tripUpdated(u: TripUpdate): void {
    this.#emit({ all: false, routeIds: u.instance.routeId === null ? [] : [u.instance.routeId], tripIds: [u.instance.id] }, 'positions');
  }

  tripsReloaded(): void {
    this.#emit({ all: true });
  }

  tripsChanged(trips: readonly TripRuntime[], removed: readonly string[]): void {
    this.#emitTrips([...trips.map((tr) => tr.instance.id), ...removed]);
  }

  vehicleUpdated(fix: VehicleFix): void {
    const prev = this.#fixes.get(fix.vehicleId);
    if (prev && prev.at >= fix.at) return;
    this.#fixes.set(fix.vehicleId, fix);
    this.#bumpStaff('positions', [fix.operatorId]);
    // Only a position linked to a trip is shown to anyone.
    this.#emitTrips([fix.tripInstanceId, prev?.tripInstanceId], null);
  }

  /** The vehicle is off its trip (privacy windows): its last fix is not kept. */
  vehicleCleared(vehicleId: string): void {
    const prev = this.#fixes.get(vehicleId);
    if (!prev) return;
    this.#fixes.delete(vehicleId);
    this.#bumpStaff('positions', [prev.operatorId]);
    this.#emitTrips([prev.tripInstanceId], null);
  }

  shiftsChanged(operatorIds: readonly string[]): void {
    this.#bumpStaff('shifts', operatorIds);
  }

  /** Notices, late messages or notes of the operator's crew changed (server#425 to #427). */
  crewMessagesChanged(operatorId: string): void {
    this.#bumpStaff('messages', [operatorId]);
  }

  /** The engine may have missed changes (its connection was gone): every operator's counter moves. */
  allCrewMessagesChanged(): void {
    this.#messageReloads++;
    this.#tellStaff(null, 'messages');
  }

  atStartStopChanged(instance: TripInstance): void {
    this.#emitTrips([instance.id], 'positions');
  }

  #emitTrips(ids: (string | null | undefined)[], staff: StaffPart | null = 'trips'): void {
    const tripIds = ids.filter((x): x is string => x !== null && x !== undefined);
    if (tripIds.length === 0) return;
    const routeIds = new Set<string>();
    for (const id of tripIds) {
      const routeId = this.#trips().get(id)?.instance.routeId ?? this.#dir?.instances.get(id)?.routeId;
      if (routeId) routeIds.add(routeId);
    }
    this.#emit({ all: false, routeIds: [...routeIds], tripIds: [...new Set(tripIds)] }, staff);
  }
}
