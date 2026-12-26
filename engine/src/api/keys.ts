/**
 * The keys of the public API (server#452), in memory: a request is checked
 * without asking the database (threat-model.md, `API-LOAD`). With them the
 * names that only the API needs (server#453): vehicles with the ID the API
 * shows, and the route_id of routes in the published GTFS file.
 *
 * Read again when the database says that a key, a plan or a vehicle's name
 * changed (channel buspilot_api) and every minute (main.ts), because a plan
 * exception that runs out by date and a new GTFS file notify nobody here. The end of a key is compared with the
 * clock on every request. When the last good read is older than `maxAgeS`,
 * the list is no longer trusted (`fresh`): a key may have been ended since.
 *
 * Keys are looked up by their SHA-256 hash; the text of a key is never kept
 * or logged. Requests are counted per key and written once a minute.
 */
import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';

/** What a key may do (private.api_permissions()). */
export type ApiPermission = 'trips:read' | 'positions:read' | 'vehicles:read' | 'notices:read' | 'notices:draft' | 'notices:publish';

export interface ApiKey {
  id: string;
  operatorId: string;
  /** SHA-256 of the whole key, in hex. */
  hash: string;
  permissions: readonly ApiPermission[];
  /** All routes of the operator, also later ones; otherwise only `routeIds`, also when there are none. */
  allRoutes: boolean;
  routeIds: readonly string[];
  /** null: no end. */
  expiresAt: Date | null;
  /** The operator's plan has the public API; without it the key is kept and refused. */
  planAllows: boolean;
}

/** Requests of one key to add to the day they are written on. */
export interface ApiKeyRequests { key: string; requests: number }

export interface ApiNames {
  /** By the ID in the database, which never leaves: the ID made for the API, and the name in Office. Only of operators with a key that has vehicles:read. */
  vehicles: ReadonlyMap<string, { id: string; name: string }>;
  /** route_id in the operator's published GTFS file, by route. */
  gtfsRoutes: ReadonlyMap<string, string>;
}

export interface ApiKeyStore {
  /** The keys that work now, also those the plan refuses. */
  apiKeysInUse(): Promise<ApiKey[]>;
  apiNames(): Promise<ApiNames>;
  addApiKeyRequests(counts: readonly ApiKeyRequests[]): Promise<void>;
  /** Calls `onChange` when a key, a plan or a vehicle's name changed, and on each (re)connect. */
  listenApiKeys(onChange: () => void): Promise<() => Promise<void>>;
}

