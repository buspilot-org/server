/** Serialisation of the live API (src/live/views.ts) on a hand-made directory. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Directory } from '../../src/live/directory.ts';
import type { LiveInstanceRow, LiveSnapshot, VehicleFix } from '../../src/live/types.ts';
import { MAX_STOP_VISITS, routeView, stopView, tripOnlyView, type ViewContext } from '../../src/live/views.ts';

const OP = 'op';
const NOW = new Date('2026-11-27T00:00:00Z'); // 09:00 JST
const MEMBER = 'member';
const MAPPER = 'mapper';

function instance(id: string, over: Partial<LiveInstanceRow> = {}): LiveInstanceRow {
  return {
    id, operatorId: OP, kind: 'scheduled', tripId: 't', patternId: 'p', routeId: 'r', serviceDate: '2026-11-27', status: 'active',
    vehicleId: 'bus', visibleUntil: null, title: null, plannedStart: null, startedAt: NOW, endedAt: null, offRouteSince: null,
    stopEvents: [
      { sequence: 1, state: 'departed', arrivedAt: NOW, departedAt: NOW, passedAt: null, eta: null },
      { sequence: 2, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: new Date(NOW.getTime() + 15 * 60_000) },
      { sequence: 3, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta: new Date(NOW.getTime() + 25 * 60_000) },
    ],
    plannedStops: [],
    ...over,
  };
}

function snapshot(over: Partial<LiveSnapshot> = {}): LiveSnapshot {
  return {
    loadedAt: NOW,
    catalogVersions: [],
    operators: [{ id: OP, slug: 'op', name: { en: 'Op' }, timezone: 'Asia/Tokyo', defaultVisibility: 'invited_eta' }],
    routes: [{ id: 'r', operatorId: OP, slug: 'r', name: { en: 'R' }, shortName: null, color: null, textColor: null, visibility: 'invited_map', active: true }],
    stops: ['s1', 's2', 's3'].map((id, i) => ({ id, operatorId: OP, slug: id, name: { en: id }, lon: 135 + i / 100, lat: 34.7 })),
    patterns: [{ id: 'p', operatorId: OP, routeId: 'r' }],
    patternStops: [1, 2, 3].map((n) => ({ patternId: 'p', sequence: n, stopId: `s${n}`, arrivalOffsetS: (n - 1) * 600, departureOffsetS: (n - 1) * 600 })),
    // 09:00 JST start.
    trips: [{ id: 't', patternId: 'p', startTimeS: 9 * 3600, headsign: { en: 'School' }, vehicleId: null }],
    instances: [instance('ti')],
    staffRoles: [],
    driverVehicles: [],
    memberships: [{ deviceId: MEMBER, audienceId: 'eta', operatorId: OP }, { deviceId: MAPPER, audienceId: 'map', operatorId: OP }],
    audienceRoutes: [{ audienceId: 'eta', routeId: 'r', canSeeMap: false }, { audienceId: 'map', routeId: 'r', canSeeMap: true }],
    tripAudiences: [],
    subscriptions: [{ deviceId: MEMBER, stopId: 's3', scope: 'stop' as const, routeIds: [], tripId: null, tripPatternId: null, tripInstanceId: null, audienceId: null, audienceUsesStop: false }],
    followedStops: [{ deviceId: MEMBER, operatorId: OP, stopId: 's3' }],
    routeSlugHistory: [],
    stopSlugHistory: [],
    operatorSlugHistory: [],
    printSheets: [], importedOperatorIds: [], publicCodes: [],
    ...over,
  };
}

function ctx(s: LiveSnapshot, fix: VehicleFix | undefined): ViewContext {
  return { dir: new Directory(s), runtime: () => undefined, fix: () => fix, atStartStop: () => undefined, now: NOW, staleAfterS: 120 };
}

const fixFor = (tripInstanceId: string | null): VehicleFix => ({
  vehicleId: 'bus', operatorId: OP, tripInstanceId, lon: 135.0123456789, lat: 34.70001, speedKmh: 23.456, heading: 90.4, accuracyM: 7.6, at: NOW,
});

describe('live views', () => {
  it('scheduled times from the trip start and offsets; delay from the next stop', () => {
    const v = routeView(ctx(snapshot(), undefined), { uid: MEMBER }, 'r');
    const trip = v?.trips[0];
    assert.ok(trip?.stops);
    assert.equal(trip.scheduledStart, '2026-11-27T00:00:00.000Z');
    assert.equal(trip.tripId, snapshot().instances[0]?.tripId, 'the trip of the timetable (server#113)');
    assert.ok(trip.tripId);
    assert.equal(trip.scheduledEnd, '2026-11-27T00:20:00.000Z');
    assert.deepEqual(trip.stops.map((x) => x.scheduledArrival), ['2026-11-27T00:00:00.000Z', '2026-11-27T00:10:00.000Z', '2026-11-27T00:20:00.000Z']);
    assert.equal(trip.delayS, 300);
    assert.equal(trip.headsign?.en, 'School');
  });

  it('stops in any order (server#120): marked, no delay before the latest planned time of them all', () => {
    const min = (n: number) => new Date(NOW.getTime() + n * 60_000);
    const planned = (sequence: number, at: number, anyOrder: boolean) => ({ sequence, stopId: `s${sequence}`, plannedArrival: min(at), plannedDeparture: null, anyOrder });
    const live = (eta: Date) => snapshot({
      instances: [instance('L', {
        kind: 'live', tripId: null, patternId: null, title: { en: 'Away game' },
        plannedStops: [planned(1, 0, false), planned(2, 30, true), planned(3, 20, true)],
        // The bus goes to stop 3 first.
        stopEvents: [
          { sequence: 1, state: 'departed', arrivedAt: NOW, departedAt: NOW, passedAt: null, eta: null },
          { sequence: 3, state: 'upcoming', arrivedAt: null, departedAt: null, passedAt: null, eta },
        ],
      })],
    });
    const trip = routeView(ctx(live(min(25)), undefined), { uid: MAPPER }, 'r')?.trips[0];
    assert.deepEqual(trip?.stops?.map((x) => x.anyOrder), [undefined, true, true]);
    assert.deepEqual(trip.stops.map((x) => x.eta), [null, null, min(25).toISOString()]);
    assert.equal(trip.scheduledEnd, min(30).toISOString());
    assert.equal(trip.delayS, -300);
    const late = stopView(ctx(live(min(34)), undefined), { uid: MAPPER }, 's3')?.arrivals[0];
    assert.equal(late?.anyOrder, true);
    assert.equal(late.delayS, 240);
  });

  it('arrival-time member: the trip view shows only the followed stop\'s location, the route view none (server#311)', () => {
    const c = ctx(snapshot(), undefined);
    assert.deepEqual(tripOnlyView(c, { uid: MEMBER }, 'ti')?.trip.stops.map((x) => x.stop?.location !== null), [false, false, true]);
    assert.deepEqual(routeView(c, { uid: MEMBER }, 'r')?.trips[0]?.stops?.map((x) => x.stop?.location !== null), [false, false, false],
      'route views never read follows: the location comes from the me topic');
    const two = ctx(snapshot({ memberships: [...snapshot().memberships, { deviceId: 'member-2', audienceId: 'eta', operatorId: OP }] }), undefined);
    assert.deepEqual(routeView(two, { uid: MEMBER }, 'r'), routeView(two, { uid: 'member-2' }, 'r'), 'a follower and a member without follows: the same route view');
  });

  it('the position only comes from a fix the engine linked to this trip (and is rounded)', () => {
    // Not followed by the engine (no runtime): never a position.
    assert.equal(routeView(ctx(snapshot(), fixFor('ti')), { uid: MAPPER }, 'r')?.trips[0]?.vehicle, null);
    const withRuntime = (fix: VehicleFix): ViewContext => {
      const c = ctx(snapshot(), fix);
      const progress = { status: 'active', vehicleId: 'bus', startedAt: NOW, endedAt: null, offRouteSince: null, lastFixAt: NOW, stops: snapshot().instances[0]?.stopEvents ?? [] };
      return { ...c, runtime: (id) => (id === 'ti' ? { progress } as never : undefined) };
    };
    assert.equal(routeView(withRuntime(fixFor('other-trip')), { uid: MAPPER }, 'r')?.trips[0]?.vehicle, null);
    assert.deepEqual(routeView(withRuntime(fixFor('ti')), { uid: MAPPER }, 'r')?.trips[0]?.vehicle, {
      lon: 135.012346, lat: 34.70001, heading: 90, speedKmh: 23.5, accuracyM: 8, recordedAt: NOW.toISOString(),
    });
    assert.equal(routeView(withRuntime(fixFor('ti')), { uid: MEMBER }, 'r')?.trips[0]?.vehicle, null, 'arrival-time level');
  });

  it('only today\'s trips (operator time zone) and active ones', () => {
    const s = snapshot({
      instances: [
        instance('yesterday', { serviceDate: '2026-11-26', status: 'completed' }),
        instance('yesterday-late', { serviceDate: '2026-11-26', status: 'active' }),
        instance('tomorrow', { serviceDate: '2026-11-28', status: 'planned' }),
        instance('today', { status: 'planned' }),
      ],
    });
    assert.deepEqual(routeView(ctx(s, undefined), { uid: MEMBER }, 'r')?.trips.map((t) => t.id).sort(), ['today', 'yesterday-late']);
  });

  it('a planned trip at 25:00 stays after midnight until 30 minutes after its planned end (server#373)', () => {
    const s = snapshot({
      // 25:00 on the 26th is 01:00 on the 27th; it ends at 01:20.
      trips: [{ id: 't', patternId: 'p', startTimeS: 25 * 3600, headsign: null, vehicleId: null }],
      instances: [instance('night', { serviceDate: '2026-11-26', status: 'planned', startedAt: null, stopEvents: [] })],
    });
    const at = (hhmm: string): ViewContext => ({ ...ctx(s, undefined), now: new Date(`2026-11-27T${hhmm}:00+09:00`) });
    for (const time of ['00:00', '00:30', '01:50']) {
      assert.equal(routeView(at(time), { uid: MEMBER }, 'r')?.trips[0]?.scheduledStart, '2026-11-26T16:00:00.000Z', time);
      assert.equal(stopView(at(time), { uid: MEMBER }, 's3')?.arrivals.length, 1, time);
      assert.equal(tripOnlyView(at(time), { uid: MEMBER }, 'night')?.trip.id, 'night', time);
    }
    assert.deepEqual(routeView(at('01:51'), { uid: MEMBER }, 'r')?.trips, []);
    assert.equal(tripOnlyView(at('01:51'), { uid: MEMBER }, 'night'), null);
  });

  it('yesterday\'s 25:00 trip cancelled by staff stays as cancelled for as long; a completed one is gone', () => {
    const view = (status: 'cancelled' | 'completed', hhmm: string) => {
      const s = snapshot({
        trips: [{ id: 't', patternId: 'p', startTimeS: 25 * 3600, headsign: null, vehicleId: null }],
        instances: [instance('night', { serviceDate: '2026-11-26', status, startedAt: null, stopEvents: [] })],
      });
      return routeView({ ...ctx(s, undefined), now: new Date(`2026-11-27T${hhmm}:00+09:00`) }, { uid: MEMBER }, 'r')?.trips.map((t) => t.status);
    };
    assert.deepEqual(view('cancelled', '00:05'), ['cancelled']);
    assert.deepEqual(view('cancelled', '01:51'), []);
    assert.deepEqual(view('completed', '00:05'), []);
  });

  it('a live trip of yesterday\'s service day whose last stop has no time counts from its latest known time', () => {
    const at = (hhmm: string): Date => new Date(`2026-11-27T${hhmm}:00+09:00`);
    const live = instance('live', {
      kind: 'live', tripId: null, patternId: null, serviceDate: '2026-11-26', status: 'planned', startedAt: null, stopEvents: [],
      plannedStops: [{ sequence: 1, stopId: 's1', plannedArrival: null, plannedDeparture: at('01:00') }, { sequence: 2, stopId: 's2', plannedArrival: null, plannedDeparture: null }],
    });
    const trips = (now: Date) => routeView({ ...ctx(snapshot({ instances: [live] }), undefined), now }, { uid: MAPPER }, 'r')?.trips.length;
    assert.equal(trips(at('00:05')), 1);
    assert.equal(trips(at('01:31')), 0);
  });

  it('a stop lists the visits around now, at most MAX_STOP_VISITS', () => {
    const many = Array.from({ length: 80 }, (_, i) => instance(`ti-${String(i).padStart(2, '0')}`, {
      status: 'planned',
      stopEvents: [],
      tripId: `t${i}`,
    }));
    const trips = many.map((m, i) => ({ id: m.tripId ?? '', patternId: 'p', startTimeS: 6 * 3600 + i * 600, headsign: null, vehicleId: null }));
    const v = stopView(ctx(snapshot({ instances: many, trips }), undefined), { uid: MEMBER }, 's1');
    assert.ok(v);
    assert.equal(v.arrivals.length, MAX_STOP_VISITS);
    // 06:00 + i·10 min; now is 09:00, so trip 18 is the next one; five before it are kept.
    assert.equal(v.arrivals[0]?.tripInstanceId, 'ti-13');
    assert.equal(v.stop.location, null);
  });

  it('a live trip on a pattern the viewer cannot see: stop times, but no stop at all (strict)', () => {
    const base = snapshot();
    const s = snapshot({
      // s2 is also served by a public route, so the tourist may see that stop
      // as such; on the hidden pattern it is still not named.
      routes: [...base.routes, { id: 'r-pub', operatorId: OP, slug: 'pub', name: { en: 'Pub' }, shortName: null, color: null, textColor: null, visibility: 'public', active: true }],
      patterns: [...base.patterns, { id: 'p-pub', operatorId: OP, routeId: 'r-pub' }],
      patternStops: [...base.patternStops, { patternId: 'p-pub', sequence: 1, stopId: 's2', arrivalOffsetS: 0, departureOffsetS: 0 }],
      instances: [instance('live', { kind: 'live', tripId: null, title: { en: 'Tour' } })],
      memberships: [{ deviceId: 'tourist', audienceId: 'tour', operatorId: OP }],
      tripAudiences: [{ tripInstanceId: 'live', audienceId: 'tour', canSeeMap: false }],
    });
    const c = ctx(s, undefined);
    assert.equal(c.dir.access.stopAccess('tourist', 's2', NOW), 2, 'the stop itself is visible (public route)');
    const v = tripOnlyView(c, { uid: 'tourist' }, 'live');
    assert.ok(v);
    assert.equal(v.route, null);
    assert.deepEqual(v.trip.stops.map((x) => [x.sequence, x.stop, x.state]), [[1, null, 'departed'], [2, null, 'upcoming'], [3, null, 'upcoming']]);
    // Nor the timetable's trip, were there one (server#113).
    const named = { ...s, instances: s.instances.map((i) => ({ ...i, tripId: 'secret-trip' })) };
    assert.equal(tripOnlyView(ctx(named, undefined), { uid: 'tourist' }, 'live')?.trip.tripId, null);
    // Nor does the stop view reveal that the hidden pattern serves s2.
    assert.deepEqual(stopView(c, { uid: 'tourist' }, 's2')?.arrivals, []);
    assert.doesNotMatch(JSON.stringify(v), /"s[123]"/);
  });

  it('no trips from before today on the trip endpoint (no history)', () => {
    const s = snapshot({ instances: [instance('old', { serviceDate: '2026-11-25', status: 'completed' })] });
    assert.equal(tripOnlyView(ctx(s, undefined), { uid: MEMBER }, 'old'), null);
    const future = snapshot({ instances: [instance('next', { serviceDate: '2026-11-29', status: 'planned' })] });
    assert.equal(tripOnlyView(ctx(future, undefined), { uid: MEMBER }, 'next')?.trip.id, 'next', 'a planned future trip is shown');
  });

  it('a trip cancelled in the database is cancelled, even while the engine still runs it', () => {
    const s = snapshot({ instances: [instance('ti', { status: 'cancelled' })] });
    const c = ctx(s, fixFor('ti'));
    const progress = { status: 'active', vehicleId: 'bus', startedAt: NOW, endedAt: null, offRouteSince: null, lastFixAt: NOW, stops: s.instances[0]?.stopEvents ?? [] };
    const trip = routeView({ ...c, runtime: () => ({ progress }) as never }, { uid: MAPPER }, 'r')?.trips[0];
    assert.ok(trip);
    assert.equal(trip.status, 'cancelled');
    assert.equal(trip.vehicle, null);
    assert.ok(trip.stops?.every((x) => x.eta === null));
  });

  it('a trip reassigned to another vehicle by staff shows no position of the old one', () => {
    const s = snapshot({ instances: [instance('ti', { vehicleId: 'bus-2' })] });
    const c = ctx(s, fixFor('ti'));
    const progress = { status: 'active', vehicleId: 'bus', startedAt: NOW, endedAt: null, offRouteSince: null, lastFixAt: NOW, stops: s.instances[0]?.stopEvents ?? [] };
    assert.equal(routeView({ ...c, runtime: () => ({ progress }) as never }, { uid: MAPPER }, 'r')?.trips[0]?.vehicle, null);
  });

  it('unknown or invisible: null (404)', () => {
    const c = ctx(snapshot(), undefined);
    assert.equal(routeView(c, { uid: 'stranger' }, 'r'), null);
    assert.equal(routeView(c, { uid: null }, 'r'), null);
    assert.equal(stopView(c, { uid: 'stranger' }, 's1'), null);
    assert.equal(routeView(c, { uid: MEMBER }, 'nope'), null);
  });
});

describe('live route views: stops only around now (server#298)', () => {
  // Starts in JST; NOW is 09:00 JST, the window one hour.
  const at = (h: number, m = 0): number => h * 3600 + m * 60;
  const trips = [
    { id: 'ta', start: at(9) },
    { id: 'early', start: at(6) },
    { id: 'soon', start: at(9, 30) },
    { id: 'later', start: at(11) },
    { id: 'justDone', start: at(8) },
    { id: 'longDone', start: at(6, 30) },
    { id: 'cancelledLater', start: at(15) },
    { id: 'cancelledSoon', start: at(9, 40) },
  ];
  const s = snapshot({
    trips: trips.map((t) => ({ id: t.id, patternId: 'p', startTimeS: t.start, headsign: null, vehicleId: null })),
    instances: [
      instance('i-ta', { tripId: 'ta' }),
      instance('i-early', { tripId: 'early', status: 'planned', startedAt: null, stopEvents: [] }),
      instance('i-soon', { tripId: 'soon', status: 'planned', startedAt: null, stopEvents: [] }),
      instance('i-later', { tripId: 'later', status: 'planned', startedAt: null, stopEvents: [] }),
      instance('i-justDone', { tripId: 'justDone', status: 'completed', startedAt: new Date('2026-11-26T23:00:00Z'), endedAt: new Date('2026-11-26T23:20:00Z') }),
      instance('i-longDone', { tripId: 'longDone', status: 'completed', startedAt: new Date('2026-11-26T21:30:00Z'), endedAt: new Date('2026-11-26T21:50:00Z') }),
      // Cancelled at 06:00 JST (ended_at is the cancellation).
      instance('i-cancelledLater', { tripId: 'cancelledLater', status: 'cancelled', startedAt: null, endedAt: new Date('2026-11-26T21:00:00Z'), stopEvents: [] }),
      instance('i-cancelledSoon', { tripId: 'cancelledSoon', status: 'cancelled', startedAt: null, endedAt: new Date('2026-11-26T21:00:00Z'), stopEvents: [] }),
    ],
  });
  const view = (c: ViewContext) => routeView(c, { uid: MAPPER }, 'r')?.trips ?? [];
  const withStops = (c: ViewContext): string[] => view(c).filter((t) => t.stops !== undefined).map((t) => t.id).sort();

  it('without a window: every trip with its stops', () => {
    assert.equal(withStops(ctx(s, undefined)).length, 8);
  });

  it('with a window: every trip listed, stops only for those around now', () => {
    const c: ViewContext = { ...ctx(s, undefined), routeWindowS: 3600 };
    assert.equal(view(c).length, 8, 'status and times of every trip of the day');
    assert.deepEqual(withStops(c), ['i-cancelledSoon', 'i-justDone', 'i-soon', 'i-ta']);
    const later = view(c).find((t) => t.id === 'i-cancelledLater');
    assert.ok(later);
    assert.equal(later.status, 'cancelled', 'a trip cancelled early stays listed as cancelled');
    assert.equal(later.scheduledStart, '2026-11-27T06:00:00.000Z');
    assert.equal('stops' in later, false, 'no stops key: the apps keep the catalog stops');
  });

  it('part live: only the trips around now, with their stops (server#311)', () => {
    const c: ViewContext = { ...ctx(s, undefined), routeWindowS: 3600 };
    const live = routeView(c, { uid: MAPPER }, 'r', 'live');
    assert.ok(live);
    assert.equal(live.part, 'live');
    assert.deepEqual(live.trips.map((t) => t.id).sort(), ['i-cancelledSoon', 'i-justDone', 'i-soon', 'i-ta']);
    assert.ok(live.trips.every((t) => t.stops !== undefined));
    assert.equal('part' in (routeView(c, { uid: MAPPER }, 'r') ?? {}), false, 'the whole view keeps its shape');
  });

  it('part day: every trip of the day without stops or by-the-second fields (server#311)', () => {
    const c: ViewContext = { ...ctx(s, undefined), routeWindowS: 3600 };
    const day = routeView(c, { uid: MAPPER }, 'r', 'day');
    assert.ok(day);
    assert.equal(day.part, 'day');
    assert.deepEqual(day.trips.map((t) => t.id), view(c).map((t) => t.id), 'the same trips in the same order as the whole view');
    for (const t of day.trips) {
      assert.deepEqual(Object.keys(t).sort(), [
        'access', 'endedAt', 'headsign', 'id', 'kind', 'routeId', 'scheduledEnd', 'scheduledStart', 'serviceDate', 'startedAt', 'status', 'tracked', 'tripId',
      ]);
    }
  });

  it('a planned trip with the bus at its first stop has its stops however far ahead', () => {
    const c: ViewContext = {
      ...ctx(s, undefined),
      routeWindowS: 3600,
      runtime: (id) => (id === 'i-later' ? ({ progress: { status: 'planned', startedAt: null, endedAt: null, offRouteSince: null, vehicleId: 'bus', lastFixAt: null, stops: [] } } as never) : undefined),
      atStartStop: (id) => (id === 'i-later' ? { tripInstanceId: 'i-later', vehicleId: 'bus', sequence: 1, since: NOW, at: NOW } : undefined),
    };
    assert.ok(withStops(c).includes('i-later'));
  });
});
