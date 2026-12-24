import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { openFeed } from '../../src/feed.ts';
import { charLength } from '../../src/limits.ts';
import { buildModel, parseTime, toRanges } from '../../src/model.ts';
import { decide } from '../../src/policy.ts';
import { planVersions, todayJst } from '../../src/versions.ts';
import type { VersionRow } from '../../src/versions.ts';
import { minimalFeed } from '../zipbuilder.ts';

const model = (extra: Record<string, string> = {}) => buildModel(openFeed(minimalFeed(extra)));

describe('mapping', () => {
  it('maps a minimal feed', () => {
    const m = model();
    assert.deepEqual(m.fatal, []);
    assert.equal(m.routes.length, 1);
    assert.deepEqual(m.stops.map((s) => s.gtfsId), ['S1', 'S2']);
    assert.deepEqual(m.calendars, [{ gtfsId: '平日', name: '平日', weekdays: 31, startDate: '2026-12-01', endDate: '2027-03-31' }]);
    const [p, ...more] = m.patterns;
    assert.ok(p && more.length === 0);
    assert.deepEqual(p.stops, [
      { stopSequence: 1, stopGtfsId: 'S1', arrival: 0, departure: 0 },
      { stopSequence: 2, stopGtfsId: 'S2', arrival: 600, departure: 600 },
    ]);
    assert.equal(p.name, '駅前 → 市役所');
    assert.deepEqual(m.trips, [{ gtfsId: 'T1', patternKey: p.key, calendarGtfsId: '平日', startTime: 28_800, headsign: null }]);
    assert.deepEqual(m.agencyName, { ja: 'Test Bus' });
    assert.ok(decide(m).ok);
  });

  it('shares one pattern between trips with the same stops and times, not between different times', () => {
    const m = model({
      'trips.txt': 'route_id,service_id,trip_id\nR1,平日,T1\nR1,平日,T2\nR1,平日,T3\n',
      'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
        + 'T1,08:00:00,08:00:00,S1,1\nT1,08:10:00,08:10:00,S2,2\n'
        + 'T2,09:00:00,09:00:00,S1,1\nT2,09:10:00,09:10:00,S2,2\n'
        + 'T3,17:00:00,17:00:00,S1,1\nT3,17:15:00,17:15:00,S2,2\n',
    });
    assert.equal(m.trips.length, 3);
    assert.equal(m.patterns.length, 2);
    assert.equal(m.trips[0]?.patternKey, m.trips[1]?.patternKey);
  });

  it('keeps boarding rules and stop headsigns, and patterns that differ only in these apart (server#114)', () => {
    const times = (trip: string, extra: [string, string]): string => `${trip},08:00:00,08:00:00,S1,1,${extra[0]}\n${trip},08:10:00,08:10:00,S2,2,${extra[1]}\n`;
    const m = model({
      'trips.txt': `route_id,service_id,trip_id\n${['T1', 'T2', 'T3', 'T4', 'T5'].map((t) => `R1,平日,${t}\n`).join('')}`,
      'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign,pickup_type,drop_off_type\n'
        + times('T1', ['市役所方面,0,1', ',1,']) + times('T2', ['市役所方面,,1', ',1,0']) + times('T3', [',0,1', ',1,0']) + times('T4', [',,', ',0,0']) + times('T5', [',9,x', ',,']),
      'translations.txt': 'table_name,field_name,language,translation,record_id,record_sub_id,field_value\nstop_times,stop_headsign,en,For City Hall,,,市役所方面\n',
    });
    assert.equal(m.patterns.length, 3);
    const keyOf = (id: string) => m.trips.find((t) => t.gtfsId === id)?.patternKey;
    assert.equal(keyOf('T1'), keyOf('T2'), 'empty is regular');
    assert.equal(keyOf('T4'), keyOf('T5'), 'an unknown type is regular');
    assert.equal(keyOf('T4'), model().patterns[0]?.key, 'a pattern without any of it keeps its key');
    assert.deepEqual(m.patterns[0]?.stops, [
      { stopSequence: 1, stopGtfsId: 'S1', arrival: 0, departure: 0, dropOff: 1, headsign: { ja: '市役所方面', en: 'For City Hall' } },
      { stopSequence: 2, stopGtfsId: 'S2', arrival: 600, departure: 600, pickup: 1 },
    ]);
  });

  it('one flat fare per feed, only when every ride costs the same (server#111)', () => {
    const attributes = (...rows: string[]) => `fare_id,price,currency_type,payment_method,transfers,agency_id\n${rows.map((r) => `${r}\n`).join('')}`;
    const rules = (...rows: string[]) => `fare_id,route_id,origin_id,destination_id,contains_id\n${rows.map((r) => `${r}\n`).join('')}`;
    const fare = (a: string | null, r: string | null = null, extra: Record<string, string> = {}) =>
      model({ ...(a === null ? {} : { 'fare_attributes.txt': a }), ...(r === null ? {} : { 'fare_rules.txt': r }), ...extra }).flatFare;
    assert.equal(fare(null), null);
    assert.equal(fare(attributes()), null);
    assert.equal(fare(attributes('F,210,JPY,0,0,')), 210);
    assert.equal(fare(attributes('F,210.00,JPY,0,0,A', 'G,210,JPY,0,,')), 210, 'two fares of one price');
    assert.equal(fare(attributes('F,0,JPY,0,0,')), 0, 'free');
    for (const bad of ['F,2.5,JPY,0,0,', 'F,210,USD,0,0,', 'F,210,,0,0,', 'F,,JPY,0,0,', 'F,-1,JPY,0,0,', 'F,9999999,JPY,0,0,', ',210,JPY,0,0,']) assert.equal(fare(attributes(bad)), null, bad);
    assert.equal(fare(attributes('F,210,JPY,0,0,', 'C,110,JPY,0,0,')), null, 'two prices');
    assert.equal(fare(attributes('F,210,JPY,0,0,'), rules('F,R1,,,')), 210, 'the one route');
    assert.equal(fare(attributes('F,210,JPY,0,0,'), rules('F,R9,,,')), null, 'no fare for the imported route');
    assert.equal(fare(attributes('F,210,JPY,0,0,'), rules('F,R1,Z1,Z2,')), null, 'by zone');
    assert.equal(fare(attributes('F,210,JPY,0,0,'), rules('F,,,,Z1')), null, 'by zone passed');
    assert.equal(fare(attributes('F,210,JPY,0,0,'), 'fare_id,route_id\nF,"R1\n'), null, 'rules not readable');
    assert.equal(fare(attributes('F,200,JPY,0,0,'), rules('G,R1,,,')), null, 'a rule for a fare without a price');
    const zones = Array.from({ length: 300_000 }, (_, i) => `F,,Z${String(i)},Z${String(i + 1)},`);
    assert.equal(fare(attributes('F,210,JPY,0,0,'), rules(zones.join('\n'))), null, 'very many rules');
    const agencies = { 'agency.txt': 'agency_id,agency_name,agency_url,agency_timezone\nA,A Bus,https://example.org,Asia/Tokyo\nB,B Bus,https://example.org,Asia/Tokyo\n' };
    assert.equal(fare(attributes('F,210,JPY,0,0,A'), null, agencies), 210);
    assert.equal(fare(attributes('F,210,JPY,0,0,B'), null, agencies), null, 'another agency\'s fare');
  });

  it('translates stop headsigns by stop_sequence and in the old layout, and reports a long one once', () => {
    const long = '市'.repeat(600);
    const times = (a: string, b: string) => ({ 'stop_times.txt': `trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign\nT1,08:00:00,08:00:00,S1,01,${a}\nT1,08:10:00,08:10:00,S2,02,${b}\n` });
    const of = (files: Record<string, string>) => { const m = model(files); return { m, h: m.patterns[0]?.stops.map((s) => s.headsign) }; };
    assert.deepEqual(of({ ...times('駅', '駅'), 'translations.txt': 'table_name,field_name,language,translation,record_id,record_sub_id\nstop_times,stop_headsign,en,Station,T1,01\n' }).h, [{ ja: '駅', en: 'Station' }, { ja: '駅' }]);
    assert.deepEqual(of({ ...times('駅', ''), 'translations.txt': 'trans_id,lang,translation\n駅,en,Station\n' }).h, [{ ja: '駅', en: 'Station' }, undefined]);
    const cut = of(times(long, long));
    assert.deepEqual(cut.h?.[0], cut.h?.[1]);
    assert.equal(cut.m.findings.filter((f) => f.code === 'text-cut').reduce((n, f) => n + f.count, 0), 1);
  });

  it('reads names in Japanese, kana and English from both translation layouts', () => {
    const v4 = model({
      'translations.txt': 'table_name,field_name,language,translation,record_id,record_sub_id,field_value\n'
        + 'stops,stop_name,ja-Hrkt,えきまえ,S1,,\nstops,stop_name,en,Station,,,駅前\nstops,stop_name,ja,駅前,S1,,\n',
    });
    assert.deepEqual(v4.stops[0]?.name, { ja: '駅前', 'ja-Hrkt': 'えきまえ', en: 'Station' });
    const old = model({ 'translations.txt': 'trans_id,lang,translation\n市役所,en,City Hall\n市役所,ja-Hrkt,しやくしょ\n' });
    assert.deepEqual(old.stops[1]?.name, { ja: '市役所', en: 'City Hall', 'ja-Hrkt': 'しやくしょ' });
  });

  it('skips a broken translations row and keeps the others (server#162)', () => {
    const m = model({
      'translations.txt': 'trans_id,lang,translation\n駅前,en,"Station" front\n市役所,en,City Hall\n駅前,ja-Hrkt,え"き\n',
    });
    assert.ok(decide(m).ok);
    assert.deepEqual(m.stops[0]?.name, { ja: '駅前' });
    assert.deepEqual(m.stops[1]?.name, { ja: '市役所', en: 'City Hall' });
    const f = m.findings.find((x) => x.code === 'csv-row-skipped');
    assert.deepEqual(f && { count: f.count, sample: f.sample }, { count: 2, sample: ['translations.txt:2', 'translations.txt:4'] });
    assert.ok(!m.findings.some((x) => x.code === 'unreadable-file-ignored'));
  });

  it('ignores a translations file it cannot read at all instead of failing', () => {
    for (const text of ['trans_id,lang,translation\n市役所,en,"City Hall\n', '"trans_id"x,lang,translation\n市役所,en,City Hall\n']) {
      const m = model({ 'translations.txt': text });
      assert.ok(decide(m).ok);
      assert.ok(m.findings.some((f) => f.code === 'unreadable-file-ignored'));
      assert.deepEqual(m.stops[1]?.name, { ja: '市役所' });
    }
  });

  it('drops a trip whose times go backwards, and a stop outside Japan with its trips', () => {
    const m = model({
      'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\nS1,駅前,34.70000,135.20000\nS2,市役所,34.71000,135.21000\nS3,禅坊,134.98535,34.57927\n',
      'trips.txt': 'route_id,service_id,trip_id\nR1,平日,T1\nR1,平日,T2\nR1,平日,T3\n',
      'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
        + 'T1,08:00:00,08:00:00,S1,1\nT1,08:10:00,08:10:00,S2,2\n'
        + 'T2,09:10:00,09:10:00,S1,1\nT2,09:05:00,09:05:00,S2,2\n'
        + 'T3,10:00:00,10:00:00,S1,1\nT3,10:10:00,10:10:00,S3,2\n',
    });
    assert.deepEqual(m.trips.map((t) => t.gtfsId), ['T1']);
    assert.deepEqual(m.findings.filter((f) => f.code.startsWith('trip-') || f.code.startsWith('stop-')).map((f) => [f.code, f.sample]), [
      ['stop-outside-japan', ['S3']],
      ['trip-times-backwards', ['T2']],
      ['trip-unknown-or-dropped-stop', ['T3']],
    ]);
    assert.equal(decide(m).ok, false, 'two of three trips dropped is a broken feed');
  });

  it('keeps colours only as valid pairs, and the route type', () => {
    const m = model({ 'routes.txt': 'route_id,agency_id,route_long_name,route_type,route_color,route_text_color\nR1,A,線,0,,FFFFFF\n' });
    assert.deepEqual([m.routes[0]?.color, m.routes[0]?.textColor, m.routes[0]?.routeType], [null, null, 0]);
  });

  it('turns calendar dates into ranges; a service only in calendar_dates runs on its dates', () => {
    const m = model({
      'trips.txt': 'route_id,service_id,trip_id\nR1,臨時,T1\n',
      'calendar_dates.txt': 'service_id,date,exception_type\n臨時,20261229,1\n臨時,20261230,1\n臨時,20261231,1\n臨時,20270105,1\n平日,20261231,2\n',
    });
    assert.deepEqual(m.calendars, [{ gtfsId: '臨時', name: '臨時', weekdays: 0, startDate: '2026-12-29', endDate: '2027-01-05' }]);
    assert.deepEqual(m.exceptions.map((e) => [e.startDate, e.endDate, e.type]), [
      ['2026-12-29', '2026-12-31', 'added'],
      ['2027-01-05', '2027-01-05', 'added'],
    ]);
  });

  it('blocks a feed without calendars or trips', () => {
    const m = buildModel(openFeed(minimalFeed({ 'calendar.txt': '' })));
    assert.deepEqual(decide(m).blocking.map((b) => b.code).sort(), ['no-trips', 'too-many-trips-dropped']);
    const noCal = model();
    assert.ok(decide(noCal).ok);
  });

  it('fills times GTFS allows to leave out, and drops unreadable ones', () => {
    const m = model({
      'trips.txt': 'route_id,service_id,trip_id\nR1,平日,T1\nR1,平日,T2\nR1,平日,T3\n',
      'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\nS1,駅前,34.70000,135.20000\nS2,市役所,34.71000,135.21000\nS3,港,34.72000,135.22000\n',
      'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
        + 'T1,,08:00:00,S1,1\nT1,,,S2,2\nT1,08:10:00,08:10:00,S3,3\n'
        + 'T2,09:00:00,09:00:00,S1,1\nT2,9:0x:00,09:05:00,S2,2\nT2,09:10:00,09:10:00,S3,3\n'
        + 'T3,10:00:00,10:00:00,S1,\nT3,10:10:00,10:10:00,S2,2\n',
    });
    assert.deepEqual(m.trips.map((t) => t.gtfsId), ['T1']);
    assert.deepEqual(m.patterns[0]?.stops.map((s) => [s.arrival, s.departure]), [[0, 0], [300, 300], [600, 600]]);
    assert.deepEqual(m.findings.filter((f) => f.code.startsWith('t')).map((f) => [f.code, f.sample]), [
      ['times-interpolated', ['T1']],
      ['trip-without-times', ['T2']],
      ['trip-bad-stop-sequence', ['T3']],
    ]);
  });

  it('cuts names over the database limits instead of failing the feed, with a warning per cut (server#134)', () => {
    const stopAt = '停'.repeat(500);
    const stopOver = '𠮷'.repeat(501);
    const head = 'ゆき'.repeat(300);
    const m = model({
      'agency.txt': `agency_id,agency_name,agency_url,agency_timezone\nA,${'バ'.repeat(600)},https://example.org,Asia/Tokyo\n`,
      'stops.txt': `stop_id,stop_name,stop_lat,stop_lon,platform_code\nS1,${stopAt},34.70000,135.20000,${'1'.repeat(51)}\nS2,${stopOver},34.71000,135.21000,\n`,
      'routes.txt': `route_id,agency_id,route_short_name,route_long_name,route_type\nR1,A,${'系'.repeat(101)},${'線'.repeat(501)},3\n`,
      'trips.txt': `route_id,service_id,trip_id,trip_headsign\nR1,平日,T1,${head}\n`,
      'translations.txt': `table_name,field_name,language,translation,record_id\nstops,stop_name,en,${'x'.repeat(700)},S2\n`,
    });
    assert.ok(decide(m).ok);
    const [s1, s2] = m.stops;
    assert.equal(s1?.name.ja, stopAt, 'at the limit: unchanged');
    assert.equal(s2?.name.ja, `${'𠮷'.repeat(499)}…`);
    assert.equal(s2.name.en, `${'x'.repeat(499)}…`);
    assert.equal(s1.platformCode, `${'1'.repeat(49)}…`);
    assert.equal(m.routes[0]?.name.ja, `${'線'.repeat(499)}…`);
    assert.equal(m.routes[0].shortName, `${'系'.repeat(99)}…`);
    assert.equal(m.trips[0]?.headsign?.ja, `${head.slice(0, 499)}…`);
    assert.equal(m.agencyName?.ja, `${'バ'.repeat(499)}…`);
    assert.ok(charLength(m.patterns[0]?.name ?? '') <= 200);
    assert.deepEqual(m.cuts.map((c) => [c.file, c.id, c.field, c.lang, c.length, c.max]), [
      ['agency.txt', 'A', 'agency_name', 'ja', 600, 500],
      ['stops.txt', 'S1', 'platform_code', null, 51, 50],
      ['stops.txt', 'S2', 'stop_name', 'ja', 501, 500],
      ['stops.txt', 'S2', 'stop_name', 'en', 700, 500],
      ['routes.txt', 'R1', 'route_long_name', 'ja', 501, 500],
      ['routes.txt', 'R1', 'route_short_name', null, 101, 100],
      ['trips.txt', 'T1', 'trip_headsign', 'ja', 600, 500],
    ]);
    assert.equal(m.findings.find((f) => f.code === 'text-cut')?.count, 7);
    assert.deepEqual(m.fatal, []);
  });

  it('keeps at most 10 languages of a name, with a finding', () => {
    const langs = ['en', 'ja-Hrkt', 'ko', 'zh-Hans', 'zh-Hant', 'fr', 'de', 'es', 'it', 'pt', 'th'];
    const m = model({
      'translations.txt': `table_name,field_name,language,translation,record_id\n${langs.map((l) => `stops,stop_name,${l},${l},S1`).join('\n')}\n`,
    });
    assert.deepEqual(Object.keys(m.stops[0]?.name ?? {}), ['ja', 'en', 'ja-Hrkt', 'ko', 'zh-Hans', 'zh-Hant', 'fr', 'de', 'es', 'it']);
    assert.deepEqual(m.findings.find((f) => f.code === 'languages-cut')?.sample, ['stops.txt:stop_name:S1']);
  });

  it('skips records whose id is over 255 characters, and trips over 500 stops, instead of failing the feed', () => {
    const longId = 'あ'.repeat(256);
    // 255 code points, 510 UTF-16 units: within the limit.
    const okId = '𠮷'.repeat(255);
    const stopIds = (n: number) => Array.from({ length: n }, (_, i) => `S${String(i)}`);
    const time = (i: number) => `${String(10 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00`;
    const longTrip = (trip: string, n: number) => stopIds(n).map((id, i) => `${trip},${time(i)},${time(i)},${id},${String(i + 1)}`).join('\n');
    const plain = [...Array.from({ length: 16 }, (_, i) => `T${String(i + 1)}`), okId, longId, 'TR', 'TC', 'TS'];
    const tripRoute = (t: string) => (t === 'TR' ? longId : 'R1');
    const tripService = (t: string) => (t === 'TC' ? longId : '平日');
    const m = model({
      'stops.txt': `stop_id,stop_name,stop_lat,stop_lon\nS1,駅前,34.70000,135.20000\nS2,市役所,34.71000,135.21000\n${longId},長い,34.72,135.22\n`
        + `SU,${'使'.repeat(501)},34.72,135.22\n${stopIds(501).map((id) => `${id},多,34.73,135.23`).join('\n')}\n`,
      'routes.txt': `route_id,agency_id,route_long_name,route_type\nR1,A,循環線,3\n${longId},A,長い線,3\n`,
      'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n'
        + `平日,1,1,1,1,1,0,0,20261201,20270331\n${longId},1,1,1,1,1,0,0,20261201,20270331\n`,
      'calendar_dates.txt': `service_id,date,exception_type\n${longId},20261229,2\n${longId},20261230,2\n`,
      'shapes.txt': `shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n${[1, 2, 3].map((i) => `${longId},34.7${String(i)},135.2,${String(i)}`).join('\n')}\n`,
      'trips.txt': `route_id,service_id,trip_id,shape_id\n${plain.map((t) => `${tripRoute(t)},${tripService(t)},${t},${t === 'TS' ? longId : ''}`).join('\n')}\n`
        + 'R1,平日,TA,\nR1,平日,TB,\n',
      'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
        + `${plain.map((t) => `${t},08:00:00,08:00:00,S1,1\n${t},08:10:00,08:10:00,S2,2`).join('\n')}\n`
        + `${longTrip('TA', 500)}\n${longTrip('TB', 501)}\n`,
    });
    const ids = m.trips.map((t) => t.gtfsId);
    assert.ok(ids.includes(okId) && ids.includes('TA') && ids.includes('TS'));
    assert.ok(!ids.includes(longId) && !ids.includes('TB') && !ids.includes('TR') && !ids.includes('TC'));
    assert.equal(m.patterns.find((p) => p.stops.length === 500)?.stops.length, 500, 'exactly 500 stops: kept');
    assert.equal(m.trips.find((t) => t.gtfsId === 'TS')?.patternKey, m.trips.find((t) => t.gtfsId === 'T1')?.patternKey, 'the too-long shape is ignored');
    assert.deepEqual(m.findings.filter((f) => f.code.endsWith('-too-long') || f.code === 'trip-too-many-stops').map((f) => [f.code, f.count]), [
      ['stop-id-too-long', 1],
      ['route-id-too-long', 1],
      ['shape-id-too-long', 1],
      ['calendar-id-too-long', 1],
      ['trip-id-too-long', 1],
      ['trip-too-many-stops', 1],
    ]);
    assert.deepEqual(m.cuts, [], 'the long name of a stop no trip uses is not reported');
    assert.ok(m.findings.every((f) => f.sample.every((x) => x.isWellFormed() && charLength(x) <= 100)));
    assert.ok(decide(m).ok, 'five of 25 trips dropped is within the policy');
  });

  it('cuts a calendar name (its service_id) to 200 characters', () => {
    const id = '平'.repeat(201);
    const m = model({
      'calendar.txt': `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n${id},1,1,1,1,1,0,0,20261201,20270331\n`,
      'trips.txt': `route_id,service_id,trip_id\nR1,${id},T1\n`,
    });
    assert.equal(m.calendars[0]?.gtfsId, id);
    assert.equal(m.calendars[0].name, `${'平'.repeat(199)}…`);
    assert.deepEqual(m.cuts, [{ file: 'calendar.txt', id, field: 'service_id', lang: null, length: 201, max: 200 }]);
  });

  it('parses GTFS times past midnight and merges dates', () => {
    assert.equal(parseTime('25:10:00'), 90_600);
    assert.equal(parseTime('8:05:00'), 29_100);
    assert.equal(parseTime('8:5:00'), null);
    assert.deepEqual(toRanges(['2026-12-31', '2027-01-01', '2026-12-30', '2027-01-03']), [
      { start: '2026-12-30', end: '2027-01-01' },
      { start: '2027-01-03', end: '2027-01-03' },
    ]);
  });
});

