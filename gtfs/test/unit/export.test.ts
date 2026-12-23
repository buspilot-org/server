import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseCsv } from '../../src/csv.ts';
import type { ProblemCode } from '../../src/export/build.ts';
import { buildFeed, gtfsTime, textColorOn } from '../../src/export/build.ts';
import { feedVersion, publishable } from '../../src/export/export.ts';
import type { ExportSource } from '../../src/export/source.ts';
import { writeCsv } from '../../src/export/write-csv.ts';
import { writeZip } from '../../src/export/write-zip.ts';
import type { Finding, ToolResult } from '../../src/validate.ts';
import { listZip, readEntry } from '../../src/zip.ts';
import { townSource } from '../export-fixture.ts';

type Rows = Record<string, string>[];
const table = (source: ExportSource, file: string): Rows => parseCsv(buildFeed(source, 'v1').files.get(file) ?? '').rows.map((r) => ({ ...r }));
const codes = (source: ExportSource): ProblemCode[] => buildFeed(source, 'v1').problems.map((p) => p.code);

/** The town with one change. */
function changed(change: (s: ExportSource) => void): ExportSource {
  const s = townSource();
  change(s);
  return s;
}
const first = <T>(list: T[]): T => {
  const [item] = list;
  if (item === undefined) throw new Error('empty');
  return item;
};

