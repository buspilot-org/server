/**
 * The published static files the realtime feeds belong to (server#45): one
 * per operator whose GTFS file is stored now and whose publishing is on. The
 * gtfs service saves the ids of each file with it (gtfs_feed.realtime,
 * gtfs/src/export/build.ts); the timetable in the database may be newer.
 *
 * Reloaded when the database says that a file, the switch or the plan
 * changed, and every minute (refreshS in main.ts) for what comes without a
 * notification (a plan that ends by date).
 */
import type postgres from 'postgres';
import type { I18nText } from '../alerts/types.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';

/** As written by the gtfs service (RealtimeIndex there). */
export interface RealtimeIndex {
  v: 1;
  /** Route row: route_id. */
  routes: Record<string, string>;
  /** Pattern row: stop_sequence, stop_id and the stop's row, in order. */
  patterns: Record<string, [number, string, string][]>;
  /** Calendar row: the days it runs in the file. */
  calendars: Record<string, string[]>;
  /** Trip row: trip_id, then the rows of its route, pattern and calendar. */
  trips: Record<string, [string, string, string, string]>;
}

export interface PublishedFeed {
  code: string;
  operatorId: string;
  /** feed_info.feed_version of the stored file. */
  version: string;
  /** The row's version in the database: the index is read again when it changes. */
  row: string;
  index: RealtimeIndex;
}

/** News of an operator that says a route's buses are cancelled or late, for everyone who sees the route. */
export interface RoutePost {
  id: string;
  operatorId: string;
  routeId: string;
  category: 'cancellation' | 'delay';
  title: I18nText;
  body: I18nText;
  /** May be later than now: the feed shows it from then on. */
  publishedAt: Date;
  expiresAt: Date | null;
}

export interface FeedStore {
  /** The feeds that are published now, without their index. */
  publishedFeeds(): Promise<Omit<PublishedFeed, 'index'>[]>;
  /** These feeds with their index; one that went meanwhile is left out. */
  loadFeeds(codes: readonly string[]): Promise<PublishedFeed[]>;
  /** The operators' posts of these kinds that have a publishing time and are not over; never one for a group only. */
  routePosts(operatorIds: readonly string[]): Promise<RoutePost[]>;
  /** Calls `onChange` when a feed or a post may have changed, and on each (re)connect. */
  listenFeedChanges(onChange: () => void): Promise<() => Promise<void>>;
}

