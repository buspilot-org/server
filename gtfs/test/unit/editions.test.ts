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
import type { Manifest } from '../../src/timetables.ts';
import { MAX_UNCHECKED_FILES, earlierFiles, uncheckedFeeds } from '../../src/timetables.ts';
import { minimalFeed } from '../zipbuilder.ts';

const KEY = '9000020281000-editions';
const dir = mkdtempSync(join(tmpdir(), 'editions-test-'));
after(() => { rmSync(dir, { recursive: true, force: true }); });

interface R { id: string; name?: string; stops?: string[]; from: string; to: string; days?: string; start?: string;
  /** The stops of a second trip, `u-<route id>`. */
  also?: string[];
  /** The trip's id, instead of `t-<route id>`. */
  trip?: string }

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
    'routes.txt': `route_id,agency_id,route_long_name,route_type\n${routes.filter((r, i) => routes.findIndex((x) => x.id === r.id) === i).map((r) => `${r.id},A,${r.name ?? '循環線'},3`).join('\n')}\n`,
    'calendar.txt': `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${
      routes.map((r) => `c-${r.trip ?? r.id},${DAYS[r.days ?? 'daily'] ?? ''},${r.from.replaceAll('-', '')},${r.to.replaceAll('-', '')}`).join('\n')}\n`,
    'calendar_dates.txt': 'service_id,date,exception_type\n',
    'trips.txt': `route_id,service_id,trip_id\n${routes.map((r) => `${r.id},c-${r.trip ?? r.id},${r.trip ?? `t-${r.id}`}${r.also ? `\n${r.id},c-${r.id},u-${r.id}` : ''}`).join('\n')}\n`,
    'stop_times.txt': `trip_id,arrival_time,departure_time,stop_id,stop_sequence\n${routes.flatMap((r) =>
      [['t', r.stops ?? ['S1', 'S2']], ['u', r.also ?? []]].flatMap(([trip, stops]) => (stops as string[]).map((s, i) =>
        `${trip === 't' && r.trip ? r.trip : `${String(trip)}-${r.id}`},${time(r.start ?? '08', i)},${time(r.start ?? '08', i)},${s},${String(i + 1)}`))).join('\n')}\n`,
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
  planMoves(follows, joined, KEY, now, old ? [old] : [], jst(at));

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
    const f = feed([{ id: 'A_20261201', from: '2026-12-01', to: '2026-12-27', days: 'weekdays' }, { id: 'A_20261226', from: '2026-12-26', to: '2027-03-31' }]);
    assert.equal(nextOf(f, 'A_20261201'), 'A_20261226');
  });

  it('tells parallel routes of one name apart by their ids without the date, and never guesses', () => {
    const f = feed([DEC, JAN, { ...DEC, id: 'R2_20261202' }, { ...JAN, id: 'R2_20261229' }]);
    assert.equal(nextOf(f, 'R1_20261202'), 'R1_20261229');
    assert.equal(nextOf(f, 'R2_20261202'), 'R2_20261229');
    assert.equal(nextOf(feed([DEC, JAN, { ...JAN, id: 'R1_20261230' }]), DEC.id), null, 'two could be the next');
    const two = feed([DEC, { ...DEC, id: 'R1_20261201' }, JAN]);
    assert.equal(nextOf(two, DEC.id), null, 'two could be the previous one');
    assert.equal(nextOf(two, 'R1_20261201'), null);
  });

  it('is none for a route whose id has no date, or differs in more than that (server#504)', () => {
    const main: R = { ...DEC, id: 'MAIN' };
    const holidays: R = { ...JAN, id: 'HOL', to: '2027-01-03' };
    assert.equal(nextOf(feed([main, holidays]), 'MAIN'), null);
    assert.equal(nextOf(feed([DEC, { ...JAN, id: 'R2_20261229' }]), DEC.id), null);
    assert.equal(nextOf(feed([DEC, holidays]), DEC.id), null);
    assert.equal(editionAfterLeaving('MAIN', feed([main]).editions, feed([holidays]).editions), null);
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
    assert.equal(editionAfterLeaving(DEC.id, before, feed([JAN, { ...JAN, id: 'R1_20261230' }]).editions), null, 'two new ones');
    const twin: R = { ...DEC, id: 'R1_20261201' };
    assert.equal(editionAfterLeaving(DEC.id, feed([DEC, twin]).editions, feed([{ ...JAN, id: twin.id }]).editions), null, 'one that was there at the same time');
    assert.equal(editionAfterLeaving(DEC.id, feed([DEC, twin]).editions, feed([JAN]).editions), null, 'two left');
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
    assert.deepEqual(followChanges(p.follows, p.joined, now.view, [old.view]), { changes: [], goneRouteRefs: [] });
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
    assert.equal(followChanges(p.follows, p.joined, now.view, [old.view]).changes[0]?.reason, 'route_removed');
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

  it('keeps riders on a route with a stable id that pauses for another one (server#504)', () => {
    const main: R = { ...DEC, id: 'MAIN' };
    const holidays: R = { ...JAN, id: 'HOL', to: '2027-01-03' };
    const f = follow('routes', { routeRefs: [ref('MAIN')] });
    const trip = follow('trip', { tripRef: ref('t-MAIN') });
    const paused = feed([main, holidays]);
    for (const at of ['2026-12-20T04:00', '2026-12-30T04:00']) {
      const p = plan([f, trip], paused, at, null, [ref('MAIN')]);
      assert.deepEqual([p.moves, p.joinedMoves, p.joined], [[], [], [ref('MAIN')]], at);
    }
    // So they are there when the route is back.
    const back = feed([{ ...main, to: '2027-03-31' }, holidays]);
    assert.deepEqual(followChanges(plan([f, trip], back, '2027-01-04T04:00', paused).follows, [], back.view, [paused.view]).changes, []);
  });

  it('moves a departure to one of another id only in a later edition of the route, or if both have a date', () => {
    const at = '2026-12-29T04:00';
    // One route, two trips: `t-…` until the 28th, then the other.
    const oneRoute = (a: string, b: string) => {
      const f = feed([{ ...DEC, trip: a }, { ...JAN, id: DEC.id, trip: b }]);
      return plan([follow('trip', { tripRef: ref(a) })], f, at).moves.map((m) => m.to_trip);
    };
    assert.deepEqual(oneRoute('morning', 'holiday'), [], 'the first can come back');
    assert.deepEqual(oneRoute('a_20261202', 'b'), []);
    assert.deepEqual(oneRoute('a_10_20261202', 'a_11_20261229'), [ref('a_11_20261229')]);
    // Numbered anew with each edition of the route, as some publishers do.
    const numbered = feed([{ ...DEC, trip: '10400' }, { ...JAN, trip: '11546' }]);
    assert.deepEqual(plan([follow('trip', { tripRef: ref('10400') })], numbered, at).moves.map((m) => m.to_trip), [ref('11546')]);
  });
});

