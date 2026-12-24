/**
 * Lookup tables over one LiveSnapshot. Immutable: a reload or a change
 * builds a new Directory and swaps it in; a change of access, follows or
 * trip instances reuses the timetable lookups of the one before (server#283).
 *
 * Imported operators come from the timetable file (`imported`, server#173),
 * not from the snapshot: their operators and routes are added to the
 * snapshot's here; stops, patterns, trips, codes and earlier slugs are looked
 * up in the file per request, for the operators Postgres has as imported
 * now (`importedOperatorIds`): one claimed since the file was built counts
 * as Office, one deleted since is gone.
 */
import { anyOrderStart } from '../core/types.ts';
import type { ImportedLookup, ImportedScope, RouteShape } from '../timetables/directory.ts';
import type { AccessGroup } from './access.ts';
import { AccessIndex } from './access.ts';
import type {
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
  /** One of the last stops of a live trip, served in any order (server#120). */
  anyOrder?: true;
}

/** A route or stop found by its public link. */
export interface Resolved<T> {
  row: T;
  /** The operator's current slug. */
  operatorSlug: string;
  /** True if the link used an earlier operator, route or stop slug. */
  moved: boolean;
}

/** The trip instances a change replaced or removed (server#283): a directory built with it changes only their lookups. */
export interface InstanceDelta {
  upserts: readonly LiveInstanceRow[];
  removed: readonly string[];
}

interface StaticGroup {
  operators: Map<string, LiveOperatorRow>;
  routes: Map<string, LiveRouteRow>;
  stops: Map<string, LiveStopRow>;
  trips: Map<string, LiveTripRow>;
  imported: ImportedScope | null;
  operatorBySlug: Map<string, LiveOperatorRow>;
  routeBySlug: Map<string, LiveRouteRow>;
  stopBySlug: Map<string, LiveStopRow>;
  operatorByOldSlug: Map<string, LiveOperatorRow>;
  routeByOldSlug: Map<string, LiveRouteRow>;
  stopByOldSlug: Map<string, string>;
  publicOperators: Set<string>;
  sheets: Map<string, LiveOperatorRow>;
  codes: Map<string, PublicCodeRow>;
  patternStops: Map<string, LivePatternStopRow[]>;
  patternRoute: Map<string, string>;
}

function staticGroup(s: LiveSnapshot, imported: ImportedLookup | null): StaticGroup {
  const importedIds = new Set(s.operators.filter((o) => o.imported).map((o) => o.id));
  const operators = new Map(s.operators.map((o) => [o.id, o]));
  const routes = new Map(s.routes.map((r) => [r.id, r]));
  const g: StaticGroup = {
    operators,
    routes,
    stops: new Map(s.stops.map((st) => [st.id, st])),
    trips: new Map(s.trips.map((tr) => [tr.id, tr])),
    imported: imported?.scoped((id) => importedIds.has(id)) ?? null,
    operatorBySlug: new Map(s.operators.map((o) => [o.slug, o])),
    routeBySlug: new Map(), stopBySlug: new Map(), operatorByOldSlug: new Map(), routeByOldSlug: new Map(),
    stopByOldSlug: new Map(), publicOperators: new Set(), sheets: new Map(), codes: new Map(), patternStops: new Map(),
    patternRoute: new Map(s.patterns.map((pt) => [pt.id, pt.routeId])),
  };
  for (const r of s.routes) g.routeBySlug.set(`${r.operatorId}/${r.slug}`, r);
  for (const st of s.stops) g.stopBySlug.set(`${st.operatorId}/${st.slug}`, st);
  for (const h of s.operatorSlugHistory) {
    const o = h.operatorId === null ? undefined : operators.get(h.operatorId);
    if (o) g.operatorByOldSlug.set(h.slug, o);
  }
  for (const h of s.routeSlugHistory) {
    const r = routes.get(h.routeId);
    if (r) g.routeByOldSlug.set(`${h.operatorId}/${h.slug}`, r);
  }
  for (const h of s.stopSlugHistory) g.stopByOldSlug.set(`${h.operatorId}/${h.slug}`, h.stopId);
  for (const r of s.routes) {
    if (r.active && (r.visibility ?? operators.get(r.operatorId)?.defaultVisibility) === 'public') g.publicOperators.add(r.operatorId);
  }
  for (const sh of s.printSheets) {
    const o = operators.get(sh.operatorId);
    if (o) g.sheets.set(sh.id, o);
  }
  for (const c of s.publicCodes) g.codes.set(c.code, c);
  for (const ps of s.patternStops) {
    const list = g.patternStops.get(ps.patternId);
    if (list) list.push(ps);
    else g.patternStops.set(ps.patternId, [ps]);
  }
  for (const list of g.patternStops.values()) list.sort((a, b) => a.sequence - b.sequence);
  return g;
}

