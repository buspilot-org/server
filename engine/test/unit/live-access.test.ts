/**
 * The live API's access rules (src/live/access.ts) against the cases of the
 * RLS migrations. The DB parity test checks the same against Postgres.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AccessIndex } from '../../src/live/access.ts';
import type { LiveInstanceRow, LiveSnapshot } from '../../src/live/types.ts';

const NOW = new Date('2026-11-27T01:00:00Z');
const OP = 'op';
const MEMBER = 'member';
const MAP_MEMBER = 'map-member';
const EDITOR = 'editor';
const DRIVER = 'driver';
const TOURIST = 'tourist';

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
      { id: 'r-off', operatorId: OP, slug: 'r-off', name: { en: 'off' }, shortName: null, color: null, textColor: null, visibility: 'public', active: false },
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
      { patternId: 'p-eta', sequence: 3, stopId: 's3', arrivalOffsetS: 120, departureOffsetS: 120 },
      { patternId: 'p-map', sequence: 1, stopId: 's2', arrivalOffsetS: 0, departureOffsetS: 0 },
      { patternId: 'p-pub', sequence: 1, stopId: 's4', arrivalOffsetS: 0, departureOffsetS: 0 },
    ],
    trips: [
      { id: 't-eta', patternId: 'p-eta', startTimeS: 0, headsign: null, vehicleId: 'bus-1' },
      { id: 't-any', patternId: 'p-eta', startTimeS: 0, headsign: null, vehicleId: null },
    ],
    instances: [
      instance({ id: 'ti-eta', tripId: 't-eta', patternId: 'p-eta', routeId: 'r-eta' }),
      instance({ id: 'ti-eta-bus2', tripId: 't-eta', patternId: 'p-eta', routeId: 'r-eta', vehicleId: 'bus-2', serviceDate: '2026-11-28' }),
      instance({ id: 'ti-any', tripId: 't-any', patternId: 'p-eta', routeId: 'r-eta' }),
      instance({ id: 'ti-pub', patternId: 'p-pub', routeId: 'r-pub' }),
      instance({ id: 'live-tour', kind: 'live', status: 'active', plannedStops: [{ sequence: 1, stopId: 's-tour', plannedArrival: null, plannedDeparture: null }] }),
      instance({ id: 'live-on-eta', kind: 'live', routeId: 'r-eta', status: 'active' }),
      instance({ id: 'live-over', kind: 'live', status: 'active', visibleUntil: new Date(NOW.getTime() - 1000) }),
      instance({
        id: 'live-old', kind: 'live', status: 'completed', serviceDate: '2026-11-20', endedAt: new Date('2026-11-20T09:00:00Z'),
        plannedStops: [{ sequence: 1, stopId: 's1', plannedArrival: null, plannedDeparture: null }],
      }),
    ],
    staffRoles: [{ operatorId: OP, userId: EDITOR, role: 'editor' }, { operatorId: OP, userId: DRIVER, role: 'driver' }],
    driverVehicles: [{ operatorId: OP, userId: DRIVER, vehicleId: 'bus-1' }],
    memberships: [
      { deviceId: MEMBER, audienceId: 'a-eta', operatorId: OP },
      { deviceId: MAP_MEMBER, audienceId: 'a-map', operatorId: OP },
      { deviceId: TOURIST, audienceId: 'a-tour', operatorId: OP },
    ],
    audienceRoutes: [
      { audienceId: 'a-eta', routeId: 'r-eta', canSeeMap: true }, // map flag ignored: route is invited_eta
      { audienceId: 'a-eta', routeId: 'r-map', canSeeMap: false },
      { audienceId: 'a-map', routeId: 'r-map', canSeeMap: true },
    ],
    tripAudiences: [
      { tripInstanceId: 'live-tour', audienceId: 'a-tour', canSeeMap: true },
      { tripInstanceId: 'live-on-eta', audienceId: 'a-tour', canSeeMap: true },
      { tripInstanceId: 'live-over', audienceId: 'a-tour', canSeeMap: true },
    ],
    subscriptions: [
      { deviceId: MEMBER, stopId: 's1', scope: 'stop' as const, routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null, audienceId: null, audienceUsesStop: false },
      { deviceId: MEMBER, stopId: 's2', scope: 'stop' as const, routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null, audienceId: null, audienceUsesStop: false },
      { deviceId: MEMBER, stopId: 's3', scope: 'stop' as const, routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null, audienceId: null, audienceUsesStop: false },
    ],
    followedStops: [
      { deviceId: MEMBER, operatorId: OP, stopId: 's1' },
      { deviceId: MEMBER, operatorId: OP, stopId: 's2' },
    ],
    routeSlugHistory: [],
    stopSlugHistory: [],
    operatorSlugHistory: [],
    printSheets: [], importedOperatorIds: [], publicCodes: [],
    ...over,
  };
}

describe('live access: routes (private.route_access)', () => {
  const a = new AccessIndex(snapshot());
  const cases: [string, string | null, string, number][] = [
    ['visitor, public route', null, 'r-pub', 2],
    ['visitor, inactive public route', null, 'r-off', 0],
    ['visitor, invited route', null, 'r-eta', 0],
    ['member, invited_eta route (can_see_map ignored)', MEMBER, 'r-eta', 1],
    ['member without map, invited_map route', MEMBER, 'r-map', 1],
    ['member with map, invited_map route', MAP_MEMBER, 'r-map', 2],
    ['member of another route', MAP_MEMBER, 'r-eta', 0],
    ['member, public route', MEMBER, 'r-pub', 2],
    ['staff, inactive route', EDITOR, 'r-off', 3],
    ['driver, any route of the operator', DRIVER, 'r-eta', 3],
    ['unknown route', MEMBER, 'nope', 0],
  ];
  for (const [name, uid, route, level] of cases) {
    it(name, () => { assert.equal(a.routeAccess(uid, route), level); });
  }
});

describe('live access: operators (private.can_see_operator)', () => {
  const pub = new AccessIndex(snapshot());
  const invited = new AccessIndex(snapshot({ routes: snapshot().routes.filter((r) => r.id !== 'r-pub') }));
  it('anyone sees an operator with an active public route', () => {
    assert.equal(pub.canSeeOperator(null, OP), true);
    assert.equal(pub.canSeeOperator('stranger', OP), true);
  });
  it('without one (only an inactive public route): staff and members with an active membership', () => {
    assert.equal(invited.canSeeOperator(null, OP), false);
    assert.equal(invited.canSeeOperator('stranger', OP), false);
    assert.equal(invited.canSeeOperator(EDITOR, OP), true);
    assert.equal(invited.canSeeOperator(DRIVER, OP), true);
    assert.equal(invited.canSeeOperator(TOURIST, OP), true, 'a membership in an audience without routes counts');
    assert.equal(invited.canSeeOperator(MEMBER, 'other-op'), false);
  });
  it('a route without its own visibility is public when the operator\'s default is', () => {
    const base = snapshot();
    const byDefault = new AccessIndex(snapshot({
      operators: base.operators.map((o) => ({ ...o, defaultVisibility: 'public' as const })),
      routes: base.routes.filter((r) => r.id === 'r-eta'),
    }));
    assert.equal(byDefault.canSeeOperator(null, OP), true);
  });
});

describe('live access: trip instances (private.trip_instance_access)', () => {
  const a = new AccessIndex(snapshot());
  const cases: [string, string | null, string, number][] = [
    ['member, scheduled trip of the route', MEMBER, 'ti-eta', 1],
    ['visitor, trip of a public route', null, 'ti-pub', 2],
    ['editor, any trip', EDITOR, 'ti-eta-bus2', 3],
    ['driver, trip of the default vehicle they drive', DRIVER, 'ti-eta', 3],
    ['driver, trip run by another vehicle today', DRIVER, 'ti-eta-bus2', 0],
    ['driver, trip any vehicle may run', DRIVER, 'ti-any', 3],
    ['tourist, live trip of their audience (map)', TOURIST, 'live-tour', 2],
    ['tourist, live trip on an invited_eta route: arrival times only', TOURIST, 'live-on-eta', 1],
    ['member of the route, live trip on it', MEMBER, 'live-on-eta', 1],
    ['tourist, live trip after visible_until', TOURIST, 'live-over', 0],
    ['visitor, live trip without route', null, 'live-tour', 0],
    ['member, live trip of another audience', MEMBER, 'live-tour', 0],
  ];
  for (const [name, uid, ti, level] of cases) {
    it(name, () => { assert.equal(a.tripAccess(uid, ti, NOW), level); });
  }
});

describe('live access: stops and stop locations (stop_access, stop_location)', () => {
  const a = new AccessIndex(snapshot());

  it('a stop takes the highest level of the routes serving it', () => {
    assert.equal(a.stopAccess(MEMBER, 's2', NOW), 1);
    assert.equal(a.stopAccess(MAP_MEMBER, 's2', NOW), 2);
    assert.equal(a.stopAccess(null, 's4', NOW), 2);
    assert.equal(a.stopAccess(null, 's1', NOW), 0);
  });

  it('a planned stop of a current live trip counts at the trip level; old live trips do not', () => {
    assert.equal(a.stopAccess(TOURIST, 's-tour', NOW), 2);
    assert.equal(a.stopAccess(MEMBER, 's-tour', NOW), 0);
    // live-old ended a week ago: its planned stop s1 gives nothing.
    assert.equal(a.stopAccess(TOURIST, 's1', NOW), 0);
  });

  it('arrival-time members see the locations of the first two followed stops only', () => {
    assert.equal(a.stopLocationVisible(MEMBER, 's1', NOW), true);
    assert.equal(a.stopLocationVisible(MEMBER, 's2', NOW), true);
    assert.equal(a.stopLocationVisible(MEMBER, 's3', NOW), false, 'third followed stop');
    assert.equal(a.stopLocationVisible(MAP_MEMBER, 's2', NOW), true, 'map level');
    assert.equal(a.stopLocationVisible(MAP_MEMBER, 's1', NOW), false);
    assert.equal(a.stopLocationVisible(null, 's4', NOW), true, 'public');
  });

  it('a logged stop no longer followed (or no longer visible) shows no location', () => {
    const b = new AccessIndex(snapshot({ subscriptions: [] }));
    assert.equal(b.stopLocationVisible(MEMBER, 's1', NOW), false);
    const c = new AccessIndex(snapshot({ memberships: [] }));
    assert.equal(c.stopLocationVisible(MEMBER, 's1', NOW), false);
  });
});

describe('live access: a stop followed for an audience (server#122)', () => {
  const PARENT = 'parent';
  const OTHER_PARENT = 'other-parent';
  const FORMER = 'former-parent';
  const base = snapshot();
  const sub = (deviceId: string, over: Partial<LiveSnapshot['subscriptions'][number]> = {}): LiveSnapshot['subscriptions'][number] => ({
    deviceId, stopId: 's-club', scope: 'audience', routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null,
    audienceId: 'a-club', audienceUsesStop: true, ...over,
  });
  const a = new AccessIndex(snapshot({
    stops: [...base.stops, { id: 's-club', operatorId: OP, slug: 's-club', name: { en: 'club' }, lon: 135, lat: 34 }],
    // Last week's game: over, so the stop is no longer seen through it.
    instances: [...base.instances, instance({
      id: 'live-club', kind: 'live', status: 'completed', serviceDate: '2026-11-21', endedAt: new Date('2026-11-21T08:00:00Z'),
      plannedStops: [{ sequence: 1, stopId: 's-club', plannedArrival: null, plannedDeparture: null }],
    })],
    memberships: [...base.memberships, { deviceId: PARENT, audienceId: 'a-club', operatorId: OP }, { deviceId: OTHER_PARENT, audienceId: 'a-club', operatorId: OP }],
    tripAudiences: [...base.tripAudiences, { tripInstanceId: 'live-club', audienceId: 'a-club', canSeeMap: false }],
    subscriptions: [...base.subscriptions, sub(PARENT), sub(FORMER), sub(OTHER_PARENT, { stopId: 's4' })],
    followedStops: [...base.followedStops, { deviceId: PARENT, operatorId: OP, stopId: 's-club' }, { deviceId: FORMER, operatorId: OP, stopId: 's-club' }],
  }));

  it('a member following it sees the stop between trips (arrival times); others do not', () => {
    assert.equal(a.stopAccess(PARENT, 's-club', NOW), 1);
    assert.equal(a.stopAccess(OTHER_PARENT, 's-club', NOW), 0, 'a member without a follow');
    assert.equal(a.stopAccess(FORMER, 's-club', NOW), 0, 'a follow without the membership');
    assert.equal(a.stopAccess(null, 's-club', NOW), 0);
  });

  it('not once no trip of the audience plans the stop (staff took it off)', () => {
    const b = new AccessIndex(snapshot({
      stops: [...base.stops, { id: 's-club', operatorId: OP, slug: 's-club', name: { en: 'club' }, lon: 135, lat: 34 }],
      memberships: [...base.memberships, { deviceId: PARENT, audienceId: 'a-club', operatorId: OP }],
      subscriptions: [...base.subscriptions, sub(PARENT, { audienceUsesStop: false })],
    }));
    assert.equal(b.stopAccess(PARENT, 's-club', NOW), 0);
  });

  it('only at the followed stop', () => {
    assert.equal(a.stopAccess(OTHER_PARENT, 's4', NOW), 2, 'the public route');
    assert.equal(a.stopAccess(OTHER_PARENT, 's1', NOW), 0);
  });

  it('follows_stop: the stop\'s location for the member', () => {
    assert.equal(a.followsStop(PARENT, 's-club', NOW), true);
    assert.equal(a.followsStop(FORMER, 's-club', NOW), false);
  });

  it('rider reach counts members following the audience at a stop the trip plans, not a former member', () => {
    assert.equal(a.riderReach('live-club', null, null, 'live', null, NOW).followers, 1, 'OTHER_PARENT follows s4, which this trip does not plan');
  });
});

describe('live access: a bus screen (server#269)', () => {
  const BUS = 'bus-screen-1';
  const base = snapshot();
  const a = new AccessIndex(snapshot({
    stops: [...base.stops, { id: 's-none', operatorId: OP, slug: 's-none', name: { en: 'none' }, lon: 135, lat: 34 }],
    staffRoles: [...base.staffRoles, { operatorId: OP, userId: BUS, role: 'driver', bus: true }],
    driverVehicles: [...base.driverVehicles, { operatorId: OP, userId: BUS, vehicleId: 'bus-1' }],
  }));

  it('is no staff (private.is_staff)', () => {
    assert.equal(a.isStaff(BUS, OP), false);
    assert.equal(a.canEdit(BUS, OP), false);
    assert.equal(a.isStaff(DRIVER, OP), true);
  });
  it('reads its own bus\'s trips with the map, never as staff (no writes)', () => {
    assert.equal(a.tripAccess(BUS, 'ti-eta', NOW), 2);
    assert.equal(a.tripAccess(BUS, 'ti-any', NOW), 2);
    assert.equal(a.staffTripAccess(BUS, OP, 'bus-1', null), false);
    assert.equal(a.routeAccess(BUS, 'r-off'), 3);
  });
  it('not another bus\'s trips', () => {
    assert.equal(a.tripAccess(BUS, 'ti-eta-bus2', NOW), 0);
  });
  it('stops: only through routes and trips, not as staff (stop_access)', () => {
    assert.equal(a.stopAccess(BUS, 's1', NOW), 3); // through route_access, as for a driver
    assert.equal(a.stopAccess(BUS, 's-none', NOW), 0);
    assert.equal(a.stopAccess(DRIVER, 's-none', NOW), 3);
  });
});

describe('live access: view keys of shared stream views (server#250)', () => {
  const FAN = 'fan';
  const PUB_FAN = 'pub-fan';
  const MAP_MEMBER_2 = 'map-member-2';
  const CLUB_PARENT = 'club-parent';
  const OUTSIDER = 'outsider';
  const sub = (deviceId: string, stopId: string, over: Partial<LiveSnapshot['subscriptions'][number]> = {}): LiveSnapshot['subscriptions'][number] => ({
    deviceId, stopId, scope: 'stop', routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null, audienceId: null, audienceUsesStop: false, ...over,
  });
  const base = snapshot();
  const a = new AccessIndex(snapshot({
    subscriptions: [
      ...base.subscriptions,
      // Follows s1 (only on an invited route) for the public route: sees its location, unlike other riders.
      sub(FAN, 's1', { scope: 'routes', routeIds: ['r-pub'] }),
      // Follows a stop of the public route: sees nothing more than anybody.
      sub(PUB_FAN, 's4'),
      sub(CLUB_PARENT, 's1', { scope: 'audience', audienceId: 'a-tour', audienceUsesStop: true }),
      sub(OUTSIDER, 's1', { scope: 'audience', audienceId: 'a-tour', audienceUsesStop: true }),
    ],
    memberships: [
      ...base.memberships,
      { deviceId: MAP_MEMBER_2, audienceId: 'a-map', operatorId: OP },
      { deviceId: CLUB_PARENT, audienceId: 'a-tour', operatorId: OP },
    ],
    followedStops: [...base.followedStops, { deviceId: FAN, operatorId: OP, stopId: 's1' }, { deviceId: PUB_FAN, operatorId: OP, stopId: 's4' }],
  }));

  it('riders without own rows share one key; it lists followed stops whose location only the follow shows', () => {
    assert.equal(a.viewKey('stranger', NOW), 'plain:[]');
    assert.equal(a.viewKey(null, NOW), 'plain:[]');
    assert.equal(a.viewKey(PUB_FAN, NOW), 'plain:[]');
    assert.equal(a.viewKey(FAN, NOW), 'plain:["s1"]');
  });

  it('staff and drivers get keys of their own; members of the same audiences share one', () => {
    for (const uid of [EDITOR, DRIVER]) assert.equal(a.viewKey(uid, NOW), `uid:${uid}`);
    assert.equal(a.viewKey(MAP_MEMBER, NOW), 'member:["a-map"]:[]:[]');
    assert.equal(a.viewKey(MAP_MEMBER_2, NOW), a.viewKey(MAP_MEMBER, NOW));
    assert.equal(a.viewKey(TOURIST, NOW), 'member:["a-tour"]:[]:[]');
    assert.equal(a.viewKey(CLUB_PARENT, NOW), 'member:["a-tour"]:["s1"]:[]', 'an audience follow that grants stop access');
    assert.equal(a.viewKey(OUTSIDER, NOW), 'plain:[]', 'an audience follow without the membership grants nothing');
  });

  it('viewers with the same key get the same access everywhere', () => {
    const uids = [null, 'stranger', PUB_FAN, FAN, EDITOR, DRIVER, MEMBER, MAP_MEMBER, MAP_MEMBER_2, TOURIST, CLUB_PARENT, OUTSIDER];
    const s = snapshot();
    const of = (uid: string | null): string => JSON.stringify([
      s.routes.map((r) => a.routeAccess(uid, r.id)),
      s.patterns.map((p) => a.patternAccess(uid, p.id)),
      s.instances.map((i) => a.tripAccess(uid, i.id, NOW)),
      s.stops.map((st) => [a.stopAccess(uid, st.id, NOW), a.stopLocationVisible(uid, st.id, NOW)]),
    ]);
    for (const x of uids) {
      for (const y of uids) {
        if (a.viewKey(x, NOW) === a.viewKey(y, NOW)) assert.equal(of(x), of(y), `${String(x)} / ${String(y)}`);
      }
    }
    assert.notEqual(of(FAN), of('stranger'), 'the test covers a follow that changes a view');
    assert.notEqual(of(CLUB_PARENT), of(TOURIST), 'and an audience follow that does');
  });

  it('route keys depend on audiences only, never on follows (server#311)', () => {
    assert.equal(a.viewKey(FAN, NOW, 'route'), 'plain');
    assert.equal(a.viewKey(null, NOW, 'route'), 'plain');
    assert.equal(a.viewKey(CLUB_PARENT, NOW, 'route'), a.viewKey(TOURIST, NOW, 'route'));
    assert.equal(a.viewKey(TOURIST, NOW, 'route'), 'member:["a-tour"]');
    assert.equal(a.viewKey(EDITOR, NOW, 'route'), `uid:${EDITOR}`);
  });

  it('viewers with the same route key get the same access without follows', () => {
    const uids = [null, 'stranger', PUB_FAN, FAN, EDITOR, DRIVER, MEMBER, MAP_MEMBER, MAP_MEMBER_2, TOURIST, CLUB_PARENT, OUTSIDER];
    const s = snapshot();
    const of = (uid: string | null): string => JSON.stringify([
      s.routes.map((r) => a.routeAccess(uid, r.id)),
      s.patterns.map((p) => a.patternAccess(uid, p.id)),
      s.instances.map((i) => a.tripAccess(uid, i.id, NOW)),
      s.stops.map((st) => [a.stopAccess(uid, st.id, NOW, false), a.stopLocationVisible(uid, st.id, NOW, false)]),
    ]);
    for (const x of uids) {
      for (const y of uids) {
        if (a.viewKey(x, NOW, 'route') === a.viewKey(y, NOW, 'route')) assert.equal(of(x), of(y), `${String(x)} / ${String(y)}`);
      }
    }
  });

  it('without follows, stop access and locations are never more than with them', () => {
    const s = snapshot();
    for (const uid of [null, 'stranger', PUB_FAN, FAN, EDITOR, DRIVER, MEMBER, MAP_MEMBER, TOURIST, CLUB_PARENT, OUTSIDER]) {
      for (const st of s.stops) {
        assert.ok(a.stopAccess(uid, st.id, NOW, false) <= a.stopAccess(uid, st.id, NOW));
        if (a.stopLocationVisible(uid, st.id, NOW, false)) assert.ok(a.stopLocationVisible(uid, st.id, NOW));
      }
    }
  });

  it('followedStopIds: the stops whose location the follow shows', () => {
    assert.deepEqual(a.followedStopIds(FAN, NOW), ['s1']);
    assert.deepEqual(a.followedStopIds('stranger', NOW), []);
    for (const uid of [FAN, PUB_FAN, MEMBER]) {
      for (const id of a.followedStopIds(uid, NOW)) assert.equal(a.followsStop(uid, id, NOW), true);
    }
  });
});
