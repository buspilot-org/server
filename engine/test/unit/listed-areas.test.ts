/**
 * Listed area files (server#113): the file format built from an Office
 * operator's rows, when the engine reads them again, and the HTTP answers.
 * What is listed is decided in the database: test/db/listed-areas.test.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { registerListedAreaRoutes } from '../../src/http/areas.ts';
import type { CatalogVersions } from '../../src/live/types.ts';
import { silentLogger } from '../../src/log.ts';
import type { ListedOperator } from '../../src/store/listed.ts';
import { buildListedAreas, textColorOn } from '../../src/timetables/listed-build.ts';
import { ListedAreas } from '../../src/timetables/listed.ts';
import { areaAt, areaOf, prefectureName } from '../../src/timetables/prefectures.ts';

const KOBE = { lon: 135.1955, lat: 34.6901 };
const TOYAMA = { lon: 137.2137, lat: 36.7013 };

function operator(over: Partial<ListedOperator> = {}): ListedOperator {
  return {
    id: 'op-1', slug: 'town', name: { ja: '町', en: 'Town' }, timezone: 'Asia/Tokyo', shownUntil: Infinity,
    routes: [{ id: 'r1', name: { ja: '本線' }, shortName: '本', color: '1b6ec2', textColor: null, type: 3, sortOrder: 0, fareKind: 'flat', fareYen: 200 }],
    stops: [
      { id: 's1', name: { ja: '駅前', 'ja-hrkt': 'えきまえ', en: 'Station', fr: 'Gare' }, ...KOBE, platform: '1' },
      { id: 's2', name: { ja: '病院' }, lon: KOBE.lon + 0.01, lat: KOBE.lat, platform: null },
    ],
    patterns: [{ id: 'p1', routeId: 'r1', direction: null, stops: [{ stopId: 's1', arrivalS: 0, departureS: 0 }, { stopId: 's2', arrivalS: 300, departureS: 330 }] }],
    calendars: [{ id: 'c1', weekdays: 31, start: '2026-12-01', end: '2027-03-31', exceptions: [], holidays: [], runsOnHolidays: false }],
    trips: [{ id: 't1', patternId: 'p1', calendarId: 'c1', startS: 25200, headsign: null }],
    ...over,
  };
}
interface File {
  v: number; area: { id: string; name: unknown }; provider: unknown;
  operators: Record<string, unknown>[]; routes: Record<string, unknown>[]; stops: Record<string, unknown>[];
  patterns: Record<string, unknown>[]; calendars: Record<string, unknown>[]; trips: Record<string, unknown>[];
}
function only(...operators: ListedOperator[]): File {
  const { areas } = buildListedAreas(operators);
  assert.equal(areas.length, 1);
  return JSON.parse(areas[0]?.json ?? '') as File;
}

describe('the prefecture of an operator', () => {
  it('is the one a place is in, or the nearest within reach of the coast', () => {
    assert.equal(areaAt(KOBE), 'jp-28');
    assert.equal(areaAt(TOYAMA), 'jp-16');
    assert.equal(areaAt({ lon: 135.2, lat: 34.62 }), 'jp-28', 'a pier just off the outline');
    assert.equal(areaAt({ lon: 11.57, lat: 48.14 }), null, 'not in Japan');
    assert.deepEqual(prefectureName('jp-28'), { ja: '兵庫県', en: 'Hyogo' });
  });
  it('is where most of its stops are', () => {
    assert.equal(areaOf([KOBE, TOYAMA, TOYAMA]), 'jp-16');
    assert.equal(areaOf([KOBE, TOYAMA]), 'jp-16', 'a tie: the lower code');
    assert.equal(areaOf([]), null);
  });
});

describe('buildListedAreas', () => {
  it('writes the area format, marked as Office data', () => {
    const f = only(operator());
    assert.deepEqual(f, {
      v: 1, area: { id: 'jp-28', name: { ja: '兵庫県', en: 'Hyogo' } }, provider: null,
      operators: [{ id: 'op-1', slug: 'town', name: { ja: '町', en: 'Town' }, timeZone: 'Asia/Tokyo', source: 'office', realtime: true, publisherHasRealtime: false, fare: 200 }],
      routes: [{ id: 'r1', op: 0, name: { ja: '本線' }, shortName: '本', color: '1B6EC2', textColor: 'FFFFFF', type: 3 }],
      stops: [
        { id: 's1', op: 0, name: { ja: '駅前', 'ja-Hrkt': 'えきまえ', en: 'Station' }, ...KOBE, platform: '1', group: 0 },
        { id: 's2', op: 0, name: { ja: '病院' }, lon: 135.2055, lat: KOBE.lat, group: 1 },
      ],
      patterns: [{ route: 0, stops: [0, 1], times: [0, 0, 300, 330] }],
      calendars: [{ op: 0, weekdays: 31, start: '2026-12-01', end: '2027-03-31' }],
      trips: [{ id: 't1', pattern: 0, calendar: 0, start: 25200, headsign: { ja: '病院' } }],
    });
  });

  it('expands holidays into removed dates, without repeating a range that covers them', () => {
    const c = {
      id: 'c1', weekdays: 31, start: '2026-12-01', end: '2027-03-31',
      exceptions: [
        { start: '2026-12-29', end: '2027-01-03', type: 'removed' as const },
        { start: '2027-01-11', end: '2027-01-11', type: 'added' as const },
      ],
      holidays: ['2027-01-01', '2027-01-11', '2027-02-11'], runsOnHolidays: false,
    };
    const f = only(operator({ calendars: [c] }));
    assert.deepEqual(f.calendars[0]?.removed, [['2026-12-29', '2027-01-03'], ['2027-01-11', '2027-01-11'], ['2027-02-11', '2027-02-11']]);
    assert.deepEqual(f.calendars[0].added, [['2027-01-11', '2027-01-11']], 'added wins in the app');
  });

  it('expands holidays a calendar runs on (土日祝) into added dates, but not those the operator removed', () => {
    const c = {
      id: 'c1', weekdays: 96, start: '2026-12-01', end: '2027-03-31',
      exceptions: [
        { start: '2026-12-29', end: '2027-01-03', type: 'removed' as const },
        { start: '2027-02-10', end: '2027-02-12', type: 'added' as const },
      ],
      holidays: ['2027-01-01', '2027-01-11', '2027-02-11'], runsOnHolidays: true,
    };
    const f = only(operator({ calendars: [c] }));
    assert.deepEqual(f.calendars[0]?.removed, [['2026-12-29', '2027-01-03']]);
    assert.deepEqual(f.calendars[0].added, [['2027-01-11', '2027-01-11'], ['2027-02-10', '2027-02-12']]);
  });

  it('gives a fare only when every route costs the same', () => {
    const [r] = operator().routes;
    assert.ok(r);
    const fareOf = (...routes: Partial<typeof r>[]): unknown => {
      const list = routes.map((x, i) => ({ ...r, id: `r${String(i + 1)}`, ...x }));
      const [p] = operator().patterns;
      assert.ok(p);
      return only(operator({
        routes: list, patterns: list.map((x) => ({ ...p, id: `p-${x.id}`, routeId: x.id })),
        trips: list.map((x) => ({ id: `t-${x.id}`, patternId: `p-${x.id}`, calendarId: 'c1', startS: 0, headsign: null })),
      })).operators[0]?.fare;
    };
    assert.equal(fareOf({ fareKind: 'free', fareYen: null }), 0);
    assert.equal(fareOf({}, {}), 200);
    assert.equal(fareOf({}, { fareYen: 300 }), null);
    assert.equal(fareOf({ fareKind: 'varies', fareYen: null }), null);
    assert.equal(fareOf({}, { fareKind: null, fareYen: null }), null, 'not entered');
  });

  it('groups the poles of a stop, and leaves out what no usable trip needs', () => {
    const o = operator();
    const f = only(operator({
      stops: [...o.stops, { id: 's3', name: { ja: '駅前' }, ...KOBE, platform: '2' }, { id: 's9', name: { ja: 'どこか' }, ...KOBE, platform: null }],
      routes: [...o.routes, { id: 'r9', name: { ja: '壊れた線' }, shortName: null, color: null, textColor: null, type: 3, sortOrder: 1, fareKind: null, fareYen: null }],
      patterns: [
        ...o.patterns,
        { id: 'p2', routeId: 'r1', direction: 1, stops: [{ stopId: 's2', arrivalS: 0, departureS: 0 }, { stopId: 's3', arrivalS: 60, departureS: 60 }] },
        { id: 'p8', routeId: 'r9', direction: null, stops: [{ stopId: 's9', arrivalS: 0, departureS: 0 }] },
        { id: 'p9', routeId: 'r9', direction: null, stops: [{ stopId: 's1', arrivalS: 60, departureS: 60 }, { stopId: 's9', arrivalS: 0, departureS: 0 }] },
      ],
      trips: [...o.trips, ...['p2', 'p8', 'p9'].map((p) => ({ id: `t-${p}`, patternId: p, calendarId: 'c1', startS: 0, headsign: null }))],
    }));
    assert.deepEqual(f.stops.map((s) => [s.id, s.group]), [['s1', 0], ['s2', 1], ['s3', 0]]);
    assert.deepEqual(f.routes.map((r) => r.id), ['r1']);
    assert.deepEqual(f.trips.map((t) => t.id), ['t1', 't-p2']);
  });

  it('a loop has no made-up headsign; one that was entered stays', () => {
    const loop = [{ stopId: 's1', arrivalS: 0, departureS: 0 }, { stopId: 's2', arrivalS: 60, departureS: 60 }, { stopId: 's1', arrivalS: 120, departureS: 120 }];
    const f = only(operator({
      patterns: [{ id: 'p1', routeId: 'r1', direction: null, stops: loop }],
      trips: [
        { id: 't1', patternId: 'p1', calendarId: 'c1', startS: 0, headsign: null },
        { id: 't2', patternId: 'p1', calendarId: 'c1', startS: 60, headsign: { ja: '循環' } },
      ],
    }));
    assert.deepEqual(f.trips.map((t) => t.headsign), [undefined, { ja: '循環' }]);
  });

  it('does not depend on the order of the rows, and lists each prefecture once', () => {
    const a = operator(), b = operator({ id: 'op-2', slug: 'city' });
    const far = operator({ id: 'op-3', slug: 'north', stops: a.stops.map((s) => ({ ...s, ...TOYAMA })) });
    const one = buildListedAreas([a, b, far]).areas;
    const shuffled = { ...a, stops: [...a.stops].reverse(), routes: [...a.routes].reverse() };
    assert.deepEqual(buildListedAreas([far, b, shuffled]).areas, one);
    assert.deepEqual(one.map((x) => x.id), ['jp-16', 'jp-28']);
    assert.deepEqual((JSON.parse(one[1]?.json ?? '') as File).operators.map((o) => o.slug), ['city', 'town']);
  });

  it('skips operators with nothing to show or outside Japan', () => {
    const abroad = operator({ id: 'x', stops: operator().stops.map((s) => ({ ...s, lon: 11.57, lat: 48.14 })) });
    assert.deepEqual(buildListedAreas([operator({ id: 'empty', trips: [] }), abroad]), { areas: [], skipped: ['empty', 'x'] });
  });

  it('chooses a readable text colour', () => {
    assert.equal(textColorOn('FFEE00'), '000000');
    assert.equal(textColorOn('1B6EC2'), 'FFFFFF');
  });
});

/** Operators in memory with counters, as the live hub gives them. */
class World {
  operators = new Map<string, ListedOperator>();
  versions: Map<string, CatalogVersions> | null = new Map();
  reads: (readonly string[] | null)[] = [];
  fail = false;
  hang = false;
  now = 0;
  behindSince: Date | null = null;
  readonly listed = new ListedAreas({
    load: (ids) => {
      this.reads.push(ids);
      if (this.hang) return new Promise(() => undefined);
      if (this.fail) return Promise.reject(new Error('database gone'));
      return Promise.resolve([...this.operators.values()].filter((o) => ids === null || ids.includes(o.id)));
    },
    versions: () => this.versions, versionsBehindSince: () => this.behindSince, maxAgeMs: 1_200_000,
    log: silentLogger, retryMs: 10, loadTimeoutMs: 20, minEndWaitMs: 10, now: () => this.now,
  });
  set(id: string, places: number, o: ListedOperator | null, posts = 0): Promise<void> {
    this.versions = new Map([...(this.versions ?? []), [id, { timetable: 1, places, posts }]]);
    if (o) this.operators.set(id, o);
    else this.operators.delete(id);
    return this.listed.changed();
  }
  areas(): { id: string; version: string; url: string; bytes: number }[] {
    return (JSON.parse(this.listed.catalogue()?.json ?? '{"areas":[]}') as { areas: { id: string; version: string; url: string; bytes: number }[] }).areas;
  }
}

