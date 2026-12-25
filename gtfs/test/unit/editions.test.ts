/**
 * Editions of a route and moving riders to the next one (server#498,
 * editions.ts and moves.ts), on a feed that dates its route and trip ids.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { FeedEditions, editionAfterLeaving, undated } from '../../src/editions.ts';
import { openFeed } from '../../src/feed.ts';
import type { RefFollow } from '../../src/follows.ts';
import { FeedView, followChanges } from '../../src/follows.ts';
import { buildModel } from '../../src/model.ts';
import type { FeedState } from '../../src/moves.ts';
import { MAX_ROUTES_PER_FOLLOW, planMoves } from '../../src/moves.ts';
import { refOf } from '../../src/refs.ts';
import { writeFeedFile } from '../../src/sqlite.ts';
import { minimalFeed } from '../zipbuilder.ts';

const KEY = '9000020281000-editions';
const dir = mkdtempSync(join(tmpdir(), 'editions-test-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });

interface R { id: string; name?: string; stops?: string[]; from: string; to: string; days?: string; start?: string;
  /** The stops of a second trip, `u-<route id>`. */
  also?: string[] }

const DAYS: Record<string, string> = { weekdays: '1,1,1,1,1,0,0', saturday: '0,0,0,0,0,1,0', daily: '1,1,1,1,1,1,1' };
let n = 0;

/** A feed of routes with one trip each (`t-<route id>`), S1 → S2 at 08:00 unless said. */
function feed(routes: R[]): FeedState {
  const name = `f${String(n++)}`;
  const path = join(dir, `${name}.sqlite`);
  const time = (start: string, i: number) => `${start}:${String(i * 5).padStart(2, '0')}:00`;
  writeFeedFile(path, {
    key: KEY, organizationId: 'org', feedId: 'editions', prefId: 43, versionId: name, fileUid: name, name: { ja: 'Test Bus' },
    timezone: 'Asia/Tokyo', operatorPgId: null,
  }, buildModel(openFeed(minimalFeed({
    'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\nS1,駅前,34.70000,135.20000\nS2,市役所,34.71000,135.21000\nS3,病院,34.72000,135.22000\n',
    'routes.txt': `route_id,agency_id,route_long_name,route_type\n${routes.map((r) => `${r.id},A,${r.name ?? '循環線'},3`).join('\n')}\n`,
    'calendar.txt': `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${
      routes.map((r) => `c-${r.id},${DAYS[r.days ?? 'daily'] ?? ''},${r.from.replaceAll('-', '')},${r.to.replaceAll('-', '')}`).join('\n')}\n`,
    'calendar_dates.txt': 'service_id,date,exception_type\n',
    'trips.txt': `route_id,service_id,trip_id\n${routes.map((r) => `${r.id},c-${r.id},t-${r.id}${r.also ? `\n${r.id},c-${r.id},u-${r.id}` : ''}`).join('\n')}\n`,
    'stop_times.txt': `trip_id,arrival_time,departure_time,stop_id,stop_sequence\n${routes.flatMap((r) =>
      [['t', r.stops ?? ['S1', 'S2']], ['u', r.also ?? []]].flatMap(([trip, stops]) => (stops as string[]).map((s, i) =>
        `${String(trip)}-${r.id},${time(r.start ?? '08', i)},${time(r.start ?? '08', i)},${s},${String(i + 1)}`))).join('\n')}\n`,
  }))), { routes: new Map(), stops: new Map(), shapes: new Map(), calendars: new Map(), patterns: new Map(), trips: new Map() });
  const db = new DatabaseSync(path, { readOnly: true });
  const view = new FeedView(db, KEY);
  assert.ok(view.feed);
  return { view, editions: new FeedEditions(db, view.feed) };
}

const DEC: R = { id: 'R1_20261202', from: '2026-12-02', to: '2026-12-28' };
const JAN: R = { id: 'R1_20261229', from: '2026-12-29', to: '2027-04-01' };
const nextOf = (f: FeedState, id: string): string | null => {
  const e = f.editions.route(id);
  return e ? f.editions.next(e)?.gtfsId ?? null : null;
};

