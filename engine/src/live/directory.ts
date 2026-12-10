/**
 * Lookup tables over one LiveSnapshot, built once per reload. Immutable:
 * a reload builds a new Directory and swaps it in.
 *
 * Imported operators come from the timetable file (`imported`, server#173),
 * not from the snapshot: their operators and routes are added to the
 * snapshot's here; stops, patterns, trips, codes and earlier slugs are looked
 * up in the file per request, for the operators Postgres has as imported
 * now (`importedOperatorIds`): one claimed since the file was built counts
 * as Office, one deleted since is gone.
 */
import type { ImportedLookup, ImportedScope, RouteShape } from '../timetables/directory.ts';
import { AccessIndex } from './access.ts';
import type {
  CatalogVersions,
  LiveInstanceRow,
  LiveOperatorRow,
  LivePatternStopRow,
  LiveRouteRow,
  LiveSnapshot,
  LiveStopRow,
  LiveTripRow,
  PublicCodeRow,
} from './types.ts';

/** One stop of a trip instance, in order. */
export interface PlannedVisit {
  sequence: number;
  stopId: string;
  /** Seconds from trip start (scheduled trips), or null. */
  arrivalOffsetS: number | null;
  departureOffsetS: number | null;
  /** Planned instants (live trips with planned stops), or null. */
  plannedArrival: Date | null;
  plannedDeparture: Date | null;
}

/** A route or stop found by its public link. */
export interface Resolved<T> {
  row: T;
  /** The operator's current slug. */
  operatorSlug: string;
  /** True if the link used an earlier operator, route or stop slug. */
  moved: boolean;
}

export class Directory {
  readonly access: AccessIndex;
  readonly operators: Map<string, LiveOperatorRow>;
  readonly routes: Map<string, LiveRouteRow>;
  readonly #stops: Map<string, LiveStopRow>;
  readonly #trips: Map<string, LiveTripRow>;
  readonly #imported: ImportedScope | null;
  readonly instances: Map<string, LiveInstanceRow>;
  readonly #operatorBySlug: Map<string, LiveOperatorRow>;
  readonly #routeBySlug = new Map<string, LiveRouteRow>();
  readonly #stopBySlug = new Map<string, LiveStopRow>();
  readonly #operatorByOldSlug = new Map<string, LiveOperatorRow>();
  readonly #routeByOldSlug = new Map<string, LiveRouteRow>();
  /** "operatorId/old slug" → stop ID (resolved per request: imported stops are in the file). */
  readonly #stopByOldSlug = new Map<string, string>();
  /** Operators with at least one active public route. */
  readonly #publicOperators = new Set<string>();
  /** Printed sheet ID → operator. */
  readonly sheets: Map<string, LiveOperatorRow>;
  /** Short code → its row (also revoked codes and tombstones, for the 404 body). */
  readonly #codes = new Map<string, PublicCodeRow>();
  readonly #patternStops = new Map<string, LivePatternStopRow[]>();
  readonly #patternRoute: Map<string, string>;
  readonly #instancesByRoute = new Map<string, LiveInstanceRow[]>();
  readonly #instancesByStop = new Map<string, Set<LiveInstanceRow>>();
  readonly #versions = new Map<string, CatalogVersions>();

