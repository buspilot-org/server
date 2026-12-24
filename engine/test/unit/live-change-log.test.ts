/**
 * The change log's side of the live API (server#283): directories built per
 * change (live/directory.ts, live/access.ts with `base`, `changed`, `delta`)
 * must answer exactly like ones built from scratch, and the replica
 * (live/replica.ts) must turn row changes into the same parts a read gives.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { AccessGroup } from '../../src/live/access.ts';
import { Directory } from '../../src/live/directory.ts';
import type { Change } from '../../src/live/hub.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { silentLogger } from '../../src/log.ts';
import { systemClock } from '../../src/core/engine.ts';
import { LiveReplica } from '../../src/live/replica.ts';
import type { LiveInstanceRow, LiveSnapshot } from '../../src/live/types.ts';

const NOW = new Date('2026-11-27T01:00:00Z');
const OP = 'op';
const UIDS = [null, 'member', 'map-member', 'tourist', 'editor', 'driver', 'nobody'];

function instance(over: Partial<LiveInstanceRow> & { id: string }): LiveInstanceRow {
  return {
    operatorId: OP, kind: 'scheduled', tripId: null, patternId: null, routeId: null, serviceDate: '2026-11-27', status: 'planned',
    vehicleId: null, visibleUntil: null, title: null, plannedStart: null, startedAt: null, endedAt: null, offRouteSince: null, stopEvents: [], plannedStops: [],
    ...over,
  };
}

function snapshot(over: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return {
    loadedAt: NOW,
    catalogVersions: [],
    operators: [{ id: OP, slug: 'op', name: { en: 'Op' }, timezone: 'Asia/Tokyo', defaultVisibility: 'invited_eta' }],
    routes: [
      { id: 'r-eta', operatorId: OP, slug: 'r-eta', name: { en: 'eta' }, shortName: null, color: null, textColor: null, visibility: null, active: true },
      { id: 'r-map', operatorId: OP, slug: 'r-map', name: { en: 'map' }, shortName: null, color: null, textColor: null, visibility: 'invited_map', active: true },
      { id: 'r-pub', operatorId: OP, slug: 'r-pub', name: { en: 'pub' }, shortName: null, color: null, textColor: null, visibility: 'public', active: true },
    ],
    stops: ['s1', 's2', 's3', 's4', 's-tour'].map((id) => ({ id, operatorId: OP, slug: id, name: { en: id }, lon: 135, lat: 34 })),
    patterns: [
      { id: 'p-eta', operatorId: OP, routeId: 'r-eta' },
      { id: 'p-map', operatorId: OP, routeId: 'r-map' },
      { id: 'p-pub', operatorId: OP, routeId: 'r-pub' },
    ],
    patternStops: [
      { patternId: 'p-eta', sequence: 1, stopId: 's1', arrivalOffsetS: 0, departureOffsetS: 0 },
      { patternId: 'p-eta', sequence: 2, stopId: 's2', arrivalOffsetS: 60, departureOffsetS: 60 },
      { patternId: 'p-map', sequence: 1, stopId: 's2', arrivalOffsetS: 0, departureOffsetS: 0 },
      { patternId: 'p-pub', sequence: 1, stopId: 's4', arrivalOffsetS: 0, departureOffsetS: 0 },
    ],
    trips: [{ id: 't-eta', patternId: 'p-eta', startTimeS: 0, headsign: null, vehicleId: 'bus-1' }],
    instances: [
      instance({ id: 'ti-eta', tripId: 't-eta', patternId: 'p-eta', routeId: 'r-eta' }),
      instance({ id: 'ti-pub', patternId: 'p-pub', routeId: 'r-pub' }),
      instance({ id: 'live-tour', kind: 'live', status: 'active', plannedStops: [{ sequence: 1, stopId: 's-tour', plannedArrival: null, plannedDeparture: null }] }),
      instance({ id: 'live-on-eta', kind: 'live', routeId: 'r-eta', status: 'active' }),
    ],
    staffRoles: [{ operatorId: OP, userId: 'editor', role: 'editor' }, { operatorId: OP, userId: 'driver', role: 'driver' }],
    driverVehicles: [{ operatorId: OP, userId: 'driver', vehicleId: 'bus-1' }],
    memberships: [
      { deviceId: 'member', audienceId: 'a-eta', operatorId: OP },
      { deviceId: 'map-member', audienceId: 'a-map', operatorId: OP },
      { deviceId: 'tourist', audienceId: 'a-tour', operatorId: OP },
    ],
    audienceRoutes: [
      { audienceId: 'a-eta', routeId: 'r-eta', canSeeMap: true },
      { audienceId: 'a-map', routeId: 'r-map', canSeeMap: true },
    ],
    tripAudiences: [{ tripInstanceId: 'live-tour', audienceId: 'a-tour', canSeeMap: true }],
    subscriptions: [
      { deviceId: 'member', stopId: 's1', scope: 'stop' as const, routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null, audienceId: null, audienceUsesStop: false },
    ],
    followedStops: [{ deviceId: 'member', operatorId: OP, stopId: 's1' }],
    routeSlugHistory: [], stopSlugHistory: [], operatorSlugHistory: [],
    printSheets: [], importedOperatorIds: [], publicCodes: [],
    ...over,
  };
}

const ids = (xs: Iterable<LiveInstanceRow>): string[] => [...xs].map((i) => i.id).sort();

/** Everything a request can ask a directory, in a comparable form. */
function answers(dir: Directory, s: LiveSnapshot): unknown {
  const stops = s.stops.map((st) => st.id);
  const instances = [...new Set([...dir.instances.keys(), ...s.instances.map((i) => i.id)])].sort();
  return {
    instances: [...dir.instances.keys()].sort(),
    byRoute: s.routes.map((r) => [r.id, ids(dir.instancesOfRoute(r.id))]),
    byStop: stops.map((st) => [st, ids(dir.instancesAtStop(st))]),
    access: UIDS.map((uid) => ({
      uid,
      routes: s.routes.map((r) => dir.access.routeAccess(uid, r.id)),
      trips: instances.map((id) => dir.access.tripAccess(uid, id, NOW)),
      stops: stops.map((st) => [dir.access.stopAccess(uid, st, NOW), dir.access.stopLocationVisible(uid, st, NOW), dir.access.followsStop(uid, st, NOW)]),
      key: dir.access.viewKey(uid, NOW),
      viewer: uid === null ? null : dir.access.viewerKeys(uid),
    })),
  };
}

