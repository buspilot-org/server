/** Publishers' live data in the live API (server#47): imported routes and stops with runs, delays and positions. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { Directory } from '../../src/live/directory.ts';
import type { LiveSnapshot } from '../../src/live/types.ts';
import type { RouteTripView, ViewContext } from '../../src/live/views.ts';
import { routeView, stopView } from '../../src/live/views.ts';
import { Matcher } from '../../src/publisher-rt/match.ts';
import { noticesAtStop, noticesOnRoute, readNotices } from '../../src/publisher-rt/notices.ts';
import { readFeed } from '../../src/publisher-rt/read.ts';
import { PublisherTimetable } from '../../src/publisher-rt/timetable.ts';
import { ImportedLookup } from '../../src/timetables/directory.ts';
import { FEED_KEY, OPERATOR, ROUTE, extras, rtFile, spec } from '../publisher-feed.ts';
import { writeMergedFeeds } from '../timetable-file.ts';

const jst = (s: string): Date => new Date(`2026-12-25T${s}+09:00`);
const VISITOR = { uid: null };

describe('publishers\' live data in the live API', () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-publisher-'));
  const dbs: DatabaseSync[] = [];
  const open = (visibility: 'public' | 'invited_eta'): DatabaseSync => {
    const path = join(dir, `${visibility}.sqlite`);
    const operator = extras.operators.get(OPERATOR);
    assert.ok(operator);
    writeMergedFeeds(path, [spec], { ...extras, operators: new Map([[OPERATOR, { ...operator, defaultVisibility: visibility }]]) });
    const db = new DatabaseSync(path, { readOnly: true });
    dbs.push(db);
    return db;
  };
  let db: DatabaseSync;
  before(() => { db = open('public'); });
  after(() => { for (const d of dbs) d.close(); rmSync(dir, { recursive: true, force: true }); });

  const context = (now: Date, tu: Record<string, unknown>[], vp: Record<string, unknown>[] = [], file = db, alerts: Record<string, unknown>[] = []): ViewContext => {
    const snapshot: LiveSnapshot = {
      loadedAt: now, operators: [], routes: [], stops: [], patterns: [], patternStops: [], trips: [], instances: [],
      staffRoles: [], driverVehicles: [], memberships: [], audienceRoutes: [], tripAudiences: [], subscriptions: [], followedStops: [],
      routeSlugHistory: [], stopSlugHistory: [], readableNames: [], printSheets: [], publicCodes: [], catalogVersions: [], importedOperatorIds: [OPERATOR],
    };
    const trips = [...new Matcher(new PublisherTimetable(() => file)).match(FEED_KEY, 'Asia/Tokyo', {
      tripUpdates: readFeed(rtFile(now, tu.map((tripUpdate) => ({ tripUpdate })))), vehiclePositions: readFeed(rtFile(now, vp.map((vehicle) => ({ vehicle })))),
    }, now).trips.values()];
    const timetable = new PublisherTimetable(() => file);
    const notices = readNotices(FEED_KEY, readFeed(rtFile(now, alerts.map((alert) => ({ alert })))), timetable);
    return {
      dir: new Directory(snapshot, new ImportedLookup(() => file)), runtime: () => undefined, fix: () => undefined, atStartStop: () => undefined,
      publisher: {
        ofRoute: (id) => trips.filter((t) => t.pattern.routeId === id), atStop: (id) => trips.filter((t) => t.pattern.stops.some((s) => s.stopId === id)),
        noticesOfRoute: (id) => noticesOnRoute(notices, id, now.getTime(), () => timetable.tripCount(FEED_KEY, 'R1')),
        noticesAtStop: (id, routes) => noticesAtStop(notices, id, routes, now.getTime()),
      },
      now, staleAfterS: 120, routeWindowS: 3600,
    };
  };
  const late = { trip: { tripId: 'T1' }, stopTimeUpdate: [{ stopSequence: 10, arrival: { delay: 120 } }] };
  const bus = (now: Date) => ({ trip: { tripId: 'T1' }, position: { latitude: 36.715, longitude: 137.215, bearing: 45, speed: 5 }, timestamp: now.getTime() / 1000 });

  it('lists the run on its route: delay, times ahead, stops behind, the bus', () => {
    const now = jst('08:13:00');
    const v = routeView(context(now, [late], [bus(now)]), VISITOR, ROUTE, 'live');
    assert.equal(v?.trips.length, 1);
    const t = v.trips[0] as RouteTripView;
    assert.equal(t.id, `${FEED_KEY}:T1@2026-12-25`);
    assert.equal(t.tripId, `${FEED_KEY}:T1`);
    assert.equal(t.status, 'active');
    assert.equal(t.delayS, 120);
    assert.equal(t.scheduledStart, jst('08:00:00').toISOString());
    assert.deepEqual(t.stops?.map((s) => [s.sequence, s.stop?.name.ja, s.state, s.eta]), [
      [1, '駅前', 'passed', null], [5, '市役所', 'passed', null], [10, '病院', 'upcoming', jst('08:22:00').toISOString()], [15, '駅前', 'upcoming', jst('08:32:00').toISOString()],
    ]);
    assert.deepEqual(t.vehicle, { lon: 137.215, lat: 36.715, heading: 45, speedKmh: 18, accuracyM: null, recordedAt: now.toISOString() });
  });

  it('says a late departure before it, without a position', () => {
    const now = jst('07:50:00');
    const v = routeView(context(now, [{ trip: { tripId: 'T1' }, stopTimeUpdate: [{ stopSequence: 1, departure: { delay: 300 } }, { stopSequence: 5, scheduleRelationship: 1 }] }], [bus(now)]), VISITOR, ROUTE);
    const t = v?.trips[0];
    assert.equal(t?.status, 'planned');
    assert.equal(t.vehicle, null);
    assert.equal(t.stops?.[0]?.eta, jst('08:05:00').toISOString());
    assert.equal(t.stops[1]?.skipped, true);
    assert.equal(t.stops[1].eta, null);
  });

  it('shows a cancelled run without times ahead', () => {
    const t = routeView(context(jst('07:50:00'), [{ trip: { tripId: 'T1', scheduleRelationship: 3 } }]), VISITOR, ROUTE)?.trips[0];
    assert.equal(t?.status, 'cancelled');
    assert.ok(t.stops?.every((s) => s.eta === null));
  });

  it('keeps runs of later today out of the live part, and stops out of the day part', () => {
    const later = { trip: { tripId: 'T2' }, stopTimeUpdate: [{ stopSequence: 1, departure: { delay: 0 } }] };
    const ctx = context(jst('07:30:00'), [late, later]);
    assert.deepEqual(routeView(ctx, VISITOR, ROUTE, 'live')?.trips.map((t) => t.tripId), [`${FEED_KEY}:T1`]);
    const day = routeView(ctx, VISITOR, ROUTE, 'day');
    assert.deepEqual(day?.trips.map((t) => t.tripId), [`${FEED_KEY}:T1`, `${FEED_KEY}:T2`]);
    assert.ok(day.trips.every((t) => !('stops' in t)));
  });

  it('a stop has both visits of a loop, by time', () => {
    const v = stopView(context(jst('08:12:00'), [late]), VISITOR, `${FEED_KEY}:S1`);
    assert.deepEqual(v?.arrivals.map((a) => [a.tripId, a.sequence, a.state, a.eta]), [
      [`${FEED_KEY}:T1`, 1, 'passed', null], [`${FEED_KEY}:T1`, 15, 'upcoming', jst('08:32:00').toISOString()],
    ]);
    assert.deepEqual(v.routes.map((r) => r.id), [ROUTE]);
  });

  const closed = (informedEntity: Record<string, unknown>[]) => ({
    activePeriod: [{ start: jst('00:00:00').getTime() / 1000, end: jst('23:00:00').getTime() / 1000 }], informedEntity, descriptionText: { translation: [{ text: '病院は止まりません', language: 'ja' }] },
  });

  it('gives the publisher\'s notices on the route and at its stops, but not in the day part', () => {
    const ctx = context(jst('08:12:00'), [], [], db, [closed([{ routeId: 'R1' }])]);
    const [n] = routeView(ctx, VISITOR, ROUTE)?.notices ?? [];
    assert.deepEqual([n?.title, n?.body, n?.url, n?.endsAt], [{}, { ja: '病院は止まりません' }, {}, jst('23:00:00').toISOString()]);
    assert.equal(routeView(ctx, VISITOR, ROUTE, 'live')?.notices?.length, 1);
    assert.ok(!('notices' in (routeView(ctx, VISITOR, ROUTE, 'day') ?? {})));
    assert.deepEqual(stopView(ctx, VISITOR, `${FEED_KEY}:S1`)?.notices?.map((x) => x.routeIds), [[ROUTE]]);
    assert.ok(!('notices' in (routeView(context(jst('08:12:00'), []), VISITOR, ROUTE) ?? {})), 'no empty list');
  });

  it('names the trips, or only the stop, a notice is about', () => {
    const some = context(jst('08:12:00'), [], [], db, [closed([{ trip: { tripId: 'T1' } }, { trip: { tripId: 'T2' } }])]);
    assert.deepEqual(routeView(some, VISITOR, ROUTE)?.notices?.[0]?.tripIds, [`${FEED_KEY}:T1`, `${FEED_KEY}:T2`]);
    const all = context(jst('08:12:00'), [], [], db, [closed(['T1', 'T2', 'N1'].map((tripId) => ({ trip: { tripId } })))]);
    assert.equal(routeView(all, VISITOR, ROUTE)?.notices?.[0]?.tripIds, undefined);
    const stop = context(jst('08:12:00'), [], [], db, [closed([{ stopId: 'S3' }])]);
    assert.equal(stopView(stop, VISITOR, `${FEED_KEY}:S3`)?.notices?.length, 1);
    assert.equal(stopView(stop, VISITOR, `${FEED_KEY}:S1`)?.notices, undefined);
    assert.equal(routeView(stop, VISITOR, ROUTE)?.notices?.length, 1);
  });

  it('shows nothing of a route the viewer may not see', () => {
    const now = jst('08:12:00');
    const hidden = open('invited_eta');
    const ctx = context(now, [late], [bus(now)], hidden, [closed([{ agencyId: '1' }])]);
    assert.deepEqual(ctx.dir.access.visibleRoutesAt(null, `${FEED_KEY}:S1`), []);
    assert.equal(routeView(ctx, VISITOR, ROUTE), null);
    assert.equal(stopView(ctx, VISITOR, `${FEED_KEY}:S1`), null);
  });
});
