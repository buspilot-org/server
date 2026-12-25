/**
 * Who may see what in the live API. Mirrors the database's row-level
 * security exactly, so the live API never shows more than Supabase would:
 *
 * - canSeeOperator     = private.can_see_operator(operator_id)
 * - routeAccess        = private.route_access(route_id)
 * - tripAccess         = private.trip_instance_access(trip_instance_id)
 * - stopAccess         = private.stop_access(stop_id)
 * - stopLocationVisible = a row in public.stop_location
 *                         (stop_access ≥ 2 or private.follows_stop)
 *
 * (migrations 20261123111629_row_level_security.sql,
 * 20261126100300_trip_access.sql, 20261126100400_rider_app.sql,
 * 20261213100000_archive_pattern.sql: an archived pattern is for staff only
 * and serves no stop). The parity
 * test (test/db/live-parity.test.ts) compares these with the SQL functions
 * for the seed and fixtures; change both together.
 *
 * `uid` is the signed-in user (auth.uid()), or null for a visitor (anon).
 *
 * Imported operators' stops, patterns and trips are looked up in the
 * timetable file (`imported`, server#173); their routes are in the snapshot.
 * Imported patterns are never archived (imports delete patterns), so the
 * file has no archived flag.
 */
import type { RiderReach } from '../core/check.ts';
import type { ImportedScope } from '../timetables/directory.ts';
import type { Level, LiveInstanceRow, LiveSnapshot, StaffRole, Visibility } from './types.ts';

const DAY_MS = 24 * 3600 * 1000;

function utcDate(t: Date): string {
  return t.toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  return utcDate(new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS));
}

/**
 * Parts of the index a change can leave as they are (server#283): a new
 * index built with `base` reuses the base's groups that are not in
 * `changed`. Timetable changes rebuild everything.
 */
export type AccessGroup = 'people' | 'instances' | 'follows';

interface TimetableGroup {
  routes: Map<string, { operatorId: string; active: boolean; visibility: Visibility }>;
  stopOperator: Map<string, string>;
  patternRoute: Map<string, string>;
  archived: Set<string>;
  tripVehicle: Map<string, string | null>;
  publicOperators: Set<string>;
  stopRoutes: Map<string, Set<string>>;
}

interface PeopleGroup {
  staff: Map<string, Map<string, StaffRole>>;
  bus: Set<string>;
  drives: Map<string, Set<string>>;
  member: Map<string, Set<string>>;
  memberOf: Map<string, Set<string>>;
  audienceRoutes: Map<string, { audienceId: string; canSeeMap: boolean }[]>;
  tripAudiences: Map<string, { audienceId: string; canSeeMap: boolean }[]>;
  audienceRouteIds: Map<string, string[]>;
  audienceTrips: Map<string, string[]>;
}

interface InstancesGroup {
  instances: Map<string, LiveInstanceRow>;
  stopPlanned: Map<string, LiveInstanceRow[]>;
}

interface FollowsGroup {
  subs: Map<string, LiveSnapshot['subscriptions']>;
  followed: Map<string, Set<string>>;
  /** deviceId → ids of its paused follows (server#260) */
  paused: Map<string, string[]>;
}