describe('ListedAreas', () => {
  it('reads everything once, then only operators whose places or timetable moved', async () => {
    const w = new World();
    let changes = 0;
    w.listed.onChange(() => { changes++; });
    await w.set('op-1', 1, operator());
    await w.set('op-2', 1, operator({ id: 'op-2', slug: 'city' }));
    await w.set('op-2', 1, operator({ id: 'op-2', slug: 'city' }), 7);
    assert.deepEqual(w.reads, [null, ['op-2']], 'a post changes nothing here');
    assert.equal(changes, 2);
    await w.set('op-2', 2, operator({ id: 'op-2', slug: 'city' }));
    assert.equal(changes, 2, 'read again, but the files are the same');
  });

  it('an operator that is no longer listed is gone with the next read, and so is its file', async () => {
    const w = new World();
    await w.set('op-1', 1, operator());
    const [area] = w.areas();
    assert.ok(area);
    assert.ok(await w.listed.file('jp-28', area.version));
    await w.set('op-1', 2, null);
    assert.deepEqual(w.areas(), []);
    assert.equal(await w.listed.file('jp-28', area.version), null, 'no grace period');
  });

  it('a deleted operator is gone too', async () => {
    const w = new World();
    await w.set('op-1', 1, operator());
    w.operators.clear();
    w.versions = new Map();
    await w.listed.changed();
    assert.deepEqual(w.areas(), []);
  });

  it('tries a failed read again', async () => {
    const w = new World();
    await w.set('op-1', 1, operator());
    w.fail = true;
    await w.set('op-1', 2, null);
    assert.equal(w.areas().length, 1);
    w.fail = false;
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(w.areas(), []);
    w.listed.stop();
  });

  it('serves nothing while it cannot know what is listed', async () => {
    const w = new World();
    assert.equal(w.listed.loaded, false, 'before the first read');
    await w.set('op-1', 1, operator());
    assert.equal(w.listed.loaded, true);
    w.fail = true;
    await w.set('op-1', 2, null);
    assert.equal(w.listed.loaded, true, 'a short failure');
    w.now = 61_000;
    assert.equal(w.listed.loaded, false, 'failing for a minute');
    assert.equal(w.listed.catalogue(), null);
    w.fail = false;
    await w.listed.changed();
    assert.equal(w.listed.loaded, true);
    w.versions = null;
    assert.equal(w.listed.loaded, false, 'the versions are too old');
    w.listed.stop();
  });

  it('a read that hangs counts like one that fails, and is given up and tried again', async () => {
    const w = new World();
    await w.set('op-1', 1, operator());
    w.hang = true;
    const read = w.set('op-1', 2, null);
    w.now = 61_000;
    assert.equal(w.listed.loaded, false, 'a known change is a minute old');
    await read;
    assert.equal(w.listed.metrics.failures, 1);
    w.hang = false;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(w.listed.loaded, true);
    assert.deepEqual(w.areas(), []);
    w.listed.stop();
  });

  it('serves nothing when the versions themselves could not be read for a minute', async () => {
    const w = new World();
    await w.set('op-1', 1, operator());
    w.behindSince = new Date(0);
    w.now = 60_000;
    assert.equal(w.listed.loaded, true);
    w.now = 60_001;
    assert.equal(w.listed.loaded, false);
    w.behindSince = null;
    assert.equal(w.listed.loaded, true);
  });

  it('after a long outage: nothing from before it, not until the first good read', async () => {
    const w = new World();
    await w.set('op-1', 1, operator());
    w.now = 1_300_000;
    assert.equal(w.listed.loaded, false, 'the versions are back, nothing was looked at yet');
    w.fail = true;
    await w.set('op-1', 2, null);
    assert.equal(w.listed.loaded, false);
    w.fail = false;
    await w.listed.changed();
    assert.equal(w.listed.loaded, true);
    assert.deepEqual(w.areas(), []);
    w.listed.stop();
  });

  it('an ended timetable leaves the files when its time comes, although nothing changed', async () => {
    const w = new World();
    await w.set('op-1', 1, operator({ shownUntil: 40 }));
    await w.set('op-2', 1, operator({ id: 'op-2', slug: 'city', shownUntil: 5_000 }));
    const before = w.areas()[0]?.version;
    w.operators.delete('op-1');
    await w.listed.changed();
    assert.deepEqual(w.reads, [null, ['op-2']], 'not read before that');
    w.now = 40;
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(w.reads, [null, ['op-2'], ['op-1']], 'read once, and only this operator');
    assert.notEqual(w.areas()[0]?.version, before);
    assert.equal(w.areas().length, 1);
    w.listed.stop();
  });

  it('looks again after a while when the database still has the timetable', async () => {
    const w = new World();
    await w.set('op-1', 1, operator({ shownUntil: 5 }));
    w.now = 5;
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(w.reads.length >= 2 && w.reads.length <= 7, `${String(w.reads.length)} reads`);
    assert.equal(w.areas().length, 1);
    w.operators.delete('op-1');
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(w.areas(), []);
    const { length } = w.reads;
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(w.reads.length, length, 'nothing left to wait for');
    w.listed.stop();
  });

  it('an ended timetable that cannot be read does not take the files away', async () => {
    const w = new World();
    await w.set('op-1', 1, operator({ shownUntil: 5 }));
    w.now = 5;
    w.fail = true;
    await w.listed.changed();
    w.now = 100_000;
    assert.equal(w.listed.loaded, true);
    w.operators.clear();
    w.fail = false;
    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(w.areas(), []);
    w.listed.stop();
  });

  it('a withdrawal that comes while an ended timetable is read counts from then', async () => {
    const w = new World();
    await w.set('op-1', 1, operator({ shownUntil: 1_000 }));
    await w.set('op-2', 1, operator({ id: 'op-2', slug: 'city' }));
    w.now = 1_000;
    w.hang = true;
    const read = w.listed.changed();
    w.now = 2_000;
    void w.set('op-1', 1, operator(), 9);
    w.now = 62_001;
    assert.equal(w.listed.loaded, true, 'a post is no reason to stop');
    w.now = 2_000;
    void w.set('op-2', 2, null);
    w.now = 62_000;
    assert.equal(w.listed.loaded, true);
    w.now = 62_001;
    assert.equal(w.listed.loaded, false, 'during the first read');
    await read;
    await new Promise((r) => setTimeout(r, 15)); // the next read hangs, too
    assert.equal(w.listed.loaded, false, 'and the next');
    w.hang = false;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(w.listed.loaded, true);
    assert.equal((JSON.parse(w.listed.catalogue()?.json ?? '') as { areas: { counts: { operators: number } }[] }).areas[0]?.counts.operators, 1);
    w.listed.stop();
  });

  it('a change is never lost, at whatever moment of a running read it comes', async () => {
    // A read that builds nothing takes a fixed number of steps. The moment just after its last look for changes was once missed.
    let reachedEnd = false;
    for (let steps = 0; steps < 50; steps++) {
      const w = new World();
      await w.set('op-1', 1, operator());
      let ended = false;
      void w.set('op-9', 1, null).then(() => { ended = true; });
      for (let i = 0; i < steps; i++) await Promise.resolve();
      reachedEnd = ended;
      await w.set('op-1', 2, null);
      assert.deepEqual(w.areas(), [], `withdrawn after ${String(steps)} steps`);
      w.now = 60_001;
      assert.equal(w.listed.loaded, true, `nothing left to read after ${String(steps)} steps`);
      w.listed.stop();
    }
    assert.ok(reachedEnd, 'the steps reach the end of the read');
  });

  it('a change of an operator that is not listed builds nothing', async () => {
    const w = new World();
    let built = 0;
    const held = operator();
    Object.defineProperty(held, 'routes', { enumerable: true, value: operator().routes });
    const pub = new Proxy(held, { get: (t, k, r) => { if (k === 'patterns') built++; return Reflect.get(t, k, r) as unknown; } });
    await w.set('op-1', 1, pub);
    assert.ok(built > 0);
    // Placed again only if the rows were read again.
    built = 0;
    await w.set('op-9', 1, null);
    assert.deepEqual(w.reads.at(-1), ['op-9']);
    assert.equal(built, 0);
    assert.equal(w.areas().length, 1);
  });
});

