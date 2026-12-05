import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { Hono } from 'hono';
import type { AreaFileBody } from '../../src/areas/build.ts';
import { buildAreas, catalogueJson } from '../../src/areas/build.ts';
import { prefectureAreaId } from '../../src/areas/prefectures.ts';
import { AreaFiles, KEEP_REPLACED_MS } from '../../src/areas/service.ts';
import { CACHE_AREA_FILE, CACHE_CATALOGUE, acceptsGzip, registerAreaRoutes } from '../../src/http/areas.ts';
import { silentLogger } from '../../src/log.ts';
import type { Attribution } from '../../src/live/types.ts';
import type { AreaOperatorRows } from '../../src/store/areas.ts';
import { emptyAreaRows } from '../../src/store/areas.ts';

const provider: Attribution['provider'] = { name: { ja: 'GTFSデータリポジトリ', en: 'GTFS data repository' }, url: 'https://gtfs-data.jp/', licenceId: 'CC BY 4.0' };
const attribution = (startsOn: string, endsOn: string): Attribution => ({
  publisherName: '神河町', publisherUrl: 'https://example.jp/', feedName: 'コミュニティバス', feedPageUrl: 'https://gtfs-data.jp/x',
  licenceId: 'CC BY 2.1 JP', licenceUrl: 'https://creativecommons.org/licenses/by/2.1/jp/', asOf: '2026-10-04T00:00:00.000Z',
  timetableStartsOn: startsOn, timetableEndsOn: endsOn, provider,
});

/** An imported operator with one public route (two poles named 駅前, one other stop), plus things that must not appear. */
function operator(n: number, prefId: number | null, opts: { attribution?: boolean; feedKey?: string } = {}): AreaOperatorRows {
  const id = (k: string): string => `0000000${n}-0000-4000-8000-${k.padStart(12, '0')}`;
  const r = emptyAreaRows();
  r.operator = {
    id: id('1'), slug: `gtfs-op-${n}`, name: { ja: `町${n}`, en: `Town ${n}`, de: 'Stadt' }, timezone: 'Asia/Tokyo', prefId, feedKey: opts.feedKey ?? null,
    attribution: opts.attribution === false ? null : attribution(`2026-0${n}-01`, `2027-0${n}-28`), publisherHasRealtime: n === 2,
  };
  const route = { gtfsId: null, shortName: null, color: null, textColor: null, type: 3, sortOrder: 0 };
  r.routes.push(
    { ...route, id: id('101'), gtfsId: 'R1', name: { ja: '本線', en: 'Main' }, color: 'e60012', textColor: 'ffffff', shortName: '1', shown: true },
    // Invite-only, inactive or without trips: never in the file.
    { ...route, id: id('102'), name: { ja: '招待' }, shown: false },
    { ...route, id: id('103'), name: { ja: '空' }, shown: true },
  );
  r.stops.push(
    { id: id('201'), gtfsId: 'S1_1', name: { ja: '駅前', 'ja-Hrkt': 'えきまえ', en: 'Station', ko: '역' }, lon: 134.123456789, lat: 35.1, platform: '1' },
    { id: id('202'), gtfsId: 'S1_2', name: { ja: '駅前', 'ja-Hrkt': 'えきまえ', en: 'Station' }, lon: 134.2, lat: 35.2, platform: null },
    { id: id('203'), gtfsId: 'S2', name: { ja: '役場' }, lon: 134.3, lat: 35.0, platform: null },
    { id: id('204'), gtfsId: 'S9', name: { ja: '学校' }, lon: 140, lat: 40, platform: null },
  );
  r.patterns.push(
    { id: id('301'), routeId: id('101'), direction: 0, archived: false },
    { id: id('302'), routeId: id('101'), direction: null, archived: false },
    { id: id('303'), routeId: id('102'), direction: null, archived: false },
    { id: id('304'), routeId: id('101'), direction: 1, archived: true },
  );
  r.patternStops.push(
    { patternId: id('301'), sequence: 2, stopId: id('203'), arrivalS: 600, departureS: 630 },
    { patternId: id('301'), sequence: 1, stopId: id('201'), arrivalS: 0, departureS: 0 },
    { patternId: id('302'), sequence: 1, stopId: id('203'), arrivalS: 0, departureS: 0 },
    { patternId: id('302'), sequence: 5, stopId: id('202'), arrivalS: 500, departureS: 500 },
    { patternId: id('303'), sequence: 1, stopId: id('204'), arrivalS: 0, departureS: 0 },
    { patternId: id('303'), sequence: 2, stopId: id('203'), arrivalS: 60, departureS: 60 },
    { patternId: id('304'), sequence: 1, stopId: id('204'), arrivalS: 0, departureS: 0 },
    { patternId: id('304'), sequence: 2, stopId: id('201'), arrivalS: 60, departureS: 60 },
  );
  r.calendars.push(
    { id: id('501'), gtfsId: 'weekday', weekdays: 31, start: '2026-04-01', end: '2027-03-31', skipNationalHolidays: false },
    { id: id('502'), gtfsId: 'unused', weekdays: 96, start: '2026-04-01', end: '2027-03-31', skipNationalHolidays: false },
  );
  r.exceptions.push(
    { calendarId: id('501'), start: '2027-01-01', end: '2027-01-03', type: 'removed' },
    { calendarId: id('501'), start: '2026-12-29', end: '2026-12-31', type: 'removed' },
    { calendarId: id('501'), start: '2026-11-03', end: '2026-11-03', type: 'added' },
    { calendarId: id('502'), start: '2026-11-03', end: '2026-11-03', type: 'added' },
  );
  r.trips.push(
    { id: id('802'), gtfsId: 'T2', patternId: id('301'), calendarId: id('501'), startS: 90000, headsign: { ja: '役場', en: 'Town Hall', zh: '役场' } },
    { id: id('801'), gtfsId: 'T1', patternId: id('301'), calendarId: id('501'), startS: 25200, headsign: null },
    { id: id('803'), gtfsId: null, patternId: id('302'), calendarId: id('501'), startS: 30000, headsign: null },
    { id: id('804'), gtfsId: 'T4', patternId: id('303'), calendarId: id('502'), startS: 30000, headsign: null },
    { id: id('805'), gtfsId: 'T5', patternId: id('304'), calendarId: id('502'), startS: 30000, headsign: null },
  );
  return r;
}