describe('two follows of one phone in two editions (server#505)', () => {
  const FEB: R = { id: 'R1_20270402', from: '2027-04-02', to: '2027-06-30' };
  const of = (id: string, routes: string[], more: Partial<RefFollow> = {}) => follow('routes', { id, deviceId: 'phone', routeRefs: routes.map(ref), ...more });
  const f = feed([DEC, JAN, FEB]);
  const before = '2026-12-20T04:00';
  const over = '2026-12-30T04:00';

  it('the later edition stays with the follow that has it, and the other goes when its own is over', () => {
    const two = [of('dec', [DEC.id]), of('jan', [JAN.id])];
    const p = plan(two, f, before);
    assert.deepEqual(p.moves, [{ id: 'jan', add_routes: [ref(FEB.id)], drop_routes: [] }], 'only the later one goes on');
    const q = plan(p.follows, f, over);
    assert.deepEqual(q.moves, [{ id: 'dec', drop_routes: [ref(DEC.id)], covered_by: [ref(JAN.id), ref(FEB.id)] }]);
    assert.deepEqual(q.follows.map((x) => x.id), ['jan']);
    assert.deepEqual(followChanges(q.follows, [], f.view, []).changes, [], 'and nothing is ended with a notice');
  });

  it('its other routes stay', () => {
    const g = feed([DEC, JAN, { id: 'R9', name: '公園線', from: '2026-12-01', to: '2027-03-31' }]);
    assert.deepEqual(plan([of('dec', [DEC.id, 'R9']), of('jan', [JAN.id])], g, over).moves, [{ id: 'dec', add_routes: [], drop_routes: [ref(DEC.id)] }]);
  });

  it('when the first edition left the feed as well', () => {
    assert.deepEqual(plan([of('dec', [DEC.id]), of('jan', [JAN.id])], feed([JAN]), over, feed([DEC, JAN])).moves, [{ id: 'dec', drop_routes: [ref(DEC.id)], covered_by: [ref(JAN.id)] }]);
  });

  it('never both: each of several goes to a later one, the latest stays', () => {
    const three = [of('dec', [DEC.id]), of('jan', [JAN.id]), of('feb', [FEB.id])];
    const p = plan(three, f, '2027-04-10T04:00');
    assert.deepEqual(p.follows.map((x) => x.id), ['feb']);
    assert.deepEqual(p.moves.map((m) => m.covered_by), [[ref(JAN.id), ref(FEB.id)], [ref(FEB.id)]]);
  });

  it('also when the later edition is issued again under another date', () => {
    const again: R = { ...JAN, id: 'R1_20261230', from: '2026-12-30' };
    const now = feed([DEC, again]);
    const p = plan([of('dec', [DEC.id]), of('jan', [JAN.id])], now, before, feed([DEC, JAN]));
    assert.deepEqual(p.moves, [{ id: 'jan', add_routes: [ref(again.id)], drop_routes: [ref(JAN.id)] }]);
    assert.deepEqual(plan(p.follows, now, over).moves, [{ id: 'dec', drop_routes: [ref(DEC.id)], covered_by: [ref(again.id)] }]);
    // Both left at once: the later one goes on first, then the other goes.
    assert.deepEqual(plan([of('dec', [DEC.id]), of('jan', [JAN.id])], feed([again]), over, feed([DEC, JAN])).moves, [
      { id: 'jan', add_routes: [ref(again.id)], drop_routes: [ref(JAN.id)] },
      { id: 'dec', drop_routes: [ref(DEC.id)], covered_by: [ref(again.id)] },
    ]);
  });

  it('two departures that would move to the same one', () => {
    const trip = (id: string, t: string) => follow('trip', { id, deviceId: 'phone', tripRef: ref(t) });
    const g = feed([DEC, { ...JAN, to: '2027-01-03' }, { ...JAN, id: 'R1_20270104', from: '2027-01-04' }]);
    // No check ran over the holidays.
    assert.deepEqual(plan([trip('dec', `t-${DEC.id}`), trip('jan', `t-${JAN.id}`)], g, '2027-01-05T04:00').moves, [
      { id: 'jan', from_trip: ref(`t-${JAN.id}`), to_trip: ref('t-R1_20270104') },
      { id: 'dec', from_trip: ref(`t-${DEC.id}`), covered_by: [ref('t-R1_20270104')] },
    ]);
  });

  it('two of the same edition stay two, as the rider made them', () => {
    const p = plan([of('a', [DEC.id]), of('b', [DEC.id])], f, over);
    assert.deepEqual(p.follows.map((x) => x.routeRefs), [[ref(JAN.id), ref(FEB.id)], [ref(JAN.id), ref(FEB.id)]]);
  });

  it('not where the other one is of another phone or stop, for fewer days, or muted', () => {
    const goesOn = (dec: Partial<RefFollow>, jan: Partial<RefFollow>): boolean =>
      plan([of('dec', [DEC.id], dec), of('jan', [JAN.id], jan)], f, over).follows.find((x) => x.id === 'dec')?.routeRefs.includes(ref(JAN.id)) === true;
    assert.equal(goesOn({}, { deviceId: 'other' }), true);
    assert.equal(goesOn({}, { stopRef: ref('S2') }), true);
    assert.equal(goesOn({}, { weekdays: 0b11111 }), true, 'the weekend would be lost');
    assert.equal(goesOn({ weekdays: 0b1100000 }, { weekdays: 0b11111 }), true);
    assert.equal(goesOn({}, { onDate: '2026-12-31' }), true);
    assert.equal(goesOn({}, { mutedUntil: jst('2026-12-31T00:00') }), true);
    assert.equal(goesOn({}, { weekdays: 127 }), false, 'every day');
    assert.equal(goesOn({ weekdays: 0b1 }, { weekdays: 0b11111 }), false);
    assert.equal(goesOn({ onDate: '2026-12-31' }, { weekdays: 0b1000 }), false, 'a Thursday');
    assert.equal(goesOn({ onDate: '2026-12-31' }, { weekdays: 0b10000 }), true);
    assert.equal(goesOn({}, { mutedUntil: jst('2026-12-29T00:00') }), false, 'no longer muted');
  });

  it('of one departure the same way', () => {
    const trip = (id: string, t: string) => follow('trip', { id, deviceId: 'phone', tripRef: ref(t) });
    const p = plan([trip('dec', `t-${DEC.id}`), trip('jan', `t-${JAN.id}`)], f, over);
    assert.deepEqual(p.moves, [{ id: 'dec', from_trip: ref(`t-${DEC.id}`), covered_by: [ref(`t-${JAN.id}`)] }]);
    assert.deepEqual(p.follows.map((x) => x.id), ['jan']);
    assert.equal(plan([trip('dec', `t-${DEC.id}`), { ...trip('jan', `t-${JAN.id}`), deviceId: 'other' }], f, over).follows.length, 2);
  });
});