function derived(base: Directory, s: LiveSnapshot, changed: AccessGroup[], delta?: { upserts: LiveInstanceRow[]; removed: string[] }): Directory {
  return new Directory(s, null, base, new Set(changed), delta);
}

describe('change log: directories built per change', () => {
  it('a trip instance delta answers like a directory built from scratch, and leaves the old one as it was', () => {
    const s0 = snapshot();
    const base = new Directory(s0);
    const before = answers(base, s0);
    const moved = instance({ id: 'ti-pub', patternId: 'p-eta', routeId: 'r-eta', status: 'active' });
    const added = instance({
      id: 'live-new', kind: 'live', status: 'active',
      plannedStops: [{ sequence: 1, stopId: 's2', plannedArrival: null, plannedDeparture: null }, { sequence: 2, stopId: 's-tour', plannedArrival: null, plannedDeparture: null }],
    });
    const events = instance({ id: 'ti-eta', tripId: 't-eta', patternId: 'p-eta', routeId: 'r-eta', stopEvents: [{ sequence: 1, state: 'departed', eta: null, arrivedAt: null, departedAt: NOW, passedAt: null }] });
    const s1 = snapshot({ instances: [events, moved, instance({ id: 'live-on-eta', kind: 'live', routeId: 'r-eta', status: 'active' }), added] });
    const dir = derived(base, s1, ['instances'], { upserts: [moved, added, events], removed: ['live-tour'] });
    assert.deepEqual(answers(dir, s1), answers(new Directory(s1), s1));
    assert.deepEqual(answers(base, s0), before, 'the base directory is unchanged');
    assert.equal(dir.instances.get('ti-eta'), events);
  });

  it('an access change answers like a directory built from scratch', () => {
    const s0 = snapshot();
    const base = new Directory(s0);
    const s1 = snapshot({
      memberships: [{ deviceId: 'member', audienceId: 'a-map', operatorId: OP }],
      staffRoles: [{ operatorId: OP, userId: 'driver', role: 'editor' }],
      driverVehicles: [],
      tripAudiences: [{ tripInstanceId: 'live-on-eta', audienceId: 'a-map', canSeeMap: false }],
    });
    assert.deepEqual(answers(derived(base, s1, ['people']), s1), answers(new Directory(s1), s1));
  });

  it('a follows change answers like a directory built from scratch', () => {
    const s0 = snapshot();
    const base = new Directory(s0);
    const s1 = snapshot({
      subscriptions: [
        { deviceId: 'tourist', stopId: 's2', scope: 'stop' as const, routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null, audienceId: null, audienceUsesStop: false },
      ],
      followedStops: [{ deviceId: 'tourist', operatorId: OP, stopId: 's2' }],
    });
    assert.deepEqual(answers(derived(base, s1, ['follows']), s1), answers(new Directory(s1), s1));
  });
});