const parse = (json: string): AreaFileBody => JSON.parse(json) as AreaFileBody;

describe('area files: build', () => {
  it('areas by prefecture, with only public routes that have trips', () => {
    const { areas, skipped } = buildAreas([operator(1, 28), operator(2, 28), operator(3, 16), operator(4, null), operator(5, 28, { attribution: false })]);
    assert.deepEqual(areas.map((a) => a.id), ['jp-16', 'jp-28']);
    assert.deepEqual(skipped.map((s) => s.reason).sort(), ['no attribution', 'no prefecture']);
    const hyogo = areas[1];
    assert.ok(hyogo);
    const f = parse(hyogo.json);
    assert.equal(f.v, 1);
    assert.deepEqual(f.area, { id: 'jp-28', name: { ja: '兵庫県', en: 'Hyogo' } });
    assert.deepEqual(f.operators.map((o) => o.slug), ['gtfs-op-1', 'gtfs-op-2']);
    const [o0, o1] = f.operators;
    assert.ok(o0 && o1);
    assert.deepEqual(o0.name, { ja: '町1', en: 'Town 1' });
    assert.equal(o0.realtime, false);
    assert.equal(o1.publisherHasRealtime, true);
    assert.equal(o0.fare, null);
    assert.equal(o0.attribution.licenceId, 'CC BY 2.1 JP');
    assert.equal('provider' in o0.attribution, false);
    assert.deepEqual(f.provider, provider);
    // One route per operator: not the invite-only one (102) nor the one without trips (103).
    assert.deepEqual(f.routes.map((r) => [r.op, r.gtfsId, r.color, r.textColor, r.shortName]), [[0, 'R1', 'E60012', 'FFFFFF', '1'], [1, 'R1', 'E60012', 'FFFFFF', '1']]);
    // The school stop only served by the invite-only and the archived pattern is not there.
    assert.deepEqual(f.stops.filter((s) => s.op === 0).map((s) => s.gtfsId), ['S1_1', 'S1_2', 'S2']);
    assert.equal(f.trips.length, 6);
    assert.equal(f.calendars.length, 2);
  });

  it('indexes, times, names, groups and calendars', () => {
    const f = parse(buildAreas([operator(1, 28)]).areas[0]?.json ?? '');
    const [s1, s2, s3] = f.stops;
    assert.deepEqual(s1, { id: '00000001-0000-4000-8000-000000000201', op: 0, gtfsId: 'S1_1', name: { ja: '駅前', 'ja-Hrkt': 'えきまえ', en: 'Station' }, lon: 134.123457, lat: 35.1, platform: '1', group: 0 });
    assert.equal(s2?.group, 0, 'two poles of 駅前 share a group');
    assert.equal(s3?.group, 1);
    assert.ok(!('platform' in s2));
    assert.deepEqual(f.patterns, [
      { route: 0, direction: 0, stops: [0, 2], times: [0, 0, 600, 630] },
      { route: 0, stops: [2, 1], times: [0, 0, 500, 500] },
    ]);
    assert.deepEqual(f.trips.map((t) => [t.gtfsId, t.pattern, t.calendar, t.start, t.headsign]), [
      ['T1', 0, 0, 25200, undefined], ['T2', 0, 0, 90000, { ja: '役場', en: 'Town Hall' }], [undefined, 1, 0, 30000, undefined],
    ]);
    assert.deepEqual(f.calendars, [{
      op: 0, weekdays: 31, start: '2026-04-01', end: '2027-03-31',
      added: [['2026-11-03', '2026-11-03']], removed: [['2026-12-29', '2026-12-31'], ['2027-01-01', '2027-01-03']],
    }]);
  });

  it('stable refs next to the uuids, once the feed has a key (server#171)', () => {
    const without = parse(buildAreas([operator(1, 28)]).areas[0]?.json ?? '');
    assert.ok(!('feedKey' in (without.operators[0] ?? {})));
    assert.ok(without.routes.every((r) => !('ref' in r)) && without.stops.every((x) => !('ref' in x)) && without.trips.every((t) => !('ref' in t)));
    const f = parse(buildAreas([operator(1, 28, { feedKey: '8000020282049-loop' })]).areas[0]?.json ?? '');
    assert.equal(f.operators[0]?.feedKey, '8000020282049-loop');
    assert.deepEqual(Object.keys(f.operators[0]).slice(0, 3), ['id', 'feedKey', 'slug']);
    assert.deepEqual(f.routes.map((r) => r.ref), ['8000020282049-loop:R1']);
    assert.deepEqual(f.stops.map((x) => x.ref), ['8000020282049-loop:S1_1', '8000020282049-loop:S1_2', '8000020282049-loop:S2']);
    assert.deepEqual(f.trips.map((t) => t.ref), ['8000020282049-loop:T1', '8000020282049-loop:T2', undefined], 'no ref for a trip without a GTFS id');
    assert.deepEqual(Object.keys(f.stops[0] ?? {}).slice(0, 2), ['id', 'ref']);
  });

  it('the same data gives the same file, in any order', () => {
    const a = buildAreas([operator(1, 28), operator(2, 28)]).areas[0];
    const shuffled = [operator(2, 28), operator(1, 28)].map((r) => ({
      ...r, stops: [...r.stops].reverse(), trips: [...r.trips].reverse(), patterns: [...r.patterns].reverse(), patternStops: [...r.patternStops].reverse(),
      exceptions: [...r.exceptions].reverse(),
    }));
    const b = buildAreas(shuffled).areas[0];
    assert.equal(a?.json, b?.json);
    assert.equal(a?.version, b?.version);
    assert.match(a?.version ?? '', /^[0-9a-f]{16}$/);
    const changed = operator(1, 28);
    if (changed.trips[0]) changed.trips[0].startS += 60;
    assert.notEqual(buildAreas([changed, operator(2, 28)]).areas[0]?.version, a?.version);
  });

  it('catalogue entry', () => {
    const { areas, provider: p } = buildAreas([operator(1, 28), operator(2, 28)]);
    const area = areas[0];
    assert.ok(area);
    const cat = JSON.parse(catalogueJson([{ ...area, bytes: 1234 }], p)) as { v: number; areas: Record<string, unknown>[]; provider: unknown; processedBy: unknown };
    assert.equal(cat.v, 1);
    assert.deepEqual(cat.provider, provider);
    const e = cat.areas[0] ?? {};
    assert.equal(e.id, 'jp-28');
    assert.equal(e.url, `/v1/public/areas/jp-28/${area.version}.json`);
    assert.equal(e.bytes, 1234);
    assert.deepEqual(e.bbox, [134.123457, 35, 134.3, 35.2]);
    assert.equal(e.validFrom, '2026-01-01');
    assert.equal(e.validTo, '2027-02-28');
    assert.deepEqual(e.counts, { operators: 2, routes: 2, stops: 6, trips: 6 });
    assert.equal((e.operators as unknown[]).length, 2);
  });

  it('leaves out what cannot be shown correctly', () => {
    const r = operator(1, 28);
    const id = (k: string): string => `00000001-0000-4000-8000-${k.padStart(12, '0')}`;
    // A pattern with one stop, one with an unknown stop, a trip on a missing calendar, a calendar that skips holidays.
    r.patterns.push({ id: id('305'), routeId: id('101'), direction: null, archived: false }, { id: id('306'), routeId: id('101'), direction: null, archived: false });
    r.patternStops.push(
      { patternId: id('305'), sequence: 1, stopId: id('201'), arrivalS: 0, departureS: 0 },
      { patternId: id('306'), sequence: 1, stopId: id('201'), arrivalS: 0, departureS: 0 },
      { patternId: id('306'), sequence: 2, stopId: id('299'), arrivalS: 60, departureS: 60 },
    );
    r.calendars.push({ id: id('503'), gtfsId: 'holidays-skipped', weekdays: 127, start: '2026-04-01', end: '2027-03-31', skipNationalHolidays: true });
    r.trips.push(
      { id: id('806'), gtfsId: 'T6', patternId: id('305'), calendarId: id('501'), startS: 1, headsign: null },
      { id: id('807'), gtfsId: 'T7', patternId: id('306'), calendarId: id('501'), startS: 1, headsign: null },
      { id: id('808'), gtfsId: 'T8', patternId: id('301'), calendarId: id('599'), startS: 1, headsign: null },
      { id: id('809'), gtfsId: 'T9', patternId: id('301'), calendarId: id('503'), startS: 1, headsign: null },
    );
    const f = parse(buildAreas([r]).areas[0]?.json ?? '');
    assert.deepEqual(f.trips.map((t) => t.gtfsId ?? null).sort(), ['T1', 'T2', null].sort());
    assert.equal(f.patterns.length, 2);
    assert.equal(f.calendars.length, 1);

    const hidden = operator(2, 28);
    for (const route of hidden.routes) route.shown = false;
    const built = buildAreas([hidden]);
    assert.deepEqual(built.areas, []);
    assert.deepEqual(built.skipped, [{ operatorId: hidden.operator?.id, reason: 'nothing to show' }]);
  });

  it('every name has ja; a stop without one is its own pole group', () => {
    const r = operator(1, 28);
    const [a, b, c] = r.stops;
    assert.ok(a && b && c);
    a.name = { en: 'Station', 'ja-Hrkt': 'えき' };
    b.name = { en: 'Station' };
    c.name = {};
    const f = parse(buildAreas([r]).areas[0]?.json ?? '');
    const [s1, s2, s3] = f.stops;
    assert.deepEqual(s1?.name, { ja: 'Station', 'ja-Hrkt': 'えき', en: 'Station' });
    assert.deepEqual(s2?.name, { ja: 'Station', en: 'Station' });
    assert.deepEqual(s3?.name, { ja: 'S2' });
    assert.equal(new Set(f.stops.map((s) => s.group)).size, 3);
  });

  it('area ids', () => {
    assert.equal(prefectureAreaId(1), 'jp-01');
    assert.equal(prefectureAreaId(47), 'jp-47');
    assert.equal(prefectureAreaId(0), null);
    assert.equal(prefectureAreaId(48), null);
  });
});