describe('GET /v1/public/listed-areas', () => {
  it('answers catalogue and file, never from a cache without asking', async () => {
    const w = new World();
    const app = new Hono();
    registerListedAreaRoutes(app, w.listed);
    assert.equal((await app.request('/v1/public/listed-areas')).status, 503);
    await w.set('op-1', 1, operator());
    const cat = await app.request('/v1/public/listed-areas', { headers: { Origin: 'https://example.org' } });
    assert.equal(cat.status, 200);
    assert.equal(cat.headers.get('cache-control'), 'public, no-cache');
    assert.equal(cat.headers.get('access-control-allow-origin'), '*');
    assert.equal((await app.request('/v1/public/listed-areas', { headers: { 'If-None-Match': cat.headers.get('etag') ?? '' } })).status, 304);
    const [area] = w.areas();
    assert.ok(area);
    assert.equal(area.url, `/v1/public/listed-areas/jp-28/${area.version}.json`);
    const file = await app.request(area.url, { headers: { 'Accept-Encoding': 'gzip', Origin: 'https://example.org' } });
    assert.equal(file.headers.get('cache-control'), 'public, no-cache');
    assert.equal(file.headers.get('access-control-allow-origin'), '*');
    const gz = Buffer.from(await file.arrayBuffer());
    assert.equal(gz.length, area.bytes);
    assert.equal((JSON.parse(gunzipSync(gz).toString()) as File).operators[0]?.source, 'office');

    await w.set('op-1', 2, null);
    const gone = await app.request(area.url);
    assert.equal(gone.status, 404);
    assert.equal(gone.headers.get('cache-control'), 'no-store');
  });
});