const ref = (id: string) => refOf(KEY, id);
const follow = (scope: RefFollow['scope'], more: Partial<RefFollow> = {}): RefFollow =>
  ({ id: 'f', scope, stopRef: ref('S1'), tripRef: null, routeRefs: [], ...more });
const jst = (at: string) => new Date(`${at}:00+09:00`);
const plan = (follows: RefFollow[], now: FeedState, at: string, old: FeedState | null = null, joined: string[] = []) =>
  planMoves(follows, joined, KEY, now, old, jst(at));

describe('the next edition of a route', () => {
  it('has the same name and stops, and starts after the last day', () => {
    const f = feed([DEC, JAN]);
    assert.equal(nextOf(f, DEC.id), JAN.id);
    assert.equal(nextOf(f, JAN.id), null);
  });

  it('goes from one to the next over several, also where one does not run at the year-end', () => {
    const f = feed([DEC, { id: 'R1_20261229', from: '2026-12-29', to: '2027-01-03' }, { id: 'R1_20270104', from: '2027-01-04', to: '2027-04-01' }]);
    assert.deepEqual(f.editions.later(DEC.id).map((e) => e.gtfsId), ['R1_20261229', 'R1_20270104']);
  });

  it('is none of another name, other stops, the other way, the same time or much later', () => {
    assert.equal(nextOf(feed([DEC, { ...JAN, name: '公園線' }]), DEC.id), null);
    assert.equal(nextOf(feed([DEC, { ...JAN, stops: ['S1', 'S3'] }]), DEC.id), null);
    assert.equal(nextOf(feed([DEC, { ...JAN, stops: ['S2', 'S1'] }]), DEC.id), null);
    assert.equal(nextOf(feed([DEC, { ...JAN, from: '2026-12-28' }]), DEC.id), null, 'one day in both');
    assert.equal(nextOf(feed([DEC, { ...JAN, from: '2027-02-01' }]), DEC.id), null, 'more than 31 days later');
  });

  it('counts service days, not the calendar\'s range', () => {
    // Weekdays until Friday 25 December, though its calendar ends on Sunday the 27th.
    const f = feed([{ id: 'A', from: '2026-12-01', to: '2026-12-27', days: 'weekdays' }, { id: 'B', from: '2026-12-26', to: '2027-03-31' }]);
    assert.equal(nextOf(f, 'A'), 'B');
  });

  it('tells parallel routes of one name apart by their ids without the date, and never guesses', () => {
    const f = feed([DEC, JAN, { ...DEC, id: 'R2_20261202' }, { ...JAN, id: 'R2_20261229' }]);
    assert.equal(nextOf(f, 'R1_20261202'), 'R1_20261229');
    assert.equal(nextOf(f, 'R2_20261202'), 'R2_20261229');
    assert.equal(nextOf(feed([DEC, { ...JAN, id: 'X' }, { ...JAN, id: 'Y' }]), DEC.id), null, 'two could be the next');
    const two = feed([{ ...DEC, id: 'X' }, { ...DEC, id: 'Y' }, JAN]);
    assert.equal(nextOf(two, 'X'), null, 'two could be the previous one');
    assert.equal(nextOf(two, 'Y'), null);
  });

  it('reads only whole dates in ids', () => {
    assert.equal(undated('10020_3422_2_20261229'), '10020_3422_2_*');
    assert.equal(undated('120261229'), '120261229');
    assert.equal(undated('20261399'), '20261399');
  });

  it('of a route that left the feed: known before, or new with the file', () => {
    const old = feed([DEC, JAN]).editions;
    assert.equal(editionAfterLeaving(DEC.id, old, feed([JAN]).editions)?.gtfsId, JAN.id);
    const before = feed([{ ...DEC, to: '2027-03-31' }]).editions;
    assert.equal(editionAfterLeaving(DEC.id, before, feed([JAN]).editions)?.gtfsId, JAN.id, 'the old file had planned longer');
    assert.equal(editionAfterLeaving(DEC.id, before, feed([{ ...JAN, id: 'X' }, { ...JAN, id: 'Y' }]).editions), null, 'two new ones');
    const parallel = feed([{ ...DEC, id: 'X' }, { ...JAN, id: 'Z' }]).editions;
    assert.equal(editionAfterLeaving('X', feed([{ ...DEC, id: 'X' }, { ...DEC, id: 'Z' }]).editions, parallel), null, 'one that was there at the same time');
    assert.equal(editionAfterLeaving('X', feed([{ ...DEC, id: 'X' }, { ...DEC, id: 'Y' }]).editions, feed([JAN]).editions), null, 'two left');
    // R2 is still there, and goes on in its own next edition.
    const two = feed([DEC, { ...DEC, id: 'R2_20261202' }]).editions;
    assert.equal(editionAfterLeaving(DEC.id, two, feed([{ ...DEC, id: 'R2_20261202' }, { ...JAN, id: 'R2_20261229' }]).editions), null, 'the next edition of one that stays');
    assert.equal(editionAfterLeaving(DEC.id, two, feed([{ ...DEC, id: 'R2_20261202' }, JAN]).editions)?.gtfsId, JAN.id, 'its own, beside one that stays');
  });
});