describe('GTFS export: files', () => {
  it('writes the town without a problem', () => {
    const { files, problems } = buildFeed(townSource(), 'v1');
    assert.deepEqual(problems, []);
    assert.deepEqual([...files.keys()].sort(), [
      'agency.txt', 'calendar.txt', 'calendar_dates.txt', 'fare_attributes.txt', 'fare_rules.txt', 'feed_info.txt',
      'routes.txt', 'shapes.txt', 'stop_times.txt', 'stops.txt', 'translations.txt', 'trips.txt',
    ]);
  });

  it('uses the corporate number as agency id, else the operator id', () => {
    assert.equal(first(table(townSource(), 'agency.txt')).agency_id, '7000012050002');
    const without = changed((s) => { s.publication.corporateNumber = null; });
    assert.equal(first(table(without, 'agency.txt')).agency_id, without.operator.id);
    assert.equal(first(table(without, 'routes.txt')).agency_id, without.operator.id);
  });

  it('keeps source ids where there are any', () => {
    assert.deepEqual(table(townSource(), 'stops.txt').map((r) => r.stop_id), ['stop-1', 'yakuba', 'stop-3']);
    assert.equal(table(townSource(), 'stop_times.txt')[1]?.stop_id, 'yakuba');
  });

  it('clips the calendar to the feed and lists only the days that differ', () => {
    assert.deepEqual(table(townSource(), 'calendar.txt'), [{
      service_id: 'cal-1', monday: '1', tuesday: '1', wednesday: '1', thursday: '1', friday: '1', saturday: '0', sunday: '0',
      start_date: '20261223', end_date: '20270324',
    }]);
    assert.deepEqual(table(townSource(), 'calendar_dates.txt').map((r) => `${r.date ?? ''} ${r.exception_type ?? ''}`),
      ['20270101 2', '20270111 2', '20270211 2', '20270223 2', '20270322 2']);
  });

  it('writes a calendar with added days only without a calendar.txt row', () => {
    const s = changed((x) => {
      first(x.calendars).endDate = '2026-12-01';
      x.days = [{ calendarId: 'cal-1', day: '2026-12-24', regular: false, runs: true }];
    });
    const { files } = buildFeed(s, 'v1');
    assert.equal(files.has('calendar.txt'), false);
    assert.deepEqual(table(s, 'calendar_dates.txt'), [{ service_id: 'cal-1', date: '20261224', exception_type: '1' }]);
  });

  it('writes times past midnight and distances only for a shape', () => {
    const times = table(townSource(), 'stop_times.txt');
    assert.deepEqual(times.filter((r) => r.trip_id === 'trip-2').map((r) => r.arrival_time), ['23:55:00', '23:59:00', '24:05:00']);
    assert.deepEqual(times.filter((r) => r.trip_id === 'trip-1').map((r) => r.shape_dist_traveled), ['0.0', '872.0', '2048.0']);
    assert.deepEqual(times.filter((r) => r.trip_id === 'trip-3').map((r) => r.shape_dist_traveled), ['', '']);
  });

  it('leaves distances out when they do not grow', () => {
    const s = changed((x) => { const p = first(x.patterns).stops[1]; if (p) p.dist = 0; });
    assert.ok(table(s, 'stop_times.txt').every((r) => r.shape_dist_traveled === ''));
  });

  it('writes both route colours or neither', () => {
    assert.deepEqual(table(townSource(), 'routes.txt').map((r) => [r.route_color, r.route_text_color]), [['1E6FD9', 'FFFFFF'], ['', '']]);
    assert.equal(textColorOn('FFE000'), '000000');
  });

  it('writes one fare per price', () => {
    assert.deepEqual(table(townSource(), 'fare_attributes.txt').map((r) => [r.fare_id, r.price]), [['fare-0', '0'], ['fare-200', '200']]);
    assert.deepEqual(table(townSource(), 'fare_rules.txt').map((r) => [r.fare_id, r.route_id]), [['fare-200', 'route-1'], ['fare-0', 'route-2']]);
  });

  it('writes no price for a route whose fare varies', () => {
    const one = changed((s) => { const r = first(s.routes); r.fareKind = 'varies'; r.fareYen = null; });
    assert.deepEqual(table(one, 'fare_rules.txt').map((r) => r.route_id), ['route-2']);
    const all = buildFeed(changed((s) => { for (const r of s.routes) { r.fareKind = 'varies'; r.fareYen = null; } }), 'v1');
    assert.equal(all.withoutFares, true);
    assert.equal(all.files.has('fare_attributes.txt'), false);
    assert.deepEqual(all.problems, []);
  });

  it('translates names, without repeating the Japanese ones', () => {
    const rows = table(townSource(), 'translations.txt');
    assert.ok(rows.every((r) => r.language !== 'ja'));
    assert.deepEqual(rows.filter((r) => r.record_id === 'yakuba').map((r) => [r.language, r.translation]), [['en', 'Town Hall'], ['ja-Hrkt', 'やくばほんちょう']]);
  });

  it('names the last stop where a trip has no destination, except on a loop', () => {
    assert.deepEqual(table(townSource(), 'trips.txt').map((r) => r.trip_headsign), ['病院', '病院', '病院']);
    const loop = changed((s) => { const p = first(s.patterns).stops[2]; if (p) p.stopId = 'stop-1'; });
    assert.deepEqual(table(loop, 'trips.txt').map((r) => r.trip_headsign), ['病院', '', '病院']);
  });

  it('leaves out what no exported trip uses', () => {
    const s = changed((x) => { x.trips = x.trips.filter((t) => t.routeId === 'route-2'); });
    assert.deepEqual(table(s, 'stops.txt').map((r) => r.stop_id), ['stop-1', 'stop-3']);
    assert.equal(buildFeed(s, 'v1').files.has('shapes.txt'), false);
    assert.deepEqual(table(s, 'fare_attributes.txt').map((r) => r.fare_id), ['fare-0']);
  });
});

