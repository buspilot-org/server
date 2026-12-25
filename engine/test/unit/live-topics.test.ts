/** Topic stream (server#253): the topic list and the viewer keys behind `me`. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AccessIndex } from '../../src/live/access.ts';
import { MAX_TOPICS, MAX_VIEW_TOPICS, parseTopics, type Topic } from '../../src/live/topics.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';

const ROUTE = '00000000-0000-4000-8000-0000000000a1';
const TRIP = '00000000-0000-4000-8000-0000000007a1';
const REF = '1234567890123-feed:R%E3%81%821';

const names = (r: Topic[] | string): string[] => {
  assert.ok(typeof r !== 'string', r as string);
  return r.map((t) => t.name);
};

describe('parseTopics', () => {
  it('reads me, operator, route (id or ref) and trip topics in canonical names, without duplicates', () => {
    assert.deepEqual(names(parseTopics(`me,operator:OP-1,route:${ROUTE.toUpperCase()},route:${REF},trip:${TRIP},me,trip:${TRIP.toUpperCase()},staff:OP-1,shift:${TRIP.toUpperCase()}`)), [
      'me', 'operator:op-1', `route:${ROUTE}`, `route:${REF}`, `trip:${TRIP}`, 'staff:op-1', `shift:${TRIP}`,
    ]);
  });

  it('reads the search topic (server#113), which takes no id', () => {
    assert.deepEqual(names(parseTopics('search,me,search')), ['search', 'me']);
    assert.equal(typeof parseTopics('search:jp-28'), 'string');
  });

  it('accepts up to MAX_TOPICS entries', () => {
    const list = Array.from({ length: MAX_TOPICS }, (_, i) => `operator:op-${String(i)}`).join(',');
    assert.equal(names(parseTopics(list)).length, MAX_TOPICS);
    assert.equal(typeof parseTopics(`${list},me`), 'string');
  });

  it('accepts up to MAX_VIEW_TOPICS route and trip topics, next to operators and me', () => {
    const trips = (n: number): string => Array.from({ length: n }, (_, i) => `trip:00000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',');
    const ops = Array.from({ length: MAX_TOPICS - MAX_VIEW_TOPICS - 1 }, (_, i) => `operator:op-${String(i)}`).join(',');
    assert.equal(names(parseTopics(`${trips(MAX_VIEW_TOPICS)},${ops},me`)).length, MAX_TOPICS);
    assert.equal(typeof parseTopics(trips(MAX_VIEW_TOPICS + 1)), 'string');
    assert.equal(typeof parseTopics(`${trips(MAX_VIEW_TOPICS)},route:${ROUTE}`), 'string', 'routes and trips count together');
  });

  it('rejects missing and empty lists, empty entries, unknown kinds and malformed ids', () => {
    for (const raw of [
      undefined, '', ',', 'me,', 'ME', 'me:', 'me:x', 'vehicle:v1', 'route', 'route:', 'route:not-an-id', 'trip:op-1', `trip:${REF}`,
      'operator:', 'operator:a_b', `operator:${'x'.repeat(65)}`, 'operator:op 1', 'staff', 'staff:', 'staff:a_b', 'shift:', 'shift:op-1',
    ]) {
      assert.equal(typeof parseTopics(raw), 'string', raw);
    }
  });
});

function snapshot(over: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return {
    loadedAt: new Date(0),
    operators: [{ id: 'op-1', slug: 'op', name: { en: 'Op' }, timezone: 'Asia/Tokyo', defaultVisibility: 'invited_eta' }],
    routes: [{ id: ROUTE, operatorId: 'op-1', slug: 'a', name: { en: 'A' }, shortName: 'A', color: null, textColor: null, visibility: null, active: true }],
    stops: [], patterns: [], patternStops: [], trips: [], instances: [],
    staffRoles: [], driverVehicles: [],
    memberships: [{ deviceId: 'dev-a', audienceId: 'aud-1', operatorId: 'op-1' }],
    audienceRoutes: [{ audienceId: 'aud-1', routeId: ROUTE, canSeeMap: false }],
    tripAudiences: [], subscriptions: [], followedStops: [],
    routeSlugHistory: [], stopSlugHistory: [], readableNames: [], printSheets: [], importedOperatorIds: [], publicCodes: [],
    ...over,
  };
}

describe('AccessIndex.viewerKeys', () => {
  it('changes with the viewer\'s own access and follows only', () => {
    const base = new AccessIndex(snapshot()).viewerKeys('dev-a');
    // Another device's membership and follows: the same keys.
    assert.deepEqual(new AccessIndex(snapshot({
      memberships: [...snapshot().memberships, { deviceId: 'dev-b', audienceId: 'aud-1', operatorId: 'op-1' }],
      followedStops: [{ deviceId: 'dev-b', operatorId: 'op-1', stopId: 's1' }],
    })).viewerKeys('dev-a'), base);
    // Order of rows does not matter.
    const two = [{ deviceId: 'dev-a', audienceId: 'aud-1', operatorId: 'op-1' }, { deviceId: 'dev-a', audienceId: 'aud-2', operatorId: 'op-1' }];
    assert.deepEqual(new AccessIndex(snapshot({ memberships: two })).viewerKeys('dev-a'), new AccessIndex(snapshot({ memberships: [...two].reverse() })).viewerKeys('dev-a'));
    // A revoked membership, a route made inactive, map level, a staff role: access.
    for (const over of [
      { memberships: [] },
      { routes: [{ ...snapshot().routes[0], active: false }] },
      { routes: [{ ...snapshot().routes[0], visibility: 'invited_map' }], audienceRoutes: [{ audienceId: 'aud-1', routeId: ROUTE, canSeeMap: true }] },
      { staffRoles: [{ operatorId: 'op-1', userId: 'dev-a', role: 'driver' }] },
    ] as Partial<LiveSnapshot>[]) {
      const keys = new AccessIndex(snapshot(over)).viewerKeys('dev-a');
      assert.notEqual(keys.access, base.access, JSON.stringify(over));
      assert.equal(keys.follows, base.follows);
    }
    // A tour for the viewer's audience: trips only; one for another audience: nothing.
    const tour = new AccessIndex(snapshot({ tripAudiences: [{ tripInstanceId: TRIP, audienceId: 'aud-1', canSeeMap: false }] })).viewerKeys('dev-a');
    assert.deepEqual([tour.access === base.access, tour.trips === base.trips, tour.follows === base.follows], [true, false, true]);
    assert.deepEqual(new AccessIndex(snapshot({ tripAudiences: [{ tripInstanceId: TRIP, audienceId: 'aud-9', canSeeMap: false }] })).viewerKeys('dev-a'), base);
    // A pause starts (server#260): follows only, for this device only; the same keys as before once it is over.
    const paused = new AccessIndex(snapshot({ pausedFollows: [{ deviceId: 'dev-a', id: 'f1' }] }));
    assert.deepEqual([paused.viewerKeys('dev-a').access === base.access, paused.viewerKeys('dev-a').follows === base.follows], [true, false]);
    assert.deepEqual(new AccessIndex(snapshot({ pausedFollows: [{ deviceId: 'dev-b', id: 'f1' }] })).viewerKeys('dev-a'), base);
    assert.deepEqual(new AccessIndex(snapshot({ pausedFollows: [] })).viewerKeys('dev-a'), base);
    // A follow: follows only.
    const followed = new AccessIndex(snapshot({
      subscriptions: [{ deviceId: 'dev-a', stopId: 's1', scope: 'stop', routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null, audienceId: null, audienceUsesStop: false }],
    })).viewerKeys('dev-a');
    assert.equal(followed.access, base.access);
    assert.notEqual(followed.follows, base.follows);
  });
});