export class PgFeedStore implements FeedStore {
  readonly #sql: postgres.Sql;
  constructor(sql: postgres.Sql) { this.#sql = sql; }

  async publishedFeeds(): Promise<Omit<PublishedFeed, 'index'>[]> {
    return [...await this.#sql<Omit<PublishedFeed, 'index'>[]>`
      select f.feed_code as code, f.operator_id as "operatorId", f.version, f.xmin::text as row
        from public.gtfs_feed f
       where f.operator_id is not null and f.version is not null and f.realtime is not null
         and private.gtfs_publishing_on(f.operator_id)`];
  }

  async loadFeeds(codes: readonly string[]): Promise<PublishedFeed[]> {
    return [...await this.#sql<PublishedFeed[]>`
      select f.feed_code as code, f.operator_id as "operatorId", f.version, f.xmin::text as row, f.realtime as index
        from public.gtfs_feed f
       where f.feed_code = any(${[...codes]}) and f.operator_id is not null and f.version is not null and f.realtime is not null`];
  }

  async routePosts(operatorIds: readonly string[]): Promise<RoutePost[]> {
    return [...await this.#sql<RoutePost[]>`
      select p.id, p.operator_id as "operatorId", p.route_id as "routeId", p.category::text as category, p.title, p.body,
             p.published_at as "publishedAt", p.expires_at as "expiresAt"
        from public.post p
       where p.operator_id = any(${[...operatorIds]}::uuid[]) and p.category in ('cancellation', 'delay')
         and p.audience_id is null and p.route_id is not null
         and p.published_at is not null and (p.expires_at is null or p.expires_at > now())`];
  }

  async listenFeedChanges(onChange: () => void): Promise<() => Promise<void>> {
    // The switch, the plan and the timetable; and the stored file and the posts
    // (each change of a published one raises a counter in catalog_version).
    const settings = await this.#sql.listen('buspilot_gtfs', onChange, onChange);
    let files: typeof settings;
    try {
      files = await this.#sql.listen('buspilot_live', (payload) => { if (payload.startsWith('gtfs_feed:') || payload === 'catalog_version') onChange(); }, onChange);
    } catch (err) {
      // The caller tries both again.
      await settings.unlisten().catch(() => undefined);
      throw err;
    }
    return async () => { await settings.unlisten(); await files.unlisten(); };
  }
}

export interface FeedsOptions {
  store: FeedStore;
  log: Logger;
  now: () => Date;
  /** Without a good load for this long (s), nothing is served: publishing may be off by now. */
  maxAgeS: number;
  /** Notifications within this time are one reload (ms). */
  debounceMs?: number;
}

export class PublishedFeeds {
  readonly #o: FeedsOptions;
  #feeds: ReadonlyMap<string, PublishedFeed> = new Map();
  #posts: readonly RoutePost[] = [];
  #loadedAt: Date | null = null;
  #loading: Promise<void> | null = null;
  #again = false;
  #timer: NodeJS.Timeout | null = null;
  #unlisten: (() => Promise<void>) | null = null;

  constructor(o: FeedsOptions) { this.#o = o; }

  /** Loaded, and recently enough to trust the switch and the posts. */
  get fresh(): boolean {
    return this.#loadedAt !== null && (this.#o.now().getTime() - this.#loadedAt.getTime()) / 1000 <= this.#o.maxAgeS;
  }

  get(code: string): PublishedFeed | undefined { return this.#feeds.get(code); }

  /** The posts of an operator with a feed, also those to be published later. */
  posts(operatorId: string): RoutePost[] { return this.#posts.filter((p) => p.operatorId === operatorId); }

  /** Reads what changed. A call during a load makes it read once more after it. */
  reload(): Promise<void> {
    if (this.#loading) { this.#again = true; return this.#loading; }
    this.#loading = (async () => {
      do {
        this.#again = false;
        await this.#load();
      } while (this.#again as boolean);
    })().finally(() => { this.#loading = null; });
    return this.#loading;
  }

  async #load(): Promise<void> {
    const startedAt = this.#o.now();
    const heads = await this.#o.store.publishedFeeds();
    const changed = heads.filter((h) => this.#feeds.get(h.code)?.row !== h.row).map((h) => h.code);
    // Those switched off go first: reading an index must not hold that up.
    const on = new Set(heads.map((h) => h.code));
    this.#feeds = new Map([...this.#feeds].filter(([code]) => on.has(code)));
    this.#posts = heads.length === 0 ? [] : await this.#o.store.routePosts(heads.map((h) => h.operatorId));
    this.#loadedAt = startedAt;
    if (changed.length === 0) return;
    // The ids of an earlier file must not go on: no feed until the index is read.
    const next = new Map([...this.#feeds].filter(([code]) => !changed.includes(code)));
    let loaded: Map<string, PublishedFeed>;
    try {
      loaded = new Map((await this.#o.store.loadFeeds(changed)).map((f) => [f.code, f]));
    } catch (err) {
      this.#feeds = next;
      throw err;
    }
    for (const code of changed) {
      const feed = loaded.get(code);
      // An index of a later version of the gtfs service: no feed rather than a wrong one.
      if (feed?.index.v === 1) next.set(code, feed);
      if (feed && (feed.index.v as number) !== 1) this.#o.log.warn('realtime feed off: its index has an unknown version', { feed: code, v: feed.index.v });
    }
    this.#feeds = next;
  }

  /** Every minute, and once at the start; also sets up LISTEN when it is missing. */
  async refresh(): Promise<void> {
    if (!this.#unlisten) {
      try {
        this.#unlisten = await this.#o.store.listenFeedChanges(() => { this.#soon(); });
      } catch (err) {
        this.#o.log.warn('LISTEN for published feeds failed, trying again with the next refresh', { error: errorMessage(err) });
      }
    }
    await this.reload();
  }

  #soon(): void {
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.reload().catch((err: unknown) => { this.#o.log.warn('loading the published feeds failed', { error: errorMessage(err) }); });
    }, this.#o.debounceMs ?? 500);
    this.#timer.unref();
  }

  async close(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    await this.#unlisten?.().catch(() => undefined);
    this.#unlisten = null;
  }
}
