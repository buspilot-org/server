/**
 * Ids in live API requests: trip instances by uuid, routes and stops by uuid
 * or, for imported ones, by ref (server#174). Shared by the paths of the
 * single endpoints and the topics of the topic stream (server#253).
 */
import type { ViewContext } from './views.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A ref (server#174): `<feed key>:<GTFS id encoded like encodeURIComponent>`.
 * The feed key as gtfs_source checks it; the id at most 1,000 characters
 * encoded (about 110 Japanese characters).
 */
const REF = /^[0-9]{13}-[a-z0-9._~-]{1,80}:[A-Za-z0-9_.!~*'()%-]{1,1000}$/;

/** A lower-case uuid. */
export function isUuid(s: string): boolean {
  return UUID.test(s);
}

export function isRef(s: string): boolean {
  return REF.test(s);
}

/** A uuid (any case) or a ref: worth looking up. */
export function isIdOrRef(s: string): boolean {
  return isUuid(s.toLowerCase()) || REF.test(s);
}

/** The Postgres id a uuid or ref names, or undefined. */
export function idOf(ctx: ViewContext, kind: 'route' | 'stop', raw: string): string | undefined {
  const lower = raw.toLowerCase();
  if (isUuid(lower)) return lower;
  return REF.test(raw) ? ctx.dir.idOfRef(kind, raw) : undefined;
}