function timetableGroup(s: LiveSnapshot): TimetableGroup {
  const defaults = new Map(s.operators.map((o) => [o.id, o.defaultVisibility]));
  const routes = new Map(s.routes.map((r) => [r.id, {
    operatorId: r.operatorId,
    active: r.active,
    visibility: r.visibility ?? defaults.get(r.operatorId) ?? 'invited_eta',
  }]));
  const patternRoute = new Map(s.patterns.map((p) => [p.id, p.routeId]));
  const archived = new Set(s.patterns.filter((p) => p.archived).map((p) => p.id));
  const publicOperators = new Set<string>();
  for (const r of routes.values()) {
    if (r.active && r.visibility === 'public') publicOperators.add(r.operatorId);
  }
  const stopRoutes = new Map<string, Set<string>>();
  for (const ps of s.patternStops) {
    if (archived.has(ps.patternId)) continue;
    const routeId = patternRoute.get(ps.patternId);
    if (routeId === undefined) continue;
    let set = stopRoutes.get(ps.stopId);
    if (!set) stopRoutes.set(ps.stopId, set = new Set<string>());
    set.add(routeId);
  }
  return {
    routes,
    stopOperator: new Map(s.stops.map((st) => [st.id, st.operatorId])),
    patternRoute,
    archived,
    tripVehicle: new Map(s.trips.map((t) => [t.id, t.vehicleId])),
    publicOperators,
    stopRoutes,
  };
}

function peopleGroup(s: LiveSnapshot): PeopleGroup {
  const g: PeopleGroup = {
    staff: new Map(), bus: new Set(), drives: new Map(), member: new Map(), memberOf: new Map(),
    audienceRoutes: new Map(), tripAudiences: new Map(), audienceRouteIds: new Map(), audienceTrips: new Map(),
  };
  for (const r of s.staffRoles) {
    let m = g.staff.get(r.userId);
    if (!m) g.staff.set(r.userId, m = new Map<string, StaffRole>());
    m.set(r.operatorId, r.role);
    if (r.bus) g.bus.add(r.userId);
  }
  for (const d of s.driverVehicles) {
    let m = g.drives.get(d.userId);
    if (!m) g.drives.set(d.userId, m = new Set<string>());
    m.add(`${d.operatorId}:${d.vehicleId}`);
  }
  for (const m of s.memberships) {
    let set = g.member.get(m.deviceId);
    if (!set) g.member.set(m.deviceId, set = new Set<string>());
    set.add(m.audienceId);
    let ops = g.memberOf.get(m.deviceId);
    if (!ops) g.memberOf.set(m.deviceId, ops = new Set<string>());
    ops.add(m.operatorId);
  }
  for (const ar of s.audienceRoutes) {
    push(g.audienceRoutes, ar.routeId, { audienceId: ar.audienceId, canSeeMap: ar.canSeeMap });
    push(g.audienceRouteIds, ar.audienceId, ar.routeId);
  }
  for (const ta of s.tripAudiences) {
    push(g.tripAudiences, ta.tripInstanceId, { audienceId: ta.audienceId, canSeeMap: ta.canSeeMap });
    push(g.audienceTrips, ta.audienceId, `${ta.tripInstanceId}:${ta.canSeeMap ? 'map' : 'eta'}`);
  }
  return g;
}

function instancesGroup(s: LiveSnapshot, stopOperator: Map<string, string>): InstancesGroup {
  const stopPlanned = new Map<string, LiveInstanceRow[]>();
  for (const i of s.instances) {
    for (const p of i.plannedStops) {
      if (stopOperator.get(p.stopId) === i.operatorId) push(stopPlanned, p.stopId, i);
    }
  }
  return { instances: new Map(s.instances.map((i) => [i.id, i])), stopPlanned };
}

/** instancesGroup for a few changed instances: copies the outer maps, and a stop's list once when first changed. */
function patchInstances(
  base: InstancesGroup, delta: { upserts: readonly LiveInstanceRow[]; removed: readonly string[] }, stopOperator: Map<string, string>,
): InstancesGroup {
  const instances = new Map(base.instances);
  const stopPlanned = new Map(base.stopPlanned);
  const copied = new Set<string>();
  const list = (stopId: string): LiveInstanceRow[] => {
    if (!copied.has(stopId)) {
      copied.add(stopId);
      stopPlanned.set(stopId, [...(stopPlanned.get(stopId) ?? [])]);
    }
    return stopPlanned.get(stopId) ?? [];
  };
  for (const id of [...delta.removed, ...delta.upserts.map((u) => u.id)]) {
    const old = instances.get(id);
    if (!old) continue;
    instances.delete(id);
    for (const p of old.plannedStops) {
      const l = list(p.stopId);
      const at = l.indexOf(old);
      if (at !== -1) l.splice(at, 1);
    }
  }
  for (const i of delta.upserts) {
    instances.set(i.id, i);
    for (const p of i.plannedStops) {
      if (stopOperator.get(p.stopId) === i.operatorId) list(p.stopId).push(i);
    }
  }
  // Empty ones only now: one dropped earlier would be copied again, detached.
  for (const id of copied) if (stopPlanned.get(id)?.length === 0) stopPlanned.delete(id);
  return { instances, stopPlanned };
}

