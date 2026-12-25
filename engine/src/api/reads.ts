/**
 * What a key may read, as one set of operations: the addresses of the public
 * API (http/public-api.ts) and the tools for AI assistants (api/assistant.ts)
 * both use these and nothing else, so an assistant cannot see more than the
 * key it was given (threat-model.md, `P-MCP-SAME-AS-KEY`).
 *
 * Which operation a key may use at all follows from its permissions and is
 * checked by the caller; what is in the answer is decided here, in trips.ts
 * and in the database (private.api_notices).
 *
 * The lists are worked out at most once a second, for all keys that may read
 * the same: a key may ask 60 times at once, and positions and arrival alerts
 * run in the same process (threat-model.md, `API-LOAD`). Within that time the
 * same list object comes back, so a caller can keep what it made from it.
 */
import type { I18nText } from '../alerts/types.ts';
import type { ViewContext } from '../live/views.ts';
import type { ApiKey, ApiKeys, ApiPermission } from './keys.ts';
import type { ApiNotice, ApiNotices, NoticeRow } from './notices.ts';
import { apiNotice } from './notices.ts';
import type { ApiRoute, ApiTrip } from './trips.ts';
import { apiRoutes, apiTripById, apiTrips, covers, showsTrip } from './trips.ts';

export interface ApiOperator {
  name: I18nText;
  timezone: string;
  key: { permissions: readonly ApiPermission[]; allRoutes: boolean; routeIds: readonly string[] | null; expiresAt: string | null };
}

export interface ApiReadsDeps {
  keys: Pick<ApiKeys, 'names'>;
  notices: Pick<ApiNotices, 'list' | 'byId'>;
  nowMs: () => number;
}

const SHARED_MS = 1000;
/** Trips are kept for at most this many groups of such keys; with more at once, some are worked out again sooner. */
const TRIPS_SHARED_MAX = 20;

export class ApiReads {
  readonly #o: ApiReadsDeps;
  readonly #trips = new Map<string, { at: number; trips: readonly ApiTrip[] }>();
  /** By the list itself: ApiNotices keeps one for a while, and only for the same key with the same rights. */
  readonly #notices = new WeakMap<readonly NoticeRow[], { at: number; notices: readonly ApiNotice[] }>();

  constructor(o: ApiReadsDeps) { this.#o = o; }

  operator(key: ApiKey, ctx: ViewContext): ApiOperator | null {
    const operator = ctx.dir.operators.get(key.operatorId);
    return operator ? {
      name: operator.name,
      timezone: operator.timezone,
      key: {
        permissions: key.permissions,
        allRoutes: key.allRoutes,
        routeIds: key.allRoutes ? null : key.routeIds,
        expiresAt: key.expiresAt?.toISOString() ?? null,
      },
    } : null;
  }

  routes(key: ApiKey, ctx: ViewContext): ApiRoute[] {
    return apiRoutes(ctx, key, this.#o.keys.names);
  }

  /** The route exists and the key covers it. */
  covers(key: ApiKey, ctx: ViewContext, routeId: string): boolean {
    return covers(ctx, key, routeId);
  }

  trips(key: ApiKey, ctx: ViewContext): readonly ApiTrip[] {
    // Everything about a key that decides what is in its answers: two keys share them only if they may read the same.
    const who = JSON.stringify([
      key.operatorId, key.allRoutes ? null : [...key.routeIds].sort(), key.permissions.includes('positions:read'), key.permissions.includes('vehicles:read'),
    ]);
    const now = this.#o.nowMs();
    for (const [k, v] of this.#trips) if (now - v.at >= SHARED_MS || now < v.at) this.#trips.delete(k);
    const kept = this.#trips.get(who);
    if (kept) return kept.trips;
    const mine = { at: now, trips: apiTrips(ctx, key, this.#o.keys.names) };
    const oldest = this.#trips.size >= TRIPS_SHARED_MAX ? this.#trips.keys().next().value : undefined;
    if (oldest !== undefined) this.#trips.delete(oldest);
    this.#trips.set(who, mine);
    // Not held in memory until somebody asks again: the lists of a large operator are megabytes.
    setTimeout(() => { if (this.#trips.get(who) === mine) this.#trips.delete(who); }, SHARED_MS).unref();
    return mine.trips;
  }

  trip(key: ApiKey, ctx: ViewContext, id: string): ApiTrip | null {
    return apiTripById(ctx, key, this.#o.keys.names, id);
  }

  async notices(key: ApiKey, ctx: ViewContext): Promise<readonly ApiNotice[]> {
    const rows = await this.#o.notices.list(key);
    const now = this.#o.nowMs();
    let kept = this.#notices.get(rows);
    // Once a second, not once per list: the trips of late messages may change meanwhile.
    if (!kept || now - kept.at >= SHARED_MS || now < kept.at) {
      kept = { at: now, notices: rows.filter((n) => readable(key, ctx, n)).map(apiNotice) };
      this.#notices.set(rows, kept);
    }
    return kept.notices;
  }

  async notice(key: ApiKey, ctx: ViewContext, id: string): Promise<ApiNotice | null> {
    const n = await this.#o.notices.byId(key, id);
    return n && readable(key, ctx, n) ? apiNotice(n) : null;
  }
}

/** A late message from the crew names its trip: only with one that the key is shown. */
const readable = (key: ApiKey, ctx: ViewContext, n: { tripId: string | null }): boolean => n.tripId === null || showsTrip(ctx, key, n.tripId);