interface Applied { loaded: Partial<LiveSnapshot>; opts: { changed?: ReadonlySet<AccessGroup>; delta?: { upserts: readonly LiveInstanceRow[]; removed: readonly string[] } }; change: Change }

function replica(): { r: LiveReplica; applied: Applied[] } {
  const applied: Applied[] = [];
  const hub = {
    applyChangeLog: (loaded: Partial<LiveSnapshot>, opts: Applied['opts'], change: Change) => { applied.push({ loaded, opts, change }); },
    snapshot: null,
  } as unknown as LiveHub;
  // No database: these cases never read (no instance enters from outside the window, no follows).
  const sql = (() => { throw new Error('no reads expected'); }) as never;
  const r = new LiveReplica({ sql, hub, log: { info: () => undefined, warn: () => undefined, error: () => undefined } as never, resync: () => undefined, now: () => NOW });
  return { r, applied };
}

const tripRow = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'ti-1', operator_id: OP, service_date: '2026-11-27', kind: 'scheduled', trip_id: 't-1', pattern_id: 'p-1', route_id: 'r-1',
  vehicle_id: null, status: 'planned', started_by: 'schedule', progress_m: 0, progress_at: null, last_confirmed_stop_sequence: null,
  off_route_since: null, title: null, visible_until: null, started_at: null, ended_at: null, created_at: NOW, not_before: null, planned_start: null, run: 0,
  ...over,
});