function followsGroup(s: LiveSnapshot): FollowsGroup {
  const subs = new Map<string, LiveSnapshot['subscriptions']>();
  for (const sub of s.subscriptions) push(subs, sub.deviceId, sub);
  const followed = new Map<string, Set<string>>();
  for (const f of s.followedStops) {
    let set = followed.get(f.deviceId);
    if (!set) followed.set(f.deviceId, set = new Set<string>());
    set.add(`${f.operatorId}:${f.stopId}`);
  }
  const paused = new Map<string, string[]>();
  for (const f of s.pausedFollows ?? []) push(paused, f.deviceId, f.id);
  return { subs, followed, paused };
}

export class AccessIndex {
  readonly #t: TimetableGroup;
  readonly #p: PeopleGroup;
  readonly #i: InstancesGroup;
  readonly #f: FollowsGroup;
  readonly #routes: TimetableGroup['routes'];
  readonly #stopOperator: Map<string, string>;
  readonly #patternRoute: Map<string, string>;
  readonly #archived: Set<string>;
  readonly #tripVehicle: Map<string, string | null>;
  readonly #instances: Map<string, LiveInstanceRow>;
  /** userId → operatorId → role */
  readonly #staff: Map<string, Map<string, StaffRole>>;
  /** Bus screens' accounts (server#269): staff_role "driver" rows, but never private.is_staff. */
  readonly #bus: Set<string>;
  /** userId → "operatorId:vehicleId" */
  readonly #drives: Map<string, Set<string>>;
  /** deviceId → audience IDs (active memberships) */
  readonly #member: Map<string, Set<string>>;
  /** deviceId → operator IDs of its active memberships */
  readonly #memberOf: Map<string, Set<string>>;
  /** Operators with an active public route (anyone may see them). */
  readonly #publicOperators: Set<string>;
  readonly #audienceRoutes: PeopleGroup['audienceRoutes'];
  readonly #tripAudiences: PeopleGroup['tripAudiences'];
  /** audienceId → "routeId" of its audience routes, and "tripInstanceId:map|eta" of its trip_instance_audience rows (viewerKeys) */
  readonly #audienceRouteIds: Map<string, string[]>;
  readonly #audienceTrips: Map<string, string[]>;
  /** stopId → route IDs of patterns in use serving it */
  readonly #stopRoutes: Map<string, Set<string>>;
  /** stopId → trip instances with a planned stop there (same operator) */
  readonly #stopPlanned: Map<string, LiveInstanceRow[]>;
  readonly #subs: FollowsGroup['subs'];
  /** deviceId → "operatorId:stopId" of the first two logged followed stops */
  readonly #followed: Map<string, Set<string>>;
  readonly #paused: Map<string, string[]>;
  readonly #imported: ImportedScope | null;

