import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import type { AreaFileBody } from '../../src/areas/build.ts';
import { buildAreas, catalogueJson } from '../../src/areas/build.ts';
import { prefectureAreaId } from '../../src/areas/prefectures.ts';
import { areaKeys, publishAreas } from '../../src/areas/publish.ts';
import type { AreaOperatorRows, Attribution } from '../../src/areas/rows.ts';
import { emptyAreaRows, readAreaRows } from '../../src/areas/rows.ts';
import type { PgExtras } from '../../src/extras.ts';
import { extrasKey } from '../../src/extras.ts';
import { openFeed } from '../../src/feed.ts';
import { silentLogger } from '../../src/log.ts';
import { mergeFeedFiles } from '../../src/merge.ts';
import { buildModel } from '../../src/model.ts';
import { writeFeedFile } from '../../src/sqlite.ts';
import type { Storage } from '../../src/storage.ts';
import { sha256Hex } from '../../src/storage.ts';
import { minimalFeed } from '../zipbuilder.ts';

const provider: Attribution['provider'] = { name: { ja: 'GTFSデータリポジトリ', en: 'GTFS data repository' }, url: 'https://gtfs-data.jp/', licenceId: 'CC BY 4.0' };
const attribution = (startsOn: string, endsOn: string): Attribution => ({
  publisherName: '神河町', publisherUrl: 'https://example.jp/', feedName: 'コミュニティバス', feedPageUrl: 'https://gtfs-data.jp/x',
  licenceId: 'CC BY 2.1 JP', licenceUrl: 'https://creativecommons.org/licenses/by/2.1/jp/', asOf: '2026-10-04T00:00:00.000Z',
  timetableStartsOn: startsOn, timetableEndsOn: endsOn, obtainedAt: '2026-10-05T03:00:00.000Z', provider,
});

