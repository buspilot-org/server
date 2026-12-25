/** Reads the Postgres values of the merged timetable file (extras.ts). */
import type postgres from 'postgres';
import type { I18nText, PgExtras, Visibility } from './extras.ts';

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
    sql<{ code: string; kind: 'route' | 'stop'; operator_id: string; target_id: string | null; revoked: boolean; feed_key: string | null; ref: string | null; gone: boolean; forwarded: boolean }[]>`
      select c.code, c.kind, c.operator_id, coalesce(c.route_id, c.stop_id) as target_id, c.revoked_at is not null as revoked,
             c.feed_key,
             -- A route that left leads to its next edition (server#498).
             case when c.gone_at is not null then coalesce(c.next_ref, c.ref) else c.ref end as ref,
             c.gone_at is not null and c.next_ref is null as gone,
             c.gone_at is not null and c.next_ref is not null as forwarded
        from public.public_code c
       where c.operator_id = any(${operatorIds}::uuid[]) order by c.code`,
  ]);
  return {
    operators: new Map(operators.map((o) => [o.id, { slug: o.slug, name: o.name, defaultVisibility: o.default_visibility }])),
    routes: new Map(routes.map((r) => [r.id, { slug: r.slug, visibility: r.visibility, active: r.active, sortOrder: r.sort_order }])),
    slugHistory: history.map((h) => ({ kind: h.kind, slug: h.slug, targetId: h.target_id })),
    codes: codes.map((c) => ({
      code: c.code, kind: c.kind, operatorId: c.operator_id, targetId: c.target_id, revoked: c.revoked, feedKey: c.feed_key, ref: c.ref, gone: c.gone,
      ...(c.forwarded ? { forwarded: true } : {}),
    })),
  };
}