describe('change log: the replica applies row changes', () => {
  it('access rows: a revoked membership and a moved staff role key', () => {
    const { r, applied } = replica();
    r.apply([
      { op: 'insert', table: 'membership', row: { id: 'm1', operator_id: OP, device_id: 'dev', audience_id: 'aud', revoked_at: null } },
      { op: 'insert', table: 'staff_role', row: { operator_id: OP, user_id: 'u1', role: 'editor' } },
    ]);
    r.apply([
      { op: 'update', table: 'membership', row: { id: 'm1', operator_id: OP, device_id: 'dev', audience_id: 'aud', revoked_at: NOW } },
      { op: 'update', table: 'staff_role', row: { operator_id: 'op2', user_id: 'u1', role: 'editor' }, old: { operator_id: OP, user_id: 'u1' } },
    ]);
    const last = applied.at(-1);
    assert.ok(last);
    assert.deepEqual(last.loaded.memberships, []);
    assert.deepEqual(last.loaded.staffRoles, [{ operatorId: 'op2', userId: 'u1', role: 'editor', bus: false }]);
    assert.deepEqual([...(last.opts.changed ?? [])], ['people']);
    assert.deepEqual(last.change, { all: true });
  });

  it('trip rows: an instance, its stop events (blank ones dropped), each change a new object', () => {
    const { r, applied } = replica();
    r.apply([{ op: 'insert', table: 'trip_instance', row: tripRow() }]);
    const first = applied.at(-1)?.opts.delta?.upserts[0];
    assert.ok(first);
    assert.equal(first.status, 'planned');
    r.apply([
      { op: 'update', table: 'trip_instance', row: tripRow({ status: 'active', vehicle_id: 'bus-1' }) },
      { op: 'insert', table: 'stop_event', row: { trip_instance_id: 'ti-1', stop_sequence: 1, state: 'departed', eta: null, arrived_at: null, departed_at: NOW, passed_at: null } },
      { op: 'insert', table: 'stop_event', row: { trip_instance_id: 'ti-1', stop_sequence: 2, state: 'upcoming', eta: NOW, arrived_at: null, departed_at: null, passed_at: null } },
    ]);
    const second = applied.at(-1);
    assert.ok(second);
    const row = second.opts.delta?.upserts[0];
    assert.ok(row);
    assert.equal(row.status, 'active');
    assert.deepEqual(row.stopEvents.map((e) => e.sequence), [1, 2]);
    assert.notEqual(row, first, 'a new object');
    assert.equal(first.status, 'planned', 'the old object is unchanged');
    assert.deepEqual(second.change, { all: false, routeIds: ['r-1'], tripIds: ['ti-1'] });
    r.apply([{ op: 'update', table: 'stop_event', row: { trip_instance_id: 'ti-1', stop_sequence: 2, state: 'upcoming', eta: null, arrived_at: null, departed_at: null, passed_at: null } }]);
    assert.deepEqual(applied.at(-1)?.opts.delta?.upserts[0]?.stopEvents.map((e) => e.sequence), [1]);
  });

  it('a long title that did not change (TOAST) keeps its value', () => {
    const { r, applied } = replica();
    r.apply([{ op: 'insert', table: 'trip_instance', row: tripRow({ kind: 'live', title: { en: 'Tour' } }) }]);
    r.apply([{ op: 'update', table: 'trip_instance', row: tripRow({ kind: 'live', title: undefined, status: 'active' }) }]);
    assert.deepEqual(applied.at(-1)?.opts.delta?.upserts[0]?.title, { en: 'Tour' });
  });

  it('a planned stop marked as "any order" is taken over (server#120)', () => {
    const { r, applied } = replica();
    const trip = tripRow({ kind: 'live', trip_id: null });
    r.apply([{ op: 'insert', table: 'trip_instance', row: trip }]);
    const row = { trip_instance_id: trip.id, stop_sequence: 1, stop_id: 's-tour', planned_arrival: null, planned_departure: null };
    r.apply([{ op: 'update', table: 'trip_instance_stop', row: { ...row, any_order: true } }]);
    assert.equal(applied.at(-1)?.opts.delta?.upserts[0]?.plannedStops[0]?.anyOrder, true);
    r.apply([{ op: 'update', table: 'trip_instance_stop', row: { ...row, any_order: false } }]);
    assert.equal(applied.at(-1)?.opts.delta?.upserts[0]?.plannedStops[0]?.anyOrder, false);
  });

  it('a planned start set, moved or removed is taken over (server#355)', () => {
    const { r, applied } = replica();
    const live = { kind: 'live', trip_id: null };
    r.apply([{ op: 'insert', table: 'trip_instance', row: tripRow(live) }]);
    assert.equal(applied.at(-1)?.opts.delta?.upserts[0]?.plannedStart, null);
    r.apply([{ op: 'update', table: 'trip_instance', row: tripRow({ ...live, planned_start: NOW }) }]);
    assert.deepEqual(applied.at(-1)?.opts.delta?.upserts[0]?.plannedStart, NOW);
    r.apply([{ op: 'update', table: 'trip_instance', row: tripRow(live) }]);
    assert.equal(applied.at(-1)?.opts.delta?.upserts[0]?.plannedStart, null);
  });

  it('an instance that leaves the window, and a deleted one, are removed', () => {
    const { r, applied } = replica();
    r.apply([
      { op: 'insert', table: 'trip_instance', row: tripRow() },
      { op: 'insert', table: 'trip_instance', row: tripRow({ id: 'ti-2' }) },
    ]);
    r.apply([
      { op: 'update', table: 'trip_instance', row: tripRow({ service_date: '2026-11-01', status: 'completed', ended_at: new Date('2026-11-01T09:00:00Z') }) },
      { op: 'delete', table: 'trip_instance', row: { id: 'ti-2' } },
    ]);
    assert.deepEqual([...(applied.at(-1)?.opts.delta?.removed ?? [])].sort(), ['ti-1', 'ti-2']);
    assert.deepEqual(applied.at(-1)?.loaded.instances, []);
  });

  it('a truncate cannot be applied (the follower reads the snapshot again)', () => {
    const { r } = replica();
    assert.throws(() => { r.apply([{ op: 'truncate', table: 'membership' }]); }, /truncated/);
  });
});