/** AreaFiles over rows the test changes, and an app with the area routes. */
function serve(): { files: AreaFiles; app: Hono; set: (rows: AreaOperatorRows[]) => void } {
  let rows = new Map<string, AreaOperatorRows>();
  let generation = 0;
  const files = new AreaFiles({ load: () => Promise.resolve({ rows, generation }), log: silentLogger });
  const app = new Hono();
  registerAreaRoutes(app, files);
  return {
    files, app,
    set: (list) => { rows = new Map(list.map((r) => [r.operator?.id ?? '', r])); generation++; },
  };
}

interface CatalogueBody { areas: { id: string; version: string; url: string; bytes: number }[] }

describe('area files: service and HTTP', () => {
  it('503 before the first build', async () => {
    const { app } = serve();
    const r = await app.request('/v1/public/areas');
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal((await app.request('/v1/public/areas/jp-28/0123456789abcdef.json')).status, 503);
  });

  it('catalogue, gzipped file, 304, 404 and CORS', async () => {
    const { files, app, set } = serve();
    set([operator(1, 28)]);
    await files.refresh();
    const r = await app.request('/v1/public/areas', { headers: { Origin: 'https://example.org' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), CACHE_CATALOGUE);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    const etag = r.headers.get('etag') ?? '';
    const cat = await r.json() as CatalogueBody;
    const area = cat.areas[0];
    assert.ok(area);
    assert.equal((await app.request('/v1/public/areas', { headers: { 'If-None-Match': etag } })).status, 304);
    const zipped = await app.request('/v1/public/areas', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(zipped.headers.get('content-encoding'), 'gzip');
    assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(await zipped.arrayBuffer())).toString('utf8')), cat);

    const f = await app.request(area.url, { headers: { 'Accept-Encoding': 'gzip, deflate' } });
    assert.equal(f.status, 200);
    assert.equal(f.headers.get('content-encoding'), 'gzip');
    assert.equal(f.headers.get('cache-control'), CACHE_AREA_FILE);
    assert.equal(f.headers.get('etag'), `"${area.version}"`);
    const gz = Buffer.from(await f.arrayBuffer());
    assert.equal(gz.length, area.bytes);
    assert.equal(parse(gunzipSync(gz).toString('utf8')).area.id, 'jp-28');

    const plain = await app.request(area.url);
    assert.equal(plain.headers.get('content-encoding'), null);
    assert.equal(parse(await plain.text()).area.id, 'jp-28');
    assert.equal((await app.request(area.url, { headers: { 'If-None-Match': `"${area.version}"` } })).status, 304);

    for (const path of ['/v1/public/areas/jp-28/0123456789abcdef.json', '/v1/public/areas/jp-16/' + area.version + '.json', '/v1/public/areas/x/y']) {
      const miss = await app.request(path);
      assert.equal(miss.status, 404, path);
      assert.equal(miss.headers.get('cache-control'), 'public, max-age=60, s-maxage=60');
    }
  });

  it('Accept-Encoding', () => {
    assert.equal(acceptsGzip('gzip, deflate, br'), true);
    assert.equal(acceptsGzip('br;q=1.0, gzip;q=0.5'), true);
    assert.equal(acceptsGzip('*'), true);
    assert.equal(acceptsGzip('gzip;q=0'), false);
    assert.equal(acceptsGzip('identity'), false);
    assert.equal(acceptsGzip(undefined), false);
  });

  it('HEAD, weak ETags, overlapping refreshes and a failed load', async () => {
    let calls = 0;
    let fail = false;
    const rows = new Map([['x', operator(1, 28)]]);
    const files = new AreaFiles({
      load: async () => { calls++; await new Promise((r) => setTimeout(r, 5)); if (fail) throw new Error('db down'); return { rows, generation: 1 }; },
      log: silentLogger,
    });
    const app = new Hono();
    registerAreaRoutes(app, files);
    await Promise.all([files.refresh(), files.refresh()]);
    assert.equal(calls, 1, 'one load for overlapping refreshes');
    const cat = JSON.parse(files.catalogue()?.json ?? '') as CatalogueBody;
    const url = cat.areas[0]?.url ?? '';
    const head = await app.request(url, { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-encoding'), 'gzip');
    const etag = files.catalogue()?.etag ?? '';
    assert.equal((await app.request('/v1/public/areas', { headers: { 'If-None-Match': `W/${etag}` } })).status, 304);
    fail = true;
    await assert.rejects(files.refresh());
    assert.equal((await app.request(url)).status, 200, 'the last files keep answering');
  });

  it('a replaced file answers for KEEP_REPLACED_MS after it was replaced, however many rebuilds come between', async () => {
    let now = 1_000_000;
    let rows = new Map<string, AreaOperatorRows>();
    let generation = 0;
    const files = new AreaFiles({ load: () => Promise.resolve({ rows, generation }), log: silentLogger, now: () => now });
    const app = new Hono();
    registerAreaRoutes(app, files);
    const set = (list: AreaOperatorRows[]): void => { rows = new Map(list.map((r) => [r.operator?.id ?? '', r])); generation++; };
    const version = (start: number): AreaOperatorRows => { const r = operator(1, 28); if (r.trips[0]) r.trips[0].startS = start; return r; };
    const url = (): string => (JSON.parse(files.catalogue()?.json ?? '') as CatalogueBody).areas[0]?.url ?? '';
    set([version(100)]);
    await files.refresh();
    const v1 = url();
    for (const start of [200, 300, 400]) { now += 60_000; set([version(start)]); await files.refresh(); }
    const v4 = url();
    assert.equal((await app.request(v1)).status, 200, 'three rebuilds within minutes: still there');
    now += KEEP_REPLACED_MS - 2 * 60_000;
    assert.equal((await app.request(v1)).status, 200);
    now += 2 * 60_000;
    assert.equal((await app.request(v1)).status, 404, 'expired');
    assert.equal((await app.request(v4)).status, 200, 'the current one never expires');
    // An unrelated rebuild drops expired files and keeps the current one.
    set([version(400), operator(3, 16)]);
    await files.refresh();
    assert.equal((await app.request(v1)).status, 404);
    assert.equal((await app.request(v4)).status, 200);
  });

  it('keeps the previous version after a change, rebuilds only when the rows changed', async () => {
    const { files, app, set } = serve();
    set([operator(1, 28)]);
    await files.refresh();
    const first = (JSON.parse(files.catalogue()?.json ?? '') as CatalogueBody).areas[0];
    assert.ok(first);
    await files.refresh();
    assert.equal(files.metrics.builds, 1, 'no rebuild while nothing changed');

    const changed = operator(1, 28);
    if (changed.trips[0]) changed.trips[0].startS += 60;
    set([changed, operator(3, 16)]);
    await files.refresh();
    const second = (JSON.parse(files.catalogue()?.json ?? '') as CatalogueBody).areas.find((a) => a.id === 'jp-28');
    assert.ok(second);
    assert.notEqual(second.version, first.version);
    assert.equal((await app.request(first.url)).status, 200, 'previous version still answers');
    assert.equal((await app.request(second.url)).status, 200);

    // Another area changes: jp-28 keeps both of its files.
    set([changed, operator(4, 16)]);
    await files.refresh();
    assert.equal((await app.request(first.url)).status, 200);

    const third = operator(1, 28);
    if (third.trips[0]) third.trips[0].startS += 120;
    set([third]);
    await files.refresh();
    assert.equal((await app.request(first.url)).status, 200, 'two versions back, but replaced only just now');
    assert.equal((await app.request(second.url)).status, 200);
    assert.deepEqual((JSON.parse(files.catalogue()?.json ?? '') as CatalogueBody).areas.map((a) => a.id), ['jp-28']);
  });
});