/** An imported operator with one public route (two poles named 駅前, one other stop), plus things that must not appear. */
function operator(n: number, prefId: number | null, opts: { attribution?: boolean; feedKey?: string } = {}): AreaOperatorRows {
  const id = (k: string): string => `0000000${n}-0000-4000-8000-${k.padStart(12, '0')}`;
  const r = emptyAreaRows();
  r.operator = {
    id: id('1'), slug: `gtfs-op-${n}`, name: { ja: `町${n}`, en: `Town ${n}`, de: 'Stadt' }, timezone: 'Asia/Tokyo', prefId, feedKey: opts.feedKey ?? null,
    attribution: opts.attribution === false ? null : attribution(`2026-0${n}-01`, `2027-0${n}-28`), publisherHasRealtime: n === 2, flatFare: n === 2 ? 210 : null,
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
    const { areas, skipped } = buildAreas([operator(1, 28), operator(2, 28), operator(3, 16), operator(4, null), operator(5, 28, { attribution: false })], 'open');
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
    assert.equal(o1.fare, 210, 'one price for the whole feed (server#111)');
    assert.equal(o0.attribution.licenceId, 'CC BY 2.1 JP');
    // Each operator carries its own source (server#161); the area's provider stays for older apps.
    assert.deepEqual(o0.attribution.provider, provider);
    assert.equal(o0.attribution.obtainedAt, '2026-10-05T03:00:00.000Z');
    assert.deepEqual(f.provider, provider);
    // One route per operator: not the invite-only one (102) nor the one without trips (103).
    assert.deepEqual(f.routes.map((r) => [r.op, r.gtfsId, r.color, r.textColor, r.shortName]), [[0, 'R1', 'E60012', 'FFFFFF', '1'], [1, 'R1', 'E60012', 'FFFFFF', '1']]);
    // The school stop only served by the invite-only and the archived pattern is not there.
    assert.deepEqual(f.stops.filter((s) => s.op === 0).map((s) => s.gtfsId), ['S1_1', 'S1_2', 'S2']);
    assert.equal(f.trips.length, 6);
    assert.equal(f.calendars.length, 2);
  });

  it('indexes, times, names, groups and calendars', () => {
    const f = parse(buildAreas([operator(1, 28)], 'open').areas[0]?.json ?? '');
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

  it('boarding rules and stop headsigns by position, left out when empty (server#114)', () => {
    const r = operator(1, 28);
    const at = (pattern: string, sequence: number) => r.patternStops.find((ps) => ps.patternId.endsWith(pattern) && ps.sequence === sequence);
    const first = at('301', 1), last = at('301', 2);
    assert.ok(first && last);
    first.noDropOff = true;
    first.headsign = { ja: '役場方面', en: 'For Town Hall', ko: '면사무소' };
    last.noPickup = true;
    const f = parse(buildAreas([r], 'open').areas[0]?.json ?? '');
    assert.deepEqual(f.patterns, [
      { route: 0, direction: 0, stops: [0, 2], times: [0, 0, 600, 630], noPickup: [1], noDropOff: [0], headsigns: [{ ja: '役場方面', en: 'For Town Hall' }, null] },
      { route: 0, stops: [2, 1], times: [0, 0, 500, 500] },
    ]);
  });

  it('stable refs next to the uuids, once the feed has a key (server#171)', () => {
    const without = parse(buildAreas([operator(1, 28)], 'open').areas[0]?.json ?? '');
    assert.ok(!('feedKey' in (without.operators[0] ?? {})));
    assert.ok(without.routes.every((r) => !('ref' in r)) && without.stops.every((x) => !('ref' in x)) && without.trips.every((t) => !('ref' in t)));
    const f = parse(buildAreas([operator(1, 28, { feedKey: '8000020282049-loop' })], 'open').areas[0]?.json ?? '');
    assert.equal(f.operators[0]?.feedKey, '8000020282049-loop');
    assert.deepEqual(Object.keys(f.operators[0]).slice(0, 3), ['id', 'feedKey', 'slug']);
    assert.deepEqual(f.routes.map((r) => r.ref), ['8000020282049-loop:R1']);
    assert.deepEqual(f.stops.map((x) => x.ref), ['8000020282049-loop:S1_1', '8000020282049-loop:S1_2', '8000020282049-loop:S2']);
    assert.deepEqual(f.trips.map((t) => t.ref), ['8000020282049-loop:T1', '8000020282049-loop:T2', undefined], 'no ref for a trip without a GTFS id');
    assert.deepEqual(Object.keys(f.stops[0] ?? {}).slice(0, 2), ['id', 'ref']);
  });

  it('the same data gives the same file, in any order', () => {
    const a = buildAreas([operator(1, 28), operator(2, 28)], 'open').areas[0];
    const shuffled = [operator(2, 28), operator(1, 28)].map((r) => ({
      ...r, stops: [...r.stops].reverse(), trips: [...r.trips].reverse(), patterns: [...r.patterns].reverse(), patternStops: [...r.patternStops].reverse(),
      exceptions: [...r.exceptions].reverse(),
    }));
    const b = buildAreas(shuffled, 'open').areas[0];
    assert.equal(a?.json, b?.json);
    assert.equal(a?.version, b?.version);
    assert.match(a?.version ?? '', /^[0-9a-f]{16}$/);
    const changed = operator(1, 28);
    if (changed.trips[0]) changed.trips[0].startS += 60;
    assert.notEqual(buildAreas([changed, operator(2, 28)], 'open').areas[0]?.version, a?.version);
  });

  it('catalogue entry', () => {
    const { areas, provider: p } = buildAreas([operator(1, 28), operator(2, 28)], 'open');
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

  it('the catalogue names an operator\'s feed key once it is set (server#357)', () => {
    const keys = (r: AreaOperatorRows): unknown[] => buildAreas([r], 'open').areas[0]?.entry.operators.map((o) => o.feedKey) ?? [];
    assert.deepEqual(keys(operator(1, 28, { feedKey: '8000020282049-loop' })), ['8000020282049-loop']);
    assert.ok(!('feedKey' in (buildAreas([operator(1, 28)], 'open').areas[0]?.entry.operators[0] ?? {})));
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
    const f = parse(buildAreas([r], 'open').areas[0]?.json ?? '');
    assert.deepEqual(f.trips.map((t) => t.gtfsId ?? null).sort(), ['T1', 'T2', null].sort());
    assert.equal(f.patterns.length, 2);
    assert.equal(f.calendars.length, 1);

    const hidden = operator(2, 28);
    for (const route of hidden.routes) route.shown = false;
    const built = buildAreas([hidden], 'open');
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
    const f = parse(buildAreas([r], 'open').areas[0]?.json ?? '');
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

describe('area files from the merged timetable file (server#173)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'areas-test-'));
  after(() => { rmSync(dir, { recursive: true, force: true }); });
  const feed = {
    'trips.txt': 'route_id,service_id,trip_id,trip_headsign\nR1,平日,T1,市役所\nR1,平日,T2,\n',
    'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
      + 'T1,08:00:00,08:00:00,S1,1\nT1,08:10:00,08:10:00,S2,2\nT2,09:00:00,09:00:00,S2,1\nT2,09:12:00,09:12:00,S1,2\n',
    'calendar_dates.txt': 'service_id,date,exception_type\n平日,20261223,2\n',
  };
  const attributionRow = {
    publisher_name: '神河町', publisher_url: null, feed_name: 'コミュニティバス', feed_page_url: null, licence_id: 'CC BY 4.0', licence_url: null,
    as_of: '2026-10-04T09:00:00+09:00', timetable_starts_on: '2026-12-01', timetable_ends_on: '2027-03-31', publisher_has_realtime: true,
    provider_name: { ja: 'GTFSデータリポジトリ', en: 'GTFS data repository' }, provider_url: 'https://gtfs-data.jp/', provider_licence_id: 'CC BY 4.0',
  };

  function write(key: string, prefId: number | null, withoutRows = false): string {
    const m = buildModel(openFeed(minimalFeed(feed)));
    const none = { routes: new Map(), stops: new Map(), shapes: new Map(), calendars: new Map(), patterns: new Map(), trips: new Map() };
    const ids = withoutRows ? none : {
      routes: new Map(m.routes.map((r) => [r.gtfsId, `${key}-r-${r.gtfsId}`])),
      stops: new Map(m.stops.map((s) => [s.gtfsId, `${key}-s-${s.gtfsId}`])),
      shapes: new Map<string, string>(),
      calendars: new Map(m.calendars.map((c) => [c.gtfsId, `${key}-c`])),
      patterns: new Map(m.patterns.map((p) => [p.key, `${key}-p-${p.key}`])),
      // T2 has no Postgres row: left out.
      trips: new Map(m.trips.filter((t) => t.gtfsId !== 'T2').map((t) => [t.gtfsId, `${key}-t-${t.gtfsId}`])),
    };
    const path = join(dir, `${key}.sqlite`);
    writeFeedFile(path, {
      key, organizationId: 'org', feedId: key, prefId, versionId: `v-${key}`, fileUid: 'uid', name: { ja: 'Test Bus' }, timezone: 'Asia/Tokyo', operatorPgId: `op-${key}`,
    }, m, ids);
    return path;
  }

  it('builds and uploads one file per prefecture and the catalogue, with Postgres ids and slugs', async () => {
    const route = (active: boolean, visibility: 'public' | 'invited_eta' | null = null) => ({ slug: 'r1', visibility, active, sortOrder: 0 });
    const extras: PgExtras = {
      operators: new Map(['9000020281000-a', '9000020162043-b', '9000020281000-hidden', '9000020281000-nopref']
        .map((k) => [`op-${k}`, { slug: `gtfs-${k}`, name: { ja: `町 ${k}` }, defaultVisibility: 'public' as const }])),
      routes: new Map([
        ['9000020281000-a-r-R1', route(true)],
        ['9000020162043-b-r-R1', route(true, 'public')],
        ['9000020281000-hidden-r-R1', route(true, 'invited_eta')],
        ['9000020281000-nopref-r-R1', route(true)],
      ]),
      slugHistory: [],
      codes: [],
    };
    const merged = join(dir, 'merged.sqlite');
    mergeFeedFiles(merged, [
      { path: write('9000020281000-a', 28), attribution: attributionRow, access: 'open', prefId: 28 },
      { path: write('9000020162043-b', 16), attribution: attributionRow, access: 'open', prefId: 16 },
      { path: write('9000020281000-hidden', 28), attribution: attributionRow, access: 'open', prefId: 28 },
      { path: write('9000020281000-claimed', 28), attribution: attributionRow, access: 'open', prefId: 28 },
      { path: write('9000020281000-nopref', null), attribution: attributionRow, access: 'open', prefId: null },
    ], { build: 'b1' }, extras);
    const stored = new Map<string, Buffer>();
    const storage: Storage = {
      put: (key, body) => { stored.set(key, body); return Promise.resolve(); },
      get: (key) => Promise.resolve(stored.get(key) ?? null),
      putFile: () => Promise.reject(new Error('not used')),
      getToFile: () => Promise.reject(new Error('not used')),
      delete: (key) => { stored.delete(key); return Promise.resolve(); },
    };
    const areas = await publishAreas({ path: merged, access: 'open', storage, log: silentLogger });
    assert.equal(areas.v, 1);
    assert.deepEqual(areas.files.map((f) => f.id), ['jp-16', 'jp-28']);
    assert.deepEqual([...stored.keys()].sort(), areaKeys(areas).sort());
    for (const f of areas.files) {
      assert.equal(f.key, `timetables/areas/${f.id}/${f.version}.json.gz`);
      assert.equal(stored.get(f.key)?.length, f.bytes);
      assert.equal(sha256Hex(stored.get(f.key) ?? Buffer.alloc(0)), f.sha256);
    }
    const catalogue = JSON.parse(stored.get(areas.catalogue.key)?.toString('utf8') ?? '') as { areas: { id: string; version: string; bytes: number }[] };
    assert.deepEqual(catalogue.areas.map((a) => [a.id, a.version, a.bytes]), areas.files.map((f) => [f.id, f.version, f.bytes]));
    assert.equal(areas.catalogue.key, `timetables/areas/catalogue-${areas.catalogue.sha256.slice(0, 16)}.json`);

    const hyogo = areas.files.find((f) => f.id === 'jp-28');
    const f = parse(gunzipSync(stored.get(hyogo?.key ?? '') ?? Buffer.alloc(0)).toString('utf8'));
    // Not the hidden route's operator, not the claimed one (no Postgres row), not the one without a prefecture.
    assert.deepEqual(f.operators.map((o) => [o.id, o.slug, o.feedKey, o.name.ja, o.publisherHasRealtime]), [
      ['op-9000020281000-a', 'gtfs-9000020281000-a', '9000020281000-a', '町 9000020281000-a', true],
    ]);
    assert.equal(f.operators[0]?.attribution.asOf, '2026-10-04T00:00:00.000Z');
    assert.deepEqual(f.provider, { name: attributionRow.provider_name, url: 'https://gtfs-data.jp/', licenceId: 'CC BY 4.0' });
    assert.deepEqual(f.routes.map((r) => [r.id, r.ref]), [['9000020281000-a-r-R1', '9000020281000-a:R1']]);
    assert.deepEqual(f.stops.map((s) => [s.id, s.ref, s.name.ja]), [
      ['9000020281000-a-s-S1', '9000020281000-a:S1', '駅前'], ['9000020281000-a-s-S2', '9000020281000-a:S2', '市役所'],
    ]);
    assert.deepEqual(f.trips.map((t) => [t.id, t.start, t.headsign]), [['9000020281000-a-t-T1', 28_800, { ja: '市役所' }]], 'T2 has no Postgres row');
    assert.deepEqual(f.calendars, [{ op: 0, weekdays: 31, start: '2026-12-01', end: '2027-03-31', removed: [['2026-12-23', '2026-12-23']] }]);
    assert.deepEqual(f.patterns.map((p) => [p.stops, p.times]), [[[0, 1], [0, 0, 600, 600]]]);

    // The same file gives the same keys.
    const again = await publishAreas({ path: merged, access: 'open', storage, log: silentLogger });
    assert.deepEqual(again, areas);
  });

  it('keys a feed without Postgres rows by ref, and shows its routes while its operator is public (server#175)', async () => {
    const op = (visibility: 'public' | 'invited_eta') => ({ slug: 'gtfs-c', name: { ja: '町 c' }, defaultVisibility: visibility });
    const publish = async (visibility: 'public' | 'invited_eta'): Promise<AreaFileBody | null> => {
      const merged = join(dir, `merged-refs-${visibility}.sqlite`);
      mergeFeedFiles(merged, [{ path: write('9000020281000-c', 28, true), attribution: attributionRow, access: 'open', prefId: 28 }], { build: `b-${visibility}` },
        { operators: new Map([['op-9000020281000-c', op(visibility)]]), routes: new Map(), slugHistory: [], codes: [] });
      const stored = new Map<string, Buffer>();
      const storage: Storage = {
        put: (key, body) => { stored.set(key, body); return Promise.resolve(); },
        get: (key) => Promise.resolve(stored.get(key) ?? null),
        putFile: () => Promise.reject(new Error('not used')),
        getToFile: () => Promise.reject(new Error('not used')),
        delete: (key) => { stored.delete(key); return Promise.resolve(); },
      };
      const areas = await publishAreas({ path: merged, access: 'open', storage, log: silentLogger });
      const file = areas.files.find((x) => x.id === 'jp-28');
      return file ? parse(gunzipSync(stored.get(file.key) ?? Buffer.alloc(0)).toString('utf8')) : null;
    };
    const f = await publish('public');
    assert.ok(f);
    const ref = (id: string) => `9000020281000-c:${id}`;
    assert.deepEqual(f.routes.map((r) => [r.id, r.ref]), [[ref('R1'), ref('R1')]], 'shown: no Postgres row says otherwise');
    assert.deepEqual(f.stops.map((s) => [s.id, s.ref]), [[ref('S1'), ref('S1')], [ref('S2'), ref('S2')]]);
    assert.deepEqual(f.trips.map((t) => [t.id, t.ref]), [[ref('T1'), ref('T1')], [ref('T2'), ref('T2')]], 'every trip of the file');
    assert.deepEqual(f.patterns.map((p) => p.stops), [[0, 1], [1, 0]]);
    assert.equal(f.calendars.length, 1);
    assert.equal(await publish('invited_eta'), null, 'an operator that is not public shows no routes: no area file');
  });

  it('carries the flat fare, boarding rules and stop headsigns from the feed\'s files (server#111, server#114)', () => {
    const key = '9000020281000-d';
    const m = buildModel(openFeed(minimalFeed({
      'fare_attributes.txt': 'fare_id,price,currency_type,payment_method,transfers\nF,100,JPY,0,0\n',
      'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign,pickup_type,drop_off_type\n'
        + 'T1,08:00:00,08:00:00,S1,1,市役所方面,0,1\nT1,08:10:00,08:10:00,S2,2,,2,3\nT1,08:20:00,08:20:00,S1,3,,1,0\n',
      'translations.txt': 'table_name,field_name,language,translation,record_id,record_sub_id,field_value\nstop_times,stop_headsign,en,For City Hall,T1,1,\n',
    })));
    const path = join(dir, `${key}.sqlite`);
    const none = { routes: new Map(), stops: new Map(), shapes: new Map(), calendars: new Map(), patterns: new Map(), trips: new Map() };
    writeFeedFile(path, { key, organizationId: 'org', feedId: key, prefId: 28, versionId: 'v', fileUid: 'uid', name: { ja: 'D' }, timezone: 'Asia/Tokyo', operatorPgId: 'op-d' }, m, none);
    const merged = join(dir, 'merged-d.sqlite');
    mergeFeedFiles(merged, [
      { path: write('9000020162043-b', 16, true), attribution: attributionRow, access: 'open', prefId: 16 },
      { path, attribution: attributionRow, access: 'open', prefId: 28 },
    ], { build: 'b-d' }, {
      operators: new Map([['op-d', { slug: 'gtfs-d', name: { ja: 'D' }, defaultVisibility: 'public' as const }]]), routes: new Map(), slugHistory: [], codes: [],
    });
    const db = new DatabaseSync(merged, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`select pickup_type, drop_off_type, headsign from pattern_stop ps join pattern p on p.id = ps.pattern
                                     join feed f on f.id = p.feed where f.key = ? order by seq`).all(key).map((r) => Object.values(r)), [
        [0, 1, '{"ja":"市役所方面","en":"For City Hall"}'], [2, 3, null], [1, 0, null],
      ], 'the file keeps the types as the feed gives them');
      const rows = [...readAreaRows(db, 28, 'open').values()];
      const f = parse(buildAreas(rows, 'open').areas[0]?.json ?? '');
      assert.equal(f.operators[0]?.fare, 100);
      assert.deepEqual(f.patterns, [{
        route: 0, stops: [0, 1, 0], times: [0, 0, 600, 600, 1200, 1200], noPickup: [2], noDropOff: [0],
        headsigns: [{ ja: '市役所方面', en: 'For City Hall' }, null, null],
      }], 'by arrangement (2, 3) counts as allowed');
    } finally {
      db.close();
    }
  });

  it('keeps restricted feeds out of the open files and catalogue, also with the same operator and prefecture (server#217)', async () => {
    const merged = join(dir, 'merged-access.sqlite');
    const feeds = ['9000020281000-open', '9000020281000-shut', '9000020162043-shut'] as const;
    mergeFeedFiles(merged, feeds.map((k) => ({
      path: write(k, k.startsWith('9000020162043') ? 16 : 28, true), attribution: { ...attributionRow, feed_name: k },
      access: k.endsWith('open') ? 'open' as const : 'restricted' as const, prefId: k.startsWith('9000020162043') ? 16 : 28,
    })), { build: 'b-access' }, {
      operators: new Map(feeds.map((k) => [`op-${k}`, { slug: `gtfs-${k}`, name: { ja: `町 ${k}` }, defaultVisibility: 'public' as const }])), routes: new Map(), slugHistory: [], codes: [],
    });
    // The worst case: one operator with an open and a restricted feed.
    const edit = new DatabaseSync(merged);
    edit.exec("update feed set operator_pg_id = 'op-both', operator_slug = 'both' where pref_id = 28");
    edit.close();
    const run = async (access: 'open' | 'restricted') => {
      const stored = new Map<string, Buffer>();
      const storage: Storage = {
        put: (key, body) => { stored.set(key, body); return Promise.resolve(); },
        get: (key) => Promise.resolve(stored.get(key) ?? null),
        putFile: () => Promise.reject(new Error('not used')),
        getToFile: () => Promise.reject(new Error('not used')),
        delete: (key) => { stored.delete(key); return Promise.resolve(); },
      };
      const areas = await publishAreas({ path: merged, access, storage, log: silentLogger });
      const text = [...stored].map(([key, body]) => (key.endsWith('.gz') ? gunzipSync(body) : body).toString('utf8')).join('\n');
      const catalogue = JSON.parse(stored.get(areas.catalogue.key)?.toString('utf8') ?? '') as { areas: { url: string }[] };
      return { keys: [...stored.keys()], ids: areas.files.map((f) => f.id), text, urls: catalogue.areas.map((a) => a.url) };
    };
    const open = await run('open');
    assert.deepEqual(open.ids, ['jp-28']);
    assert.ok(open.text.includes('9000020281000-open:S1'));
    assert.ok(!open.text.includes('-shut'), 'nothing of a restricted feed');
    assert.ok(open.urls.every((u) => u.startsWith('/v1/public/areas/')));
    const restricted = await run('restricted');
    assert.deepEqual(restricted.ids, ['jp-16', 'jp-28']);
    assert.ok(restricted.text.includes('9000020281000-shut:S1'));
    assert.ok(!restricted.text.includes('9000020281000-open'));
    assert.ok(restricted.urls.every((u) => u.startsWith('/v1/member/areas/')));
    assert.ok(restricted.keys.every((k) => k.startsWith('timetables/restricted-areas/')));
  });

  it('a feed file says restricted until the merge sets the access (server#217)', () => {
    const db = new DatabaseSync(write('9000020281000-e', 28, true), { readOnly: true });
    try {
      assert.deepEqual({ ...db.prepare('select access from feed').get() }, { access: 'restricted' });
      assert.throws(() => db.prepare("insert into feed (access) values ('other')").run());
    } finally {
      db.close();
    }
  });

  it('extras in a fixed order for the build id', () => {
    const op = (slug: string) => ({ slug, name: {}, defaultVisibility: 'public' as const });
    const a: PgExtras = { operators: new Map([['b', op('b')], ['a', op('a')]]), routes: new Map(), slugHistory: [], codes: [] };
    const b: PgExtras = { operators: new Map([['a', op('a')], ['b', op('b')]]), routes: new Map(), slugHistory: [], codes: [] };
    assert.equal(JSON.stringify(extrasKey(a)), JSON.stringify(extrasKey(b)));
  });
});