describe('live hub: change log and reloads', () => {
  it('a reload that overlapped a change-log apply keeps the change log\'s rows of its parts', async () => {
    const read: () => LiveSnapshot = () => snapshot();
    let gate: Promise<void> = Promise.resolve();
    const hub = new LiveHub({
      store: {
        loadLiveSnapshot: async () => { const s = read(); await gate; return s; },
        loadLiveInstances: () => Promise.resolve([]),
        listenLiveChanges: () => Promise.resolve(() => Promise.resolve()),
      },
      clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60, replicated: ['access', 'trips', 'follows'],
    });
    await hub.reload();
    hub.setReplicationLive(true);
    const before = hub.snapshot?.memberships.length ?? 0;
    assert.ok(before > 0);
    // A fallback reload of access reads now (all memberships) ...
    let release = (): void => {};
    gate = new Promise<void>((resolve) => { release = resolve; });
    const reload = hub.reload(['access']);
    // ... and the change log applies a newer state (all revoked) before it lands.
    hub.applyChangeLog({ memberships: [] }, { changed: new Set<AccessGroup>(['people']) }, { all: true });
    release();
    await reload;
    assert.deepEqual(hub.snapshot?.memberships, [], 'the older read did not overwrite the change log');
    assert.equal(hub.metrics.reloadsDropped, 1);
  });

  it('a follows apply does not drop a read of another part', async () => {
    let gate: Promise<void> = Promise.resolve();
    let reads = 0;
    const hub = new LiveHub({
      store: {
        loadLiveSnapshot: async () => { reads++; const s = snapshot(); await gate; return s; },
        loadLiveInstances: () => Promise.resolve([]),
        listenLiveChanges: () => Promise.resolve(() => Promise.resolve()),
      },
      clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60, replicated: ['access', 'trips', 'follows'],
    });
    await hub.reload();
    let release = (): void => {};
    gate = new Promise<void>((resolve) => { release = resolve; });
    const reload = hub.reload(['access']);
    // A follows read of the change log (down) does not drop the access read.
    hub.applyChangeLog({ subscriptions: [] }, { changed: new Set<AccessGroup>(['follows']) }, { all: true });
    release();
    await reload;
    assert.equal(hub.metrics.reloadsDropped, 0);
    assert.ok((hub.snapshot?.memberships.length ?? 0) > 0, 'the access read was applied');
    assert.ok(reads > 0);
  });

  it('the change log\'s first sync before the first load: the hub reads only the rest (server#324)', async () => {
    const asked: string[][] = [];
    const hub = new LiveHub({
      store: {
        loadLiveSnapshot: (parts) => { asked.push([...(parts ?? [])]); return Promise.resolve(snapshot()); },
        loadLiveInstances: () => Promise.resolve([]),
        listenLiveChanges: () => Promise.resolve(() => Promise.resolve()),
      },
      clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60, replicated: ['access', 'trips', 'follows'],
    });
    const s = snapshot();
    hub.applyChangeLog({
      staffRoles: s.staffRoles, driverVehicles: s.driverVehicles, memberships: s.memberships, audienceRoutes: s.audienceRoutes,
      tripAudiences: s.tripAudiences, instances: s.instances, subscriptions: s.subscriptions, followedStops: s.followedStops,
    }, { loadedParts: ['access', 'trips', 'follows'] }, { all: true });
    assert.equal(hub.loaded, false, 'no directory without the schedule');
    await hub.loadInBackground(10);
    assert.equal(hub.loaded, true);
    assert.deepEqual(asked, [['schedule'], ['versions']], 'only the parts the change log did not bring');
    assert.deepEqual(hub.partLoads('access'), 1);
    assert.deepEqual(hub.partLoads('schedule'), 1);
  });

  it('without the change log the first load reads every part once', async () => {
    const asked: string[][] = [];
    const hub = new LiveHub({
      store: {
        loadLiveSnapshot: (parts) => { asked.push([...(parts ?? [])]); return Promise.resolve(snapshot()); },
        loadLiveInstances: () => Promise.resolve([]),
        listenLiveChanges: () => Promise.resolve(() => Promise.resolve()),
      },
      clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60,
    });
    await hub.loadInBackground(10);
    assert.deepEqual(asked, [['schedule', 'access', 'trips', 'follows'], ['versions']]);
  });

  it('LISTEN before the first load: its first connect reloads nothing, a reconnect does (server#324)', async () => {
    const n = { reads: 0, timetableChanges: 0 };
    let connect = (): void => {};
    const hub = new LiveHub({
      store: {
        loadLiveSnapshot: () => { n.reads++; return Promise.resolve(snapshot()); },
        loadLiveInstances: () => Promise.resolve([]),
        listenLiveChanges: (_onChange, onConnect) => { connect = onConnect; onConnect(); return Promise.resolve(() => Promise.resolve()); },
      },
      clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60, debounceMs: 0, minReloadIntervalMs: 0,
      onTimetableChange: () => { n.timetableChanges++; },
    });
    await hub.listen({ beforeFirstLoad: true });
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual({ ...n }, { reads: 0, timetableChanges: 0 });
    await hub.loadInBackground(10);
    const afterLoad = n.reads;
    connect();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(n.reads > afterLoad, 'a reconnect reloads');
    assert.equal(n.timetableChanges, 1);
    await hub.close();
  });

  it('notifications before the first load reload nothing: the first load reads them (server#324)', async () => {
    const n = { reads: 0, timetableChanges: 0 };
    let notify: (payload: string) => void = () => undefined;
    const hub = new LiveHub({
      store: {
        loadLiveSnapshot: () => { n.reads++; return Promise.resolve(snapshot()); },
        loadLiveInstances: () => Promise.resolve([]),
        listenLiveChanges: (onChange) => { notify = onChange; return Promise.resolve(() => Promise.resolve()); },
      },
      clock: systemClock, log: silentLogger, trips: () => new Map(), staleAfterS: 60, debounceMs: 0, minReloadIntervalMs: 0,
      onTimetableChange: () => { n.timetableChanges++; },
    });
    await hub.listen({ beforeFirstLoad: true });
    notify('trip_pattern');
    notify('trip_instance:00000000-0000-4000-8000-000000000001');
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual({ ...n }, { reads: 0, timetableChanges: 0 });
    await hub.loadInBackground(10);
    notify('trip_pattern');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(n.timetableChanges, 1, 'after the first load they reload as before');
    await hub.close();
  });
});