describe('several earlier files (server#506)', () => {
  it('each route goes on from the newest one that has it', () => {
    const first = feed([DEC]);
    const second = feed([JAN]);
    const now = feed([{ id: 'R1_20270402', from: '2027-04-02', to: '2027-06-30' }]);
    const p = planMoves([follow('routes', { routeRefs: [ref(JAN.id)] }), follow('trip', { id: 't', tripRef: ref(`t-${JAN.id}`) })],
      [], KEY, now, [first, second], jst('2027-04-02T04:00'));
    assert.deepEqual(p.moves.map((m) => m.add_routes ?? m.to_trip), [[ref('R1_20270402')], ref('t-R1_20270402')]);
    const { changes } = followChanges([follow('routes', { routeRefs: [ref(DEC.id)] })], [], now.view, [second.view, first.view]);
    assert.deepEqual(changes[0]?.route_names, { [ref(DEC.id)]: { ja: '循環線' } });
  });

  it('the manifest remembers those of the feeds not checked, and of the ones missing', () => {
    const earlier = earlierFiles({ feeds: [{ key: 'a', file: 'a2' }, { key: 'b', file: 'b1' }, { key: 'c', file: 'c1' }], unchecked: [{ key: 'a', files: ['a1'] }, { key: 'd', files: ['d1'] }] } as unknown as Manifest);
    assert.deepEqual([...earlier], [['a', ['a2', 'a1']], ['b', ['b1']], ['c', ['c1']], ['d', ['d1']]]);
    const files = new Map([['a', 'a3'], ['b', 'b2'], ['e', 'e1']]);
    assert.deepEqual(uncheckedFeeds(earlier, new Set(['a']), files), [{ key: 'a', files: ['a2', 'a1'] }, { key: 'c', files: ['c1'] }, { key: 'd', files: ['d1'] }]);
    assert.deepEqual(uncheckedFeeds(earlier, new Set(['b', 'e']), new Map([['a', 'a3'], ['b', 'b1'], ['c', 'c1'], ['d', 'd1'], ['e', 'e1']])), [], 'nothing to compare with');
    const many = new Map([['a', ['7', '6', '5', '4', '3', '2', '1']]]);
    const files5 = uncheckedFeeds(many, new Set(), new Map())[0]?.files;
    assert.equal(files5?.length, MAX_UNCHECKED_FILES);
    assert.deepEqual([files5[0], files5.at(-1)], ['7', '1'], 'with the last one that was checked');
  });
});