  constructor(snapshot: LiveSnapshot, imported: ImportedLookup | null = null) {
    const s = withImported(snapshot, imported);
    const importedIds = new Set(s.operators.filter((o) => o.imported).map((o) => o.id));
    this.#imported = imported?.scoped((id) => importedIds.has(id)) ?? null;
    this.access = new AccessIndex(s, this.#imported);
    this.operators = new Map(s.operators.map((o) => [o.id, o]));
    this.#operatorBySlug = new Map(s.operators.map((o) => [o.slug, o]));
    this.routes = new Map(s.routes.map((r) => [r.id, r]));
    this.#stops = new Map(s.stops.map((st) => [st.id, st]));
    this.#trips = new Map(s.trips.map((t) => [t.id, t]));
    this.instances = new Map(s.instances.map((i) => [i.id, i]));
    this.#patternRoute = new Map(s.patterns.map((p) => [p.id, p.routeId]));
    for (const r of s.routes) this.#routeBySlug.set(`${r.operatorId}/${r.slug}`, r);
    for (const st of s.stops) this.#stopBySlug.set(`${st.operatorId}/${st.slug}`, st);
    for (const h of s.operatorSlugHistory) {
      const o = h.operatorId === null ? undefined : this.operators.get(h.operatorId);
      if (o) this.#operatorByOldSlug.set(h.slug, o);
    }
    for (const h of s.routeSlugHistory) {
      const r = this.routes.get(h.routeId);
      if (r) this.#routeByOldSlug.set(`${h.operatorId}/${h.slug}`, r);
    }
    for (const h of s.stopSlugHistory) this.#stopByOldSlug.set(`${h.operatorId}/${h.slug}`, h.stopId);
    for (const r of s.routes) {
      if (r.active && (r.visibility ?? this.operators.get(r.operatorId)?.defaultVisibility) === 'public') this.#publicOperators.add(r.operatorId);
    }
    this.sheets = new Map();
    for (const sh of s.printSheets) {
      const o = this.operators.get(sh.operatorId);
      if (o) this.sheets.set(sh.id, o);
    }
    for (const c of s.publicCodes) this.#codes.set(c.code, c);
    for (const v of s.catalogVersions) this.#versions.set(v.operatorId, { timetable: v.timetable, places: v.places, posts: v.posts });
    for (const ps of s.patternStops) {
      const list = this.#patternStops.get(ps.patternId);
      if (list) list.push(ps);
      else this.#patternStops.set(ps.patternId, [ps]);
    }
    for (const list of this.#patternStops.values()) list.sort((a, b) => a.sequence - b.sequence);
    for (const i of s.instances) {
      if (i.routeId !== null) {
        const list = this.#instancesByRoute.get(i.routeId);
        if (list) list.push(i);
        else this.#instancesByRoute.set(i.routeId, [i]);
      }
      for (const v of this.visits(i)) {
        let set = this.#instancesByStop.get(v.stopId);
        if (!set) this.#instancesByStop.set(v.stopId, set = new Set());
        set.add(i);
      }
    }
  }

  /**
   * An Office operator's catalog versions (server#253): all 0 before its
   * first counted change. Undefined for an unknown or imported operator.
   * Says nothing about access.
   */
  catalogVersions(operatorId: string): CatalogVersions | undefined {
    const o = this.operators.get(operatorId);
    if (!o || o.imported === true) return undefined;
    return this.#versions.get(operatorId) ?? ZERO_VERSIONS;
  }

  /** A stop by ID: an Office operator's from the snapshot, an imported one's from the timetable file. */
  stop(id: string): LiveStopRow | undefined {
    return this.#stops.get(id) ?? this.#imported?.stop(id);
  }

  /** An imported route or stop by ref (server#174): its Postgres id, or undefined. */
  idOfRef(kind: 'route' | 'stop', ref: string): string | undefined {
    return this.#imported?.byRef(kind, ref);
  }

  /** An imported route's shapes from the timetable file; undefined for an Office route (its shapes are not in the file). */
  routeShapes(routeId: string): RouteShape[] | undefined {
    const route = this.routes.get(routeId);
    if (!route || this.operators.get(route.operatorId)?.imported !== true) return undefined;
    return this.#imported?.shapes(routeId);
  }

  /** A trip by ID, like stop(). */
  trip(id: string): LiveTripRow | undefined {
    return this.#trips.get(id) ?? this.#imported?.trip(id);
  }

  /** The operator for a current slug, else an earlier one (operator_slug_history). */
  #operator(slug: string): LiveOperatorRow | undefined {
    return this.#operatorBySlug.get(slug) ?? this.#operatorByOldSlug.get(slug);
  }

  /**
   * The operator for a current or earlier slug if it has an active public
   * route (then anyone may see it, as private.can_see_operator decides for
   * visitors), for the "not shown here any more" page.
   */
  publicOperator(slug: string): LiveOperatorRow | undefined {
    const op = this.#operator(slug);
    return op && this.#publicOperators.has(op.id) ? op : undefined;
  }

  /**
   * The route (kind 'route') or stop ('stop') of an active short code, or
   * undefined for an unknown or revoked code, one of the other kind, or one
   * whose route or stop was deleted. Says nothing about access: check that
   * separately.
   */
  byCode(kind: 'route', code: string): LiveRouteRow | undefined;
  byCode(kind: 'stop', code: string): LiveStopRow | undefined;
  byCode(kind: 'route' | 'stop', code: string): LiveRouteRow | LiveStopRow | undefined {
    const c = this.#code(code);
    if (!c || c.revoked || c.kind !== kind || c.targetId === null) return undefined;
    return kind === 'route' ? this.routes.get(c.targetId) : this.stop(c.targetId);
  }

  /**
   * The operator of a known short code (also a revoked one, or one of a
   * deleted route or stop) if it has an active public route, for the "not
   * shown here any more" page. Undefined for a code that was never issued.
   */
  codeOperator(code: string): LiveOperatorRow | undefined {
    const id = this.#code(code)?.operatorId;
    return id != null && this.#publicOperators.has(id) ? this.operators.get(id) : undefined;
  }

  #code(code: string): PublicCodeRow | undefined {
    return this.#codes.get(code) ?? this.#imported?.code(code);
  }