describe('GTFS export: problems', () => {
  const cases: [string, (s: ExportSource) => void, ProblemCode[]][] = [
    ['no website', (s) => { s.publication.website = null; }, ['no-website']],
    ['holidays not filled in to the end', (s) => { s.holidaysTo = '2026-12-31'; }, ['holidays-missing']],
    ['no public trips', (s) => { s.trips = []; }, ['no-trips']],
    ['a calendar that never runs', (s) => { for (const d of s.days) d.runs = false; }, ['no-trips']],
    ['nothing in the next week', (s) => { s.days = s.days.filter((d) => d.day > '2027-01-10'); }, ['no-trips-soon']],
    ['a stop without a reading', (s) => { delete first(s.stops).name['ja-Hrkt']; }, ['stop-no-reading']],
    ['a stop without a Japanese name', (s) => { first(s.stops).name = { en: 'Station' }; }, ['stop-no-japanese-name']],
    ['a Latin name needs no reading', (s) => { first(s.stops).name = { ja: 'AEON', en: 'AEON' }; }, []],
    ['a stop without an English name', (s) => { delete first(s.stops).name.en; }, ['stop-no-english-name']],
    ['a route without a fare', (s) => { const r = first(s.routes); r.fareKind = null; r.fareYen = null; }, ['route-no-fare']],
    ['a pattern with one stop', (s) => { first(s.patterns).stops.length = 1; }, ['pattern-too-short']],
    ['times going backwards', (s) => { const p = first(s.patterns).stops[2]; if (p) p.arrival = 100; }, ['pattern-time-backwards']],
  ];
  for (const [name, change, expected] of cases) {
    it(name, () => { assert.deepEqual(codes(changed(change)), expected); });
  }

  it('names the row to fix', () => {
    const { problems } = buildFeed(changed((s) => { delete first(s.stops).name['ja-Hrkt']; }), 'v1');
    assert.deepEqual(problems, [{ code: 'stop-no-reading', severity: 'error', id: 'stop-1', name: '駅前' }]);
  });
});

describe('GTFS export: may it be published', () => {
  const tool = (findings: Finding[], status: ToolResult['status'] = 'ok'): ToolResult => ({ tool: 'gtfs-jp-kit', status, ms: 1, findings });
  const finding = (code: string, severity: Finding['severity'], file?: string): Finding => ({ tool: 'gtfs-jp-kit', code, severity, count: 1, ...(file ? { file } : {}) });

  it('only without errors and with every tool run', () => {
    assert.equal(publishable([], [tool([finding('x', 'warning')])], false), true);
    assert.equal(publishable([], [tool([finding('x', 'error')])], false), false);
    assert.equal(publishable([], [tool([], 'failed')], false), false);
    assert.equal(publishable([], [tool([], 'skipped')], false), false);
    assert.equal(publishable([{ code: 'no-website', severity: 'error' }], [], false), false);
    assert.equal(publishable([{ code: 'stop-no-english-name', severity: 'warning' }], [tool([])], false), true);
  });

  it('without a fare file only when every fare varies', () => {
    const missing = [tool([finding('missing-required-file', 'error', 'fare_attributes.txt')])];
    assert.equal(publishable([], missing, true), true);
    assert.equal(publishable([], missing, false), false);
    assert.equal(publishable([], [tool([finding('missing-required-file', 'error', 'translations.txt')])], true), false);
  });
});

describe('GTFS export: writers', () => {
  it('quotes CSV fields and keeps them on one line', () => {
    assert.equal(writeCsv(['a', 'b', 'c'], [['x, y', 'say "hi"', 'two\nlines'], [null, 0, '']]), 'a,b,c\r\n"x, y","say ""hi""",two lines\r\n,0,\r\n');
  });

  it('writes a zip our own reader reads, the same bytes every time', () => {
    const { files } = buildFeed(townSource(), 'v1');
    const zip = writeZip(files);
    assert.deepEqual(writeZip(files), zip);
    const entries = listZip(zip);
    assert.deepEqual(entries.map((e) => e.name), [...files.keys()]);
    for (const e of entries) assert.equal(readEntry(zip, e).toString('utf8'), files.get(e.name));
  });

  it('starts the version with the local date', () => {
    assert.equal(feedVersion(new Date('2026-12-23T16:15:00Z'), 'Asia/Tokyo'), '20261224_011500');
  });

  it('formats times', () => {
    assert.equal(gtfsTime(0), '00:00:00');
    assert.equal(gtfsTime(90_061), '25:01:01');
  });
});