describe('versions', () => {
  const v = (id: string, status: VersionRow['status'], startsOn: string | null, fetched: number, rid: VersionRow['rid'] = 'current'): VersionRow =>
    ({ id, fileUid: id, rid, status, startsOn, fetchedAt: new Date(fetched) });

  it('applies the first file at once', () => {
    assert.deepEqual(planVersions([v('a', 'received', '2026-04-01', 1)], '2026-12-02', null), { apply: 'a', stage: null, withdraw: [] });
  });

  it('stages a next timetable and applies it on its start date', () => {
    const rows = [v('a', 'active', '2026-04-01', 1), v('n', 'received', '2026-12-10', 2, 'next')];
    assert.deepEqual(planVersions(rows, '2026-12-02', new Set(['a', 'n'])), { apply: null, stage: 'n', withdraw: [] });
    const staged = [v('a', 'active', '2026-04-01', 1), v('n', 'staged', '2026-12-10', 2, 'next')];
    assert.deepEqual(planVersions(staged, '2026-12-09', new Set(['a', 'n'])), { apply: null, stage: null, withdraw: [] });
    assert.deepEqual(planVersions(staged, '2026-12-10', new Set(['a', 'n'])), { apply: 'n', stage: null, withdraw: [] });
  });

  it('applies a next timetable that has already started, even while the old file is still current', () => {
    const rows = [v('a', 'active', '2026-10-13', 1), v('n', 'received', '2026-12-02', 2, 'next')];
    assert.equal(planVersions(rows, '2026-12-02', new Set(['a', 'n'])).apply, 'n');
  });

  it('withdraws a staged file the repository no longer offers, and an older staged one', () => {
    const rows = [v('a', 'active', '2026-04-01', 1), v('n', 'staged', '2026-12-10', 2, 'next')];
    assert.deepEqual(planVersions(rows, '2026-12-05', new Set(['a'])), { apply: null, stage: null, withdraw: ['n'] });
    const two = [v('n', 'staged', '2026-12-10', 2, 'next'), v('m', 'received', '2026-12-20', 3, 'next')];
    assert.deepEqual(planVersions(two, '2026-12-05', new Set(['a', 'm'])), { apply: null, stage: 'm', withdraw: ['n'] });
  });

  it('applies the latest-starting of several due files', () => {
    const rows = [v('a', 'received', '2026-04-01', 1), v('b', 'received', '2026-10-01', 2), v('c', 'staged', '2026-12-01', 3, 'next')];
    assert.deepEqual(planVersions(rows, '2026-12-02', null), { apply: 'c', stage: null, withdraw: ['a', 'b'] });
  });

  it('never applies a file that starts before the active timetable', () => {
    const rows = [v('n', 'active', '2026-12-10', 2, 'next'), v('old2', 'received', '2026-11-01', 3)];
    assert.deepEqual(planVersions(rows, '2026-12-11', null), { apply: null, stage: null, withdraw: ['old2'] });
    const newer = [v('n', 'active', '2026-12-10', 2, 'next'), v('fix', 'received', '2026-12-10', 3)];
    assert.equal(planVersions(newer, '2026-12-11', null).apply, 'fix', 'a corrected file of the same period is applied');
  });

  it('knows the date in Japan', () => {
    assert.equal(todayJst(new Date('2026-12-01T15:30:00Z')), '2026-12-02');
    assert.equal(todayJst(new Date('2026-12-01T14:59:00Z')), '2026-12-01');
  });
});