export class PgApiKeyStore implements ApiKeyStore {
  readonly #sql: postgres.Sql;
  constructor(sql: postgres.Sql) { this.#sql = sql; }

  async apiKeysInUse(): Promise<ApiKey[]> {
    return [...await this.#sql<ApiKey[]>`
      select k.id, k.operator_id as "operatorId", k.key_hash as hash, k.permissions, k.all_routes as "allRoutes",
             k.route_ids as "routeIds", k.expires_at as "expiresAt", k.plan_allows as "planAllows"
        from private.api_keys_in_use() k`];
  }

  async apiNames(): Promise<ApiNames> {
    // Given up after a while (a lock, say), so that it is logged and tried again and the connection is free for others.
    const { vehicles, routes } = await this.#sql.begin(async (tx) => {
      await tx`set local statement_timeout = '30s'`;
      return {
        vehicles: await tx<{ vehicle_id: string; api_id: string; name: string }[]>`select vehicle_id, api_id, name from private.api_vehicles()`,
        routes: await tx<{ route_id: string; gtfs_route_id: string }[]>`select route_id, gtfs_route_id from private.api_gtfs_routes()`,
      };
    });
    return {
      vehicles: new Map(vehicles.map((v) => [v.vehicle_id, { id: v.api_id, name: v.name }])),
      gtfsRoutes: new Map(routes.map((r) => [r.route_id, r.gtfs_route_id])),
    };
  }

  async addApiKeyRequests(counts: readonly ApiKeyRequests[]): Promise<void> {
    await this.#sql`select private.add_api_key_requests(${JSON.stringify(counts)}::text::jsonb)`;
  }

  async listenApiKeys(onChange: () => void): Promise<() => Promise<void>> {
    const req = await this.#sql.listen('buspilot_api', onChange, onChange);
    return () => req.unlisten();
  }
}

/** bpk_<8 characters>_<48 characters> (create_api_key). */
const KEY = /^bpk_[0-9a-f]{8}_[0-9a-f]{48}$/;

export interface ApiKeysOptions {
  store: ApiKeyStore;
  log: Logger;
  now: () => Date;
  /** Without a good read for this long (s), no key is accepted. */
  maxAgeS: number;
  /** Notifications within this time are one read (ms). */
  debounceMs?: number;
  /** After a failed read the next try comes this soon (ms): the change it was for may have ended a key. */
  retryMs?: number;
}

export class ApiKeys {
  readonly #o: ApiKeysOptions;
  #byHash: ReadonlyMap<string, ApiKey> = new Map();
  #names: ApiNames = { vehicles: new Map(), gtfsRoutes: new Map() };
  #loadedAt: Date | null = null;
  #loading: Promise<void> | null = null;
  #again = false;
  #loadingNames = false;
  #namesAgain = false;
  #timer: { handle: NodeJS.Timeout; due: number } | null = null;
  #unlisten: (() => Promise<void>) | null = null;
  #closed = false;
  #counts = new Map<string, number>();
  #flushing: Promise<void> = Promise.resolve();

  constructor(o: ApiKeysOptions) { this.#o = o; }

  /** Read at least once. */
  get loaded(): boolean { return this.#loadedAt !== null; }

  /** Read recently enough to trust it. */
  get fresh(): boolean {
    return this.#loadedAt !== null && (this.#o.now().getTime() - this.#loadedAt.getTime()) / 1000 <= this.#o.maxAgeS;
  }

  /** Told about changes by the database (otherwise only the read every minute). */
  get listening(): boolean { return this.#unlisten !== null; }

  /**
   * The key with this text if it works now; its plan may still refuse it
   * (`planAllows`). Unknown, ended and past its end are all undefined. Check
   * `fresh` first.
   */
  find(text: string): ApiKey | undefined {
    if (!KEY.test(text)) return undefined;
    const key = this.#byHash.get(createHash('sha256').update(text).digest('hex'));
    return key && (key.expiresAt === null || key.expiresAt.getTime() > this.#o.now().getTime()) ? key : undefined;
  }

  /** As of the last good read; empty before it. Something missing here is answered as null. */
  get names(): ApiNames { return this.#names; }

  /** Counts a request made with a key. */
  count(key: ApiKey): void {
    this.#counts.set(key.id, (this.#counts.get(key.id) ?? 0) + 1);
  }

  /** Reads all keys; the names follow by themselves. A call during a read makes it read once more after it. */
  reload(): Promise<void> {
    if (this.#loading) { this.#again = true; return this.#loading; }
    this.#loading = this.#load();
    return this.#loading;
  }

  async #load(): Promise<void> {
    try {
      do {
        this.#again = false;
        const startedAt = this.#o.now();
        const keys = await this.#o.store.apiKeysInUse();
        this.#byHash = new Map(keys.map((k) => [k.hash, k]));
        this.#loadedAt = startedAt;
        void this.#readNames();
      } while (this.#again as boolean);
    } finally {
      // In the same step as the last look at #again: a call right after it must start a new run, not join this one.
      // The run always waits at least once before it ends, so `reload` has stored it by now.
      this.#loading = null;
    }
  }

  /** Never in the way of the keys: a read of names that fails or hangs must not keep an ended key working. Until it is done the last names stay. */
  async #readNames(): Promise<void> {
    if (this.#loadingNames) { this.#namesAgain = true; return; }
    this.#loadingNames = true;
    try {
      do {
        this.#namesAgain = false;
        this.#names = await this.#o.store.apiNames();
      } while (this.#namesAgain as boolean);
    } catch (err) {
      this.#o.log.warn('loading the names for the public API failed, trying again soon', { error: errorMessage(err) });
      this.#soon(this.#o.retryMs ?? 5000);
    } finally {
      this.#loadingNames = false;
    }
  }

  /** Every minute, and once at the start; also sets up LISTEN when it is missing. After a failed read it tries again soon by itself. */
  async refresh(): Promise<void> {
    if (!this.#unlisten) {
      try {
        const unlisten = await this.#o.store.listenApiKeys(() => { this.#soon(this.#o.debounceMs ?? 250); });
        if (this.#closed) await unlisten();
        else this.#unlisten = unlisten;
      } catch (err) {
        this.#o.log.warn('LISTEN for API keys failed, trying again with the next refresh', { error: errorMessage(err) });
      }
    }
    try {
      await this.reload();
    } catch (err) {
      this.#soon(this.#o.retryMs ?? 5000);
      throw err;
    }
  }

  /** One read is planned at a time: the earlier one, so that a change never waits for a retry. */
  #soon(ms: number): void {
    if (this.#closed) return;
    const due = performance.now() + ms;
    if (this.#timer) {
      if (this.#timer.due <= due) return;
      clearTimeout(this.#timer.handle);
    }
    const handle = setTimeout(() => {
      this.#timer = null;
      this.reload().catch((err: unknown) => {
        this.#o.log.warn('loading the API keys failed, trying again soon', { error: errorMessage(err) });
        this.#soon(this.#o.retryMs ?? 5000);
      });
    }, ms);
    handle.unref();
    this.#timer = { handle, due };
  }

  /**
   * Writes the counted requests; one write after another. On failure they are
   * kept for the next one; it never throws. If a write was committed and its
   * answer lost, those requests are counted twice.
   */
  flush(): Promise<void> {
    this.#flushing = this.#flushing.then(() => this.#flushOnce());
    return this.#flushing;
  }

  async #flushOnce(): Promise<void> {
    if (this.#counts.size === 0) return;
    const counts = this.#counts;
    this.#counts = new Map();
    try {
      await this.#o.store.addApiKeyRequests([...counts].map(([key, requests]) => ({ key, requests })));
    } catch (err) {
      for (const [key, n] of counts) this.#counts.set(key, (this.#counts.get(key) ?? 0) + n);
      this.#o.log.warn('saving the requests per API key failed; retrying with the next flush', { error: errorMessage(err), keys: counts.size });
    }
  }

  /** Stops following changes; `flush` still works. */
  async close(): Promise<void> {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer.handle);
    await this.#unlisten?.().catch(() => undefined);
    this.#unlisten = null;
  }
}