export class Directory {
  readonly access: AccessIndex;
  readonly operators: Map<string, LiveOperatorRow>;
  readonly routes: Map<string, LiveRouteRow>;
  readonly #static: StaticGroup;
  readonly #stops: Map<string, LiveStopRow>;
  readonly #trips: Map<string, LiveTripRow>;
  readonly #imported: ImportedScope | null;
  readonly instances: Map<string, LiveInstanceRow>;
  readonly #operatorBySlug: Map<string, LiveOperatorRow>;
  readonly #routeBySlug: Map<string, LiveRouteRow>;
  readonly #stopBySlug: Map<string, LiveStopRow>;
  readonly #operatorByOldSlug: Map<string, LiveOperatorRow>;
  readonly #routeByOldSlug: Map<string, LiveRouteRow>;
  /** "operatorId/old slug" → stop ID (resolved per request: imported stops are in the file). */
  readonly #stopByOldSlug: Map<string, string>;
  /** Operators with at least one active public route. */
  readonly #publicOperators: Set<string>;
  /** Printed sheet ID → operator. */
  readonly sheets: Map<string, LiveOperatorRow>;
  /** Short code → its row (also revoked codes and tombstones, for the 404 body). */
  readonly #codes: Map<string, PublicCodeRow>;
  readonly #patternStops: Map<string, LivePatternStopRow[]>;
  readonly #patternRoute: Map<string, string>;
  readonly #instancesByRoute: Map<string, LiveInstanceRow[]>;
  readonly #instancesByStop: Map<string, Set<LiveInstanceRow>>;

  /**
   * `base`, `changed` (server#283): a directory of the same timetables and
   * imported file, whose timetable lookups are reused as they are; only the
   * instance lookups (if `changed` has 'instances') and the access groups
   * in `changed` are built again. Without them, everything is built.
   */
  constructor(snapshot: LiveSnapshot, imported: ImportedLookup | null = null, base?: Directory, changed?: ReadonlySet<AccessGroup>, delta?: InstanceDelta) {
    const s = withImported(snapshot, imported);
    const reuse = base !== undefined && changed !== undefined;
    const g = reuse ? base.#static : staticGroup(s, imported);
    this.#static = g;
    this.#imported = g.imported;
    this.access = reuse ? new AccessIndex(s, this.#imported, base.access, changed, delta) : new AccessIndex(s, this.#imported);
    this.operators = g.operators;
    this.#operatorBySlug = g.operatorBySlug;
    this.routes = g.routes;
    this.#stops = g.stops;
    this.#trips = g.trips;
    this.#patternRoute = g.patternRoute;
    this.#routeBySlug = g.routeBySlug;
    this.#stopBySlug = g.stopBySlug;
    this.#operatorByOldSlug = g.operatorByOldSlug;
    this.#routeByOldSlug = g.routeByOldSlug;
    this.#stopByOldSlug = g.stopByOldSlug;
    this.#publicOperators = g.publicOperators;
    this.sheets = g.sheets;
    this.#codes = g.codes;
    this.#patternStops = g.patternStops;
    if (reuse && !changed.has('instances')) {
      this.instances = base.instances;
      this.#instancesByRoute = base.#instancesByRoute;
      this.#instancesByStop = base.#instancesByStop;
      return;
    }
    if (reuse && delta) {
      // Per changed instance: the outer maps are copied (pointers only); a
      // route's list or a stop's set is copied once, when first changed.
      this.instances = new Map(base.instances);
      this.#instancesByRoute = new Map(base.#instancesByRoute);
      this.#instancesByStop = new Map(base.#instancesByStop);
      const copiedRoutes = new Set<string>();
      const copiedStops = new Set<string>();
      const routeList = (routeId: string): LiveInstanceRow[] => {
        if (!copiedRoutes.has(routeId)) {
          copiedRoutes.add(routeId);
          this.#instancesByRoute.set(routeId, [...(this.#instancesByRoute.get(routeId) ?? [])]);
        }
        return this.#instancesByRoute.get(routeId) ?? [];
      };
      const stopSet = (stopId: string): Set<LiveInstanceRow> => {
        if (!copiedStops.has(stopId)) {
          copiedStops.add(stopId);
          this.#instancesByStop.set(stopId, new Set(this.#instancesByStop.get(stopId)));
        }
        return this.#instancesByStop.get(stopId) ?? new Set();
      };
      for (const id of [...delta.removed, ...delta.upserts.map((u) => u.id)]) {
        const old = this.instances.get(id);
        if (!old) continue;
        this.instances.delete(id);
        if (old.routeId !== null) {
          const list = routeList(old.routeId);
          const at = list.indexOf(old);
          if (at !== -1) list.splice(at, 1);
        }
        for (const v of base.visits(old)) {
          const set = stopSet(v.stopId);
          set.delete(old);
        }
      }
      for (const i of delta.upserts) {
        this.instances.set(i.id, i);
        if (i.routeId !== null) routeList(i.routeId).push(i);
        for (const v of this.visits(i)) stopSet(v.stopId).add(i);
      }
      // Empty ones only now: a list or set dropped earlier would be copied again, detached.
      for (const id of copiedRoutes) if (this.#instancesByRoute.get(id)?.length === 0) this.#instancesByRoute.delete(id);
      for (const id of copiedStops) if (this.#instancesByStop.get(id)?.size === 0) this.#instancesByStop.delete(id);
      return;
    }
    this.instances = new Map(s.instances.map((i) => [i.id, i]));
    this.#instancesByRoute = new Map();
    this.#instancesByStop = new Map();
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

  /** An Office operator (not imported), which has catalog versions (server#253). */
  isOfficeOperator(operatorId: string): boolean {
    const o = this.operators.get(operatorId);
    return o !== undefined && o.imported !== true;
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
    const from = anyOrderStart(i.plannedStops) ?? i.plannedStops.length;
    return i.plannedStops.map((p, n) => ({
      sequence: p.sequence,
      stopId: p.stopId,
      arrivalOffsetS: null,
      departureOffsetS: null,
      plannedArrival: p.plannedArrival,
      plannedDeparture: p.plannedDeparture,
      ...(n >= from ? { anyOrder: true as const } : {}),
    }));
  }
}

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