  /**
   * `base`: an index of the same timetables and imported scope; its groups
   * not named in `changed` are reused as they are (server#283).
   */
  constructor(
    s: LiveSnapshot, imported: ImportedScope | null = null, base?: AccessIndex, changed?: ReadonlySet<AccessGroup>,
    delta?: { upserts: readonly LiveInstanceRow[]; removed: readonly string[] },
  ) {
    this.#imported = imported;
    const keep = (g: AccessGroup): boolean => base !== undefined && changed !== undefined && !changed.has(g);
    this.#t = base ? base.#t : timetableGroup(s);
    this.#p = keep('people') && base ? base.#p : peopleGroup(s);
    this.#i = keep('instances') && base ? base.#i
      : base && changed && delta ? patchInstances(base.#i, delta, this.#t.stopOperator)
        : instancesGroup(s, this.#t.stopOperator);
    this.#f = keep('follows') && base ? base.#f : followsGroup(s);
    ({
      routes: this.#routes, stopOperator: this.#stopOperator, patternRoute: this.#patternRoute, archived: this.#archived,
      tripVehicle: this.#tripVehicle, publicOperators: this.#publicOperators, stopRoutes: this.#stopRoutes,
    } = this.#t);
    ({
      staff: this.#staff, bus: this.#bus, drives: this.#drives, member: this.#member, memberOf: this.#memberOf,
      audienceRoutes: this.#audienceRoutes, tripAudiences: this.#tripAudiences,
      audienceRouteIds: this.#audienceRouteIds, audienceTrips: this.#audienceTrips,
    } = this.#p);
    ({ instances: this.#instances, stopPlanned: this.#stopPlanned } = this.#i);
    ({ subs: this.#subs, followed: this.#followed, paused: this.#paused } = this.#f);
  }

  #stopOperatorOf(stopId: string): string | undefined {
    return this.#stopOperator.get(stopId) ?? this.#imported?.stop(stopId)?.operatorId;
  }

  #patternRouteOf(patternId: string): string | undefined {
    return this.#patternRoute.get(patternId) ?? this.#imported?.patternRoute(patternId);
  }

  /** Routes of patterns in use serving the stop. */
  #routesAt(stopId: string): ReadonlySet<string> {
    const own = this.#stopRoutes.get(stopId);
    if (own) return own;
    return this.#imported ? new Set(this.#imported.stopRoutes(stopId)) : EMPTY;
  }

  /** Routes serving the stop that the viewer may see. */
  visibleRoutesAt(uid: string | null, stopId: string): string[] {
    return [...this.#routesAt(stopId)].filter((id) => this.routeAccess(uid, id) >= 1);
  }

  #role(uid: string | null, operatorId: string): StaffRole | undefined {
    return uid === null ? undefined : this.#staff.get(uid)?.get(operatorId);
  }

  /** private.is_staff: false for a bus screen's account. */
  isStaff(uid: string | null, operatorId: string): boolean {
    return uid !== null && this.#role(uid, operatorId) !== undefined && !this.#bus.has(uid);
  }

  /**
   * A staff_role row, bus screens' accounts included: the staff check that
   * route_access and trip_instance_access write out
   * (20270118100000_trip_access_speed.sql), so a bus screen reads its bus's
   * trips (20270126100000_bus_screen.sql).
   */
  hasStaffRow(uid: string | null, operatorId: string): boolean {
    return this.#role(uid, operatorId) !== undefined;
  }

  canEdit(uid: string | null, operatorId: string): boolean {
    const r = this.#role(uid, operatorId);
    return r === 'owner' || r === 'editor';
  }

  /** private.staff_trip_access (false for a bus screen's account: has_role) */
  staffTripAccess(uid: string | null, operatorId: string, vehicleId: string | null, tripId: string | null): boolean {
    if (uid === null || this.#bus.has(uid)) return false;
    if (this.canEdit(uid, operatorId)) return true;
    if (this.#role(uid, operatorId) !== 'driver') return false;
    return this.#drivesOrNone(uid, operatorId, vehicleId, tripId);
  }

  /** private.drives_vehicle for the trip's vehicle, or true if it has none (imported trips have none). */
  #drivesOrNone(uid: string, operatorId: string, vehicleId: string | null, tripId: string | null): boolean {
    const v = vehicleId ?? (tripId === null ? null : this.#tripVehicle.get(tripId) ?? null);
    return v === null || (this.#drives.get(uid)?.has(`${operatorId}:${v}`) ?? false);
  }

  /** A bus screen's account for this vehicle (server#286: `shift:` topics). */
  isBusOf(uid: string | null, operatorId: string, vehicleId: string): boolean {
    return uid !== null && this.#bus.has(uid) && (this.#drives.get(uid)?.has(`${operatorId}:${vehicleId}`) ?? false);
  }

  /** private.can_see_operator: staff, an active public route, or an active membership. */
  canSeeOperator(uid: string | null, operatorId: string): boolean {
    if (this.#publicOperators.has(operatorId)) return true;
    if (uid === null) return false;
    return this.isStaff(uid, operatorId) || (this.#memberOf.get(uid)?.has(operatorId) ?? false);
  }

  /** private.route_access */
  routeAccess(uid: string | null, routeId: string): Level {
    const r = this.#routes.get(routeId);
    if (!r) return 0;
    if (uid !== null && this.hasStaffRow(uid, r.operatorId)) return 3;
    if (!r.active) return 0;
    if (r.visibility === 'public') return 2;
    if (uid === null) return 0;
    const audiences = this.#member.get(uid);
    if (!audiences) return 0;
    let found = false;
    let map = false;
    for (const ar of this.#audienceRoutes.get(routeId) ?? []) {
      if (!audiences.has(ar.audienceId)) continue;
      found = true;
      map ||= ar.canSeeMap;
    }
    if (!found) return 0;
    return map && r.visibility === 'invited_map' ? 2 : 1;
  }

  /**
   * What a route shows its riders, whoever they are (the public API,
   * server#453): undefined for one that is unknown or not in use. `map`: it
   * is public, or invited_map with at least one audience that may see the
   * map. Never from anybody's membership or staff role.
   */
  routeForRiders(routeId: string): { operatorId: string; visibility: Visibility; map: boolean } | undefined {
    const r = this.#routes.get(routeId);
    if (!r?.active) return undefined;
    const map = r.visibility === 'public'
      || (r.visibility === 'invited_map' && (this.#audienceRoutes.get(routeId) ?? []).some((ar) => ar.canSeeMap));
    return { operatorId: r.operatorId, visibility: r.visibility, map };
  }

  /** The pattern is in use on this route: its riders see the stops (archived: staff only). */
  patternOnRoute(patternId: string, routeId: string): boolean {
    return this.#patternRouteOf(patternId) === routeId && !this.#archived.has(patternId);
  }

  /** private.pattern_access (archived: staff only) */
  patternAccess(uid: string | null, patternId: string): Level {
    const routeId = this.#patternRouteOf(patternId);
    if (routeId === undefined) return 0;
    const level = this.routeAccess(uid, routeId);
    return this.#archived.has(patternId) && level < 3 ? 0 : level;
  }

  /** private.trip_instance_access */
  tripAccess(uid: string | null, instanceId: string, now: Date): Level {
    const ti = this.#instances.get(instanceId);
    if (!ti) return 0;
    if (uid !== null && this.hasStaffRow(uid, ti.operatorId)) {
      // A bus screen: its own bus's trips with the map, never as staff
      // (20270126100000_bus_screen.sql).
      if (this.#bus.has(uid)) return this.#drivesOrNone(uid, ti.operatorId, ti.vehicleId, ti.tripId) ? 2 : 0;
      return this.staffTripAccess(uid, ti.operatorId, ti.vehicleId, ti.tripId) ? 3 : 0;
    }
    if (ti.visibleUntil !== null && ti.visibleUntil <= now) return 0;
    let level: Level = ti.routeId === null ? 0 : this.routeAccess(uid, ti.routeId);
    if (ti.kind === 'live' && uid !== null) {
      const etaOnly = ti.routeId !== null && this.#routes.get(ti.routeId)?.visibility === 'invited_eta';
      const audiences = this.#member.get(uid);
      let found = false;
      let map = false;
      for (const ta of this.#tripAudiences.get(instanceId) ?? []) {
        if (!audiences?.has(ta.audienceId)) continue;
        found = true;
        map ||= ta.canSeeMap;
      }
      if (found) level = Math.max(level, map && !etaOnly ? 2 : 1) as Level;
    }
    return level;
  }

  /**
   * private.stop_access (the live-trip part uses the database's current_date, which is UTC on Supabase).
   * `follows` false leaves out the audience-follow branch: route views, shared
   * by audience, never read the viewer's follows (server#311). The result is
   * never higher than with follows, so such a view shows no more than RLS.
   */
  stopAccess(uid: string | null, stopId: string, now: Date, follows = true): Level {
    const operatorId = this.#stopOperatorOf(stopId);
    if (operatorId === undefined) return 0;
    if (this.isStaff(uid, operatorId)) return 3;
    let level: Level = 0;
    for (const routeId of this.#routesAt(stopId)) {
      level = Math.max(level, this.routeAccess(uid, routeId)) as Level;
    }
    const yesterday = addDays(utcDate(now), -1);
    const dayAgo = now.getTime() - DAY_MS;
    for (const ti of this.#stopPlanned.get(stopId) ?? []) {
      if (ti.visibleUntil !== null && ti.visibleUntil <= now) continue;
      const current = ti.status === 'active'
        || (ti.status === 'planned' && ti.serviceDate >= yesterday)
        || (ti.endedAt !== null && ti.endedAt.getTime() > dayAgo);
      if (!current) continue;
      level = Math.max(level, this.tripAccess(uid, ti.id, now)) as Level;
    }
    // Followed for an audience the device is a member of, while a trip of
    // the audience plans the stop (server#122): arrival times, also between
    // trips.
    if (follows && level < 1 && uid !== null) {
      const audiences = this.#member.get(uid);
      if (audiences && (this.#subs.get(uid) ?? []).some((s) =>
        s.scope === 'audience' && s.stopId === stopId && s.audienceUsesStop && s.audienceId !== null && audiences.has(s.audienceId))) {
        level = 1;
      }
    }
    return level;
  }

  /** private.follows_stop */
  followsStop(uid: string | null, stopId: string, now: Date): boolean {
    if (uid === null) return false;
    const operatorId = this.#stopOperatorOf(stopId);
    if (operatorId === undefined || !this.#followed.get(uid)?.has(`${operatorId}:${stopId}`)) return false;
    return (this.#subs.get(uid) ?? []).some((s) => {
      if (s.stopId !== stopId) return false;
      switch (s.scope) {
        case 'stop': return this.stopAccess(uid, stopId, now) >= 1;
        case 'routes': return s.routeIds.some((r) => this.routeAccess(uid, r) >= 1);
        case 'trip': return s.tripPatternId !== null && this.patternAccess(uid, s.tripPatternId) >= 1;
        case 'live_trip': return s.tripInstanceId !== null && this.tripAccess(uid, s.tripInstanceId, now) >= 1;
        case 'audience': return this.stopAccess(uid, stopId, now) >= 1;
      }
    });
  }

  /**
   * How many riders a trip reaches (system check, server#31): counts only.
   * Mirrors tripAccess for riders: a public active route, audiences of the
   * active route, and a live trip's own audiences (until visible_until).
   */
  riderReach(
    instanceId: string, routeId: string | null, tripId: string | null, kind: 'scheduled' | 'live', visibleUntil: Date | null, now: Date,
  ): RiderReach {
    const route = routeId === null ? undefined : this.#routes.get(routeId);
    const routeActive = route?.active ?? false;
    const audiences = new Set<string>();
    if (route && routeActive && routeId !== null) for (const ar of this.#audienceRoutes.get(routeId) ?? []) audiences.add(ar.audienceId);
    if (kind === 'live') for (const ta of this.#tripAudiences.get(instanceId) ?? []) audiences.add(ta.audienceId);
    let members = 0;
    if (audiences.size > 0) {
      for (const set of this.#member.values()) {
        for (const a of set) {
          if (audiences.has(a)) { members++; break; }
        }
      }
    }
    let followers = 0;
    // Follows of the trip: its live trip, its trip, a stop its route serves
    // (scope stop, or routes including its route) when the device can see
    // the route, or one of its audiences (scope audience) while a member,
    // at a stop the trip plans or its route serves. Schedules are not looked
    // at.
    const follows = (deviceId: string, s: LiveSnapshot['subscriptions'][number]): boolean => {
      switch (s.scope) {
        case 'live_trip': return s.tripInstanceId === instanceId;
        case 'audience':
          return kind === 'live' && s.audienceId !== null
            && (this.#tripAudiences.get(instanceId) ?? []).some((ta) => ta.audienceId === s.audienceId)
            && (this.#member.get(deviceId)?.has(s.audienceId) ?? false)
            && ((this.#stopPlanned.get(s.stopId) ?? []).some((i) => i.id === instanceId)
              || (routeId !== null && (this.#stopRoutes.get(s.stopId)?.has(routeId) ?? false)));
        case 'trip': return tripId !== null && s.tripId === tripId;
        case 'routes':
        case 'stop':
          return routeId !== null
            && (s.scope === 'stop' || s.routeIds.includes(routeId))
            // Office trips only (imported operators have none): the snapshot's stops are enough, no file queries per follow.
            && (this.#stopRoutes.get(s.stopId)?.has(routeId) ?? false)
            && this.routeAccess(deviceId, routeId) >= 1;
      }
    };
    for (const [deviceId, subs] of this.#subs) {
      if (subs.some((s) => follows(deviceId, s))) followers++;
    }
    return {
      routeActive,
      public: routeActive && route?.visibility === 'public',
      audiences: audiences.size,
      members,
      followers,
      hidden: visibleUntil !== null && visibleUntil <= now,
    };
  }

  /**
   * What decides one viewer's own access, audience trips and follows, as
   * canonical strings (the `me` topic of the topic stream compares their
   * hashes, server#253):
   * - access: staff roles, driver vehicles, active memberships and the level
   *   of each route of the viewer's audiences (so a route's visibility or
   *   active flag counts too);
   * - trips: the trip_instance_audience rows of the viewer's audiences (a
   *   tour for their group, with or without map);
   * - follows: the viewer's subscriptions and followed stops as loaded (the
   *   follows that decide stop access and locations, see LiveSnapshot), and
   *   which of the viewer's follows are paused (server#260).
   * Work in the size of the viewer's own rows, never in all viewers.
   * Operator-wide changes everybody sees alike (a route made public, a new
   * stop) are catalog changes (catalog versions), not counted here.
   */
  viewerKeys(uid: string): { access: string; trips: string; follows: string } {
    const sorted = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();
    const audiences = sorted(this.#member.get(uid) ?? []);
    const routes = sorted(audiences.flatMap((a) => this.#audienceRouteIds.get(a) ?? []))
      .map((r) => `${r}:${String(this.routeAccess(uid, r))}`);
    const access = JSON.stringify([
      sorted([...(this.#staff.get(uid) ?? new Map<string, StaffRole>())].map(([op, role]) => `${op}:${role}`)),
      sorted(this.#drives.get(uid) ?? []),
      audiences,
      sorted(this.#memberOf.get(uid) ?? []),
      routes,
    ]);
    const trips = JSON.stringify(sorted(audiences.flatMap((a) => this.#audienceTrips.get(a) ?? [])));
    const follows = JSON.stringify([
      sorted((this.#subs.get(uid) ?? []).map((sub) => JSON.stringify([
        sub.scope, sub.stopId, [...sub.routeIds].sort(), sub.tripId, sub.tripPatternId, sub.tripInstanceId, sub.audienceId, sub.audienceUsesStop,
      ]))),
      sorted(this.#followed.get(uid) ?? []),
      // Last and only when there are any: without a pause the hash stays as it was.
      ...(this.#paused.has(uid) ? [sorted(this.#paused.get(uid) ?? [])] : []),
    ]);
    return { access, trips, follows };
  }

  /**
   * Equal for two viewers only when the view of `kind` is the same for both:
   * SSE streams share one built view per key (server#250), and route
   * channels will be per key (server#306).
   *
   * - **Route views** read the viewer only through routeAccess, tripAccess,
   *   patternAccess and stopAccess / stopLocationVisible without follows
   *   (server#311), so the key is the viewer's audiences: `plain` for
   *   riders without memberships, `member:[audiences]` for members, and
   *   `uid:<uid>` for staff, bus screens and drivers (few).
   * - **Trip views** also read the viewer's follows: the key adds the stops
   *   of their audience follows that grant stop access (the audience branch
   *   of stopAccess) and the stops whose location only their follows show
   *   (stopLocationVisible): `plain:[stops]` or
   *   `member:[audiences]:[stops]:[stops]`.
   *
   * Computed with `now`; a shared view may be up to a second older (a trip
   * past its visible_until, or an ended follow, shows for that second).
   */
  viewKey(uid: string | null, now: Date, kind: 'route' | 'trip' = 'trip'): string {
    if (uid !== null && (this.#staff.has(uid) || this.#bus.has(uid) || this.#drives.has(uid))) return `uid:${uid}`;
    const audiences = uid === null ? undefined : this.#member.get(uid);
    const members = audiences && audiences.size > 0 ? JSON.stringify([...audiences].sort()) : null;
    if (kind === 'route') return members === null ? 'plain' : `member:${members}`;
    const audienceStops = new Set<string>();
    if (uid !== null && audiences) {
      for (const s of this.#subs.get(uid) ?? []) {
        if (s.scope === 'audience' && s.audienceUsesStop && s.audienceId !== null && audiences.has(s.audienceId)) audienceStops.add(s.stopId);
      }
    }
    const extra: string[] = [];
    for (const key of uid === null ? [] : this.#followed.get(uid) ?? []) {
      // `${operatorId}:${stopId}` (see followsStop).
      const stopId = key.slice(key.indexOf(':') + 1);
      if (this.followsStop(uid, stopId, now) && this.stopAccess(uid, stopId, now) < 2) extra.push(stopId);
    }
    const follows = JSON.stringify(extra.sort());
    if (members === null) return `plain:${follows}`;
    return `member:${members}:${JSON.stringify([...audienceStops].sort())}:${follows}`;
  }

  /**
   * A row in public.stop_location for this user. `follows` false: only by
   * access level, not by a follow (route views, server#311; the follower
   * gets the location from the `me` topic, followedStopIds).
   */
  stopLocationVisible(uid: string | null, stopId: string, now: Date, follows = true): boolean {
    return this.stopAccess(uid, stopId, now, follows) >= 2 || (follows && this.followsStop(uid, stopId, now));
  }

  /**
   * The stops whose location this user sees because they follow them
   * (private.follows_stop), by id: the `me` topic sends their locations
   * (server#311). In the size of the viewer's own rows.
   */
  followedStopIds(uid: string, now: Date): string[] {
    const ids: string[] = [];
    for (const key of this.#followed.get(uid) ?? []) {
      // `${operatorId}:${stopId}` (see followsStop).
      const stopId = key.slice(key.indexOf(':') + 1);
      if (this.followsStop(uid, stopId, now)) ids.push(stopId);
    }
    return [...new Set(ids)].sort();
  }
}

const EMPTY: ReadonlySet<string> = new Set();

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
