/**
 * Catalog versions (server#253, step 1 of the catalog part of server#251):
 * per Office operator, counters the database raises whenever riders' view
 * of its catalog changes (migration 20270121100000_catalog_versions.sql).
 * An app keeps the counters it loaded its catalog at, asks
 * GET /v1/live/catalog-versions?operators=… (a 304 while nothing changed)
 * and reloads from Supabase only the part whose counter moved.
 */
import type { CatalogVersions } from './types.ts';
import type { ViewContext, Viewer } from './views.ts';
import { FORMAT_VERSION } from './views.ts';

/** At most this many operators per request. */
export const MAX_VERSION_OPERATORS = 100;

/** An operator id: a uuid in practice; anything else of this shape is simply unknown. */
export const OPERATOR_ID = /^[0-9a-z-]{1,64}$/;

export interface CatalogVersionsView {
  v: number;
  generatedAt: string;
  /** By lower-case operator id, sorted; only operators the viewer may see. */
  operators: Record<string, CatalogVersions>;
}

/**
 * The operator ids of `?operators=<id>,<id>` (lower case, without
 * duplicates), or null if the list is missing, empty, too long or has
 * something that cannot be an id.
 */
export function parseOperatorIds(raw: string | undefined): string[] | null {
  if (raw === undefined || raw === '') return null;
  const parts = raw.split(',');
  if (parts.length > MAX_VERSION_OPERATORS) return null;
  const ids = new Set<string>();
  for (const p of parts) {
    const id = p.trim().toLowerCase();
    if (!OPERATOR_ID.test(id)) return null;
    ids.add(id);
  }
  return [...ids];
}

const ZERO: CatalogVersions = Object.freeze({ timetable: 0, places: 0, posts: 0 });

/**
 * The versions of the asked operators the viewer may see
 * (private.can_see_operator: staff, an active public route, an active
 * membership), keyed by lower-case operator id. An Office operator without a
 * row is at 0. An unknown operator, an imported one (its catalog comes from
 * the timetable files) and one the viewer may not see are all left out
 * alike, so the answer reveals nothing about operators one cannot see.
 */
export function catalogVersionsView(
  ctx: ViewContext, viewer: Viewer, operatorIds: readonly string[], versions: ReadonlyMap<string, CatalogVersions>,
): CatalogVersionsView {
  const operators: Record<string, CatalogVersions> = {};
  for (const id of [...operatorIds].sort()) {
    if (!ctx.dir.isOfficeOperator(id) || !ctx.dir.access.canSeeOperator(viewer.uid, id)) continue;
    operators[id] = { ...(versions.get(id) ?? ZERO) };
  }
  return { v: FORMAT_VERSION, generatedAt: ctx.now.toISOString(), operators };
}