  /**
   * The route for a public link's slugs, current or earlier ones (the slug
   * history). `moved`: the link used an earlier slug; answer with a redirect
   * to the current one. Says nothing about access: check that separately.
   */
  routeBySlug(operatorSlug: string, routeSlug: string): Resolved<LiveRouteRow> | undefined {
    const op = this.#operator(operatorSlug);
    if (!op) return undefined;
    const key = `${op.id}/${routeSlug}`;
    const fromFile = (): LiveRouteRow | undefined => {
      const id = this.#imported?.oldSlug('route', op.id, routeSlug);
      return id === undefined ? undefined : this.routes.get(id);
    };
    const row = this.#routeBySlug.get(key) ?? this.#routeByOldSlug.get(key) ?? fromFile();
    return row ? { row, operatorSlug: op.slug, moved: op.slug !== operatorSlug || row.slug !== routeSlug } : undefined;
  }

  /** The stop for a public link's slugs, like routeBySlug. */
  stopBySlug(operatorSlug: string, stopSlug: string): Resolved<LiveStopRow> | undefined {
    const op = this.#operator(operatorSlug);
    if (!op) return undefined;
    const key = `${op.id}/${stopSlug}`;
    const old = (): LiveStopRow | undefined => {
      const id = this.#stopByOldSlug.get(key) ?? this.#imported?.oldSlug('stop', op.id, stopSlug);
      return id === undefined ? undefined : this.stop(id);
    };
    const row = this.#stopBySlug.get(key) ?? this.#imported?.stopBySlug(op.id, stopSlug) ?? old();
    return row ? { row, operatorSlug: op.slug, moved: op.slug !== operatorSlug || row.slug !== stopSlug } : undefined;
  }

  routeOfPattern(patternId: string): string | undefined {
    return this.#patternRoute.get(patternId) ?? this.#imported?.patternRoute(patternId);
  }

  instancesOfRoute(routeId: string): readonly LiveInstanceRow[] {
    return this.#instancesByRoute.get(routeId) ?? [];
  }

  instancesAtStop(stopId: string): Iterable<LiveInstanceRow> {
    return this.#instancesByStop.get(stopId) ?? [];
  }

  /** The stops of a trip instance in order: its pattern's, or a live trip's planned stops. */
  visits(i: LiveInstanceRow): PlannedVisit[] {
    if (i.patternId !== null) {
      return (this.#patternStops.get(i.patternId) ?? this.#imported?.patternStops(i.patternId) ?? []).map((ps) => ({
        sequence: ps.sequence,
        stopId: ps.stopId,
        arrivalOffsetS: ps.arrivalOffsetS,
        departureOffsetS: ps.departureOffsetS,
        plannedArrival: null,
        plannedDeparture: null,
      }));
    }
    return i.plannedStops.map((p) => ({
      sequence: p.sequence,
      stopId: p.stopId,
      arrivalOffsetS: null,
      departureOffsetS: null,
      plannedArrival: p.plannedArrival,
      plannedDeparture: p.plannedDeparture,
    }));
  }
}

const ZERO_VERSIONS: CatalogVersions = Object.freeze({ timetable: 0, places: 0, posts: 0 });

/**
 * The snapshot with the timetable file's operators and routes added: only
 * those Postgres has as imported now (not one deleted or claimed since the
 * build), never one the snapshot has.
 */
function withImported(s: LiveSnapshot, imported: ImportedLookup | null): LiveSnapshot {
  const head = imported?.head();
  if (!head || head.operators.length === 0) return s;
  const office = new Set(s.operators.map((o) => o.id));
  const now = new Set(s.importedOperatorIds.filter((id) => !office.has(id)));
  return {
    ...s,
    operators: [...s.operators, ...head.operators.filter((o) => now.has(o.id))],
    routes: [...s.routes, ...head.routes.filter((r) => now.has(r.operatorId))],
  };
}
