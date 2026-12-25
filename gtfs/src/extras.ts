/**
 * What the merged timetable file takes from Postgres (server#173): values
 * that can change without a new feed version, so they are read at each
 * build, written into the merged file (merge.ts) and part of the build id
 * (timetables.ts). With them the engine needs no imported rows from Postgres:
 *
 * - the operator's slug, name and default visibility;
 * - each route's slug, visibility, active flag and sort order;
 * - the earlier slugs of routes and stops (old public links);
 * - every public code of the operators, also revoked ones and tombstones of
 *   deleted routes and stops (the engine's "not shown here any more" page).
 *
 * By Postgres id, codes also by ref (server#174); the rest goes with the
 * Postgres rows in server#175. Read by
 * extras-pg.ts; this module has no database code, so the engine's tests can
 * use the merge without the gtfs service's dependencies.
 */

export type I18nText = Record<string, string>;
export type Visibility = 'public' | 'invited_eta' | 'invited_map';

export interface PgExtras {
  /** By operator id. */
  operators: ReadonlyMap<string, { slug: string; name: I18nText; defaultVisibility: Visibility }>;
  /** By route id. */
  routes: ReadonlyMap<string, { slug: string; visibility: Visibility | null; active: boolean; sortOrder: number }>;
  /** Earlier slugs (route_slug_history, stop_slug_history). */
  slugHistory: readonly { kind: 'route' | 'stop'; slug: string; targetId: string }[];
  /**
   * Every code of the operators, by code order. `ref` (with `feedKey`): the
   * target by stable ref, found in the file by GTFS id (server#174); else by
   * `targetId`. `gone`: its target left (a tombstone).
   * `forwarded`: its route left, and `ref` is that route's next edition
   * (server#498), which has a code of its own.
   */
  codes: readonly {
    code: string;
    kind: 'route' | 'stop';
    operatorId: string;
    targetId: string | null;
    revoked: boolean;
    feedKey?: string | null;
    ref?: string | null;
    gone?: boolean;
    forwarded?: boolean;
  }[];
}

const byKey = <T>(m: ReadonlyMap<string, T>): [string, T][] => [...m].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

/** The extras in a fixed order, for the build id. */
export function extrasKey(x: PgExtras): unknown {
  return { operators: byKey(x.operators), routes: byKey(x.routes), slugHistory: x.slugHistory, codes: x.codes };
}