describe('moving riders to the next edition', () => {
  it('adds it before it starts, and takes the old one off once it is over', () => {
    const f = feed([DEC, JAN]);
    const routes = follow('routes', { routeRefs: [ref(DEC.id)] });
    const before = plan([routes], f, '2026-12-20T04:00', null, [ref(DEC.id)]);
    assert.deepEqual(before.moves, [{ id: 'f', add_routes: [ref(JAN.id)], drop_routes: [] }]);
    assert.deepEqual(before.joinedMoves, [{ route_ref: ref(DEC.id), add_routes: [ref(JAN.id)], drop: false }]);

    const both = follow('routes', { routeRefs: [ref(DEC.id), ref(JAN.id)] });
    assert.deepEqual(plan([both], f, '2026-12-29T04:00').moves, [], 'the last buses can run after midnight');
    assert.deepEqual(plan([both], f, '2026-12-30T04:00').moves, [{ id: 'f', add_routes: [], drop_routes: [ref(DEC.id)] }]);
    assert.deepEqual(plan([follow('routes', { routeRefs: [ref(JAN.id)] })], f, '2026-12-30T04:00').moves, []);
    assert.deepEqual(plan([follow('stop')], f, '2026-12-20T04:00').moves, []);
  });

  it('skips an edition that is over already', () => {
    const f = feed([DEC, { id: 'R1_20261229', from: '2026-12-29', to: '2027-01-03' }, { id: 'R1_20270104', from: '2027-01-04', to: '2027-04-01' }]);
    const p = plan([follow('routes', { routeRefs: [ref(DEC.id)] })], f, '2027-01-10T04:00', null, [ref(DEC.id)]);
    assert.deepEqual(p.moves, [{ id: 'f', add_routes: [ref('R1_20270104')], drop_routes: [ref(DEC.id)] }]);
    assert.deepEqual(p.joined, [ref('R1_20270104')]);
  });

  it('moves a follow whose route left, so nothing is ended', () => {
    const old = feed([DEC, JAN]);
    const now = feed([JAN]);
    const f = follow('routes', { routeRefs: [ref(DEC.id)] });
    const p = plan([f], now, '2026-12-27T04:00', old, [ref(DEC.id)]);
    assert.deepEqual(p.moves, [{ id: 'f', add_routes: [ref(JAN.id)], drop_routes: [ref(DEC.id)] }]);
    assert.deepEqual(followChanges(p.follows, p.joined, now.view, old.view), { changes: [], goneRouteRefs: [] });
    assert.deepEqual(plan([f], now, '2026-12-27T04:00').moves, [], 'not without the previous file');
    // Followed already: only taken off.
    assert.deepEqual(plan([follow('routes', { routeRefs: [ref(DEC.id), ref(JAN.id)] })], now, '2026-12-27T04:00', old).moves,
      [{ id: 'f', add_routes: [], drop_routes: [ref(DEC.id)] }]);
  });

  it('leaves a follow to end with a notice where the next edition does not stop there', () => {
    // The way that stops at S1 is given up; another line still stops there.
    const line = { ...JAN, stops: ['S3', 'S2'] };
    const other: R = { id: 'R9', name: '公園線', from: '2026-12-01', to: '2027-03-31' };
    const old = feed([{ ...DEC, also: ['S3', 'S2'] }, other]);
    const now = feed([line, other]);
    assert.equal(editionAfterLeaving(DEC.id, old.editions, now.editions)?.gtfsId, JAN.id);
    const p = plan([follow('routes', { routeRefs: [ref(DEC.id)] })], now, '2026-12-30T04:00', old);
    assert.deepEqual(p.moves, []);
    assert.equal(followChanges(p.follows, p.joined, now.view, old.view).changes[0]?.reason, 'route_removed');
  });

  it('keeps to the most routes a follow can have', () => {
    const many = Array.from({ length: MAX_ROUTES_PER_FOLLOW }, (_, i) => `L${String(i)}`);
    const f = feed(many.flatMap((l) => [{ ...DEC, id: `${l}_20261202`, name: l }, { ...JAN, id: `${l}_20261229`, name: l }]));
    const all = follow('routes', { routeRefs: many.map((l) => ref(`${l}_20261202`)) });
    assert.deepEqual(plan([all], f, '2026-12-20T04:00').moves, [], 'full');
    const [m] = plan([all], f, '2026-12-30T04:00').moves;
    assert.equal(m?.add_routes?.length, MAX_ROUTES_PER_FOLLOW);
    assert.equal(m.drop_routes?.length, MAX_ROUTES_PER_FOLLOW);
  });

  it('takes a route off only for its next edition, however many others there are to add', () => {
    // 26 lines that paused on 20 December until 4 January, 24 that change on the 29th.
    const paused = Array.from({ length: 26 }, (_, i) => `P${String(i)}`);
    const others = Array.from({ length: 24 }, (_, i) => `L${String(i)}`);
    const f = feed([
      ...paused.flatMap((l) => [{ ...DEC, id: `${l}_20261202`, name: l, to: '2026-12-20' }, { ...JAN, id: `${l}_20270104`, name: l, from: '2027-01-04' }]),
      ...others.flatMap((l) => [{ ...DEC, id: `${l}_20261202`, name: l }, { ...JAN, id: `${l}_20261229`, name: l }]),
    ]);
    const p = plan([follow('routes', { routeRefs: [...paused, ...others].map((l) => ref(`${l}_20261202`)) })], f, '2026-12-23T04:00');
    assert.deepEqual(new Set(p.follows[0]?.routeRefs), new Set([...paused.map((l) => ref(`${l}_20270104`)), ...others.map((l) => ref(`${l}_20261202`))]));
  });

  it('moves the follow of one departure once its last bus was there', () => {
    const f = feed([DEC, JAN]);
    const trip = follow('trip', { tripRef: ref(`t-${DEC.id}`) });
    assert.deepEqual(plan([trip], f, '2026-12-28T04:00').moves, [], 'one more bus at 08:00');
    assert.deepEqual(plan([trip], f, '2026-12-29T04:00').moves, [{ id: 'f', from_trip: ref(`t-${DEC.id}`), to_trip: ref(`t-${JAN.id}`) }]);
    const left = plan([trip], feed([JAN]), '2026-12-20T04:00', f);
    assert.deepEqual(left.moves.map((m) => m.to_trip), [ref(`t-${JAN.id}`)], 'left before its last day');
  });

  it('not to a departure at another time, on other days, or for a day that is over', () => {
    const at = '2026-12-29T04:00';
    const trip = follow('trip', { tripRef: ref(`t-${DEC.id}`) });
    assert.deepEqual(plan([trip], feed([DEC, { ...JAN, start: '09' }]), at).moves, []);
    assert.deepEqual(plan([trip], feed([DEC, { ...JAN, days: 'weekdays' }]), at).moves, []);
    assert.deepEqual(plan([{ ...trip, onDate: '2026-12-28' }], feed([DEC, JAN]), at).moves, []);
    assert.deepEqual(plan([{ ...trip, onDate: '2026-12-28' }], feed([JAN]), '2026-12-27T04:00', feed([DEC, JAN])).moves, []);
    assert.equal(plan([{ ...trip, onDate: '2026-12-30' }], feed([JAN]), '2026-12-27T04:00', feed([{ ...DEC, to: '2027-03-31' }])).moves.length, 1);
  });
});
