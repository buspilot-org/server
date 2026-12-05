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
 * All by Postgres id; they go with the Postgres rows in server#175.
 */
import type postgres from 'postgres';

export type I18nText = Record<string, string>;
export type Visibility = 'public' | 'invited_eta' | 'invited_map';

export interface PgExtras {
  /** By operator id. */
  operators: ReadonlyMap<string, { slug: string; name: I18nText; defaultVisibility: Visibility }>;
  /** By route id. */
  routes: ReadonlyMap<string, { slug: string; visibility: Visibility | null; active: boolean; sortOrder: number }>;
  /** Earlier slugs (route_slug_history, stop_slug_history). */
  slugHistory: readonly { kind: 'route' | 'stop'; slug: string; targetId: string }[];
  /** Every code of the operators, by code order. */
  codes: readonly { code: string; kind: 'route' | 'stop'; operatorId: string; targetId: string | null; revoked: boolean }[];
}

/** The extras of these imported operators, from one consistent snapshot of the database. */
export async function readPgExtras(db: postgres.Sql, operatorIds: string[]): Promise<PgExtras> {
  return db.begin('isolation level repeatable read read only', (sql) => read(sql, operatorIds));
}

async function read(sql: postgres.TransactionSql, operatorIds: string[]): Promise<PgExtras> {
  const [operators, routes, history, codes] = await Promise.all([
    sql<{ id: string; slug: string; name: I18nText; default_visibility: Visibility }[]>`
      select o.id, o.slug, o.name, o.default_visibility from public.operator o
       where o.id = any(${operatorIds}::uuid[]) and o.source = 'import' order by o.id`,
    sql<{ id: string; slug: string; visibility: Visibility | null; active: boolean; sort_order: number }[]>`
      select r.id, r.slug, r.visibility, r.active, r.sort_order from public.route r
       where r.operator_id = any(${operatorIds}::uuid[]) order by r.id`,
    sql<{ kind: 'route' | 'stop'; slug: string; target_id: string }[]>`
      select 'route' as kind, h.slug, h.route_id as target_id from public.route_slug_history h
       where h.operator_id = any(${operatorIds}::uuid[])
      union all
      select 'stop', h.slug, h.stop_id from public.stop_slug_history h
       where h.operator_id = any(${operatorIds}::uuid[])
      order by 1, 2, 3`,
    sql<{ code: string; kind: 'route' | 'stop'; operator_id: string; target_id: string | null; revoked: boolean }[]>`
      select c.code, c.kind, c.operator_id, coalesce(c.route_id, c.stop_id) as target_id, c.revoked_at is not null as revoked
        from public.public_code c
       where c.operator_id = any(${operatorIds}::uuid[]) order by c.code`,
  ]);
  return {
    operators: new Map(operators.map((o) => [o.id, { slug: o.slug, name: o.name, defaultVisibility: o.default_visibility }])),
    routes: new Map(routes.map((r) => [r.id, { slug: r.slug, visibility: r.visibility, active: r.active, sortOrder: r.sort_order }])),
    slugHistory: history.map((h) => ({ kind: h.kind, slug: h.slug, targetId: h.target_id })),
    codes: codes.map((c) => ({ code: c.code, kind: c.kind, operatorId: c.operator_id, targetId: c.target_id, revoked: c.revoked })),
  };
}

const byKey = <T>(m: ReadonlyMap<string, T>): [string, T][] => [...m].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

/** The extras in a fixed order, for the build id. */
export function extrasKey(x: PgExtras): unknown {
  return { operators: byKey(x.operators), routes: byKey(x.routes), slugHistory: x.slugHistory, codes: x.codes };
}

/** Whether riders see a route without an invitation: active and public (its own visibility, else the operator's default). */
export function shown(x: PgExtras, routeId: string, operatorId: string): boolean {
  const r = x.routes.get(routeId);
  if (!r?.active) return false;
  return (r.visibility ?? x.operators.get(operatorId)?.defaultVisibility) === 'public';
}
