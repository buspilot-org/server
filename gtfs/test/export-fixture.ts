/** A small town's public buses, as the exporter reads them (server#44). */
import type { ExportSource } from '../src/export/source.ts';

const day = (from: string, n: number): string => new Date(Date.parse(`${from}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** 90 days from yesterday, weekdays without the holidays of the turn of the year. */
export function townSource(from = '2026-12-23'): ExportSource {
  const holidays = new Set(['2027-01-01', '2027-01-11', '2027-02-11', '2027-02-23', '2027-03-22']);
  const days: ExportSource['days'] = [];
  for (let i = 0; i <= 91; i++) {
    const d = day(from, i);
    const weekday = ![0, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay());
    if (weekday) days.push({ calendarId: 'cal-1', day: d, regular: true, runs: !holidays.has(d) });
  }
  return {
    operator: { id: '0f000000-0000-4000-8000-000000000001', name: { ja: 'みほん町', en: 'Mihon Town' }, timezone: 'Asia/Tokyo' },
    publication: { licence: 'CC-BY-4.0', corporateNumber: '7000012050002', website: 'https://example.org/', phone: '078-123-4567', contactEmail: 'bus@example.org' },
    from, to: day(from, 91), holidaysTo: '2027-12-31',
    routes: [
      { id: 'route-1', gtfsId: null, name: { ja: '循環線', en: 'Loop line' }, shortName: '1', color: '1E6FD9', textColor: null, type: 3, fareKind: 'flat', fareYen: 200 },
      { id: 'route-2', gtfsId: null, name: { ja: '病院線', en: 'Hospital line' }, shortName: '2', color: null, textColor: 'FFFFFF', type: 3, fareKind: 'free', fareYen: null },
    ],
    stops: [
      { id: 'stop-1', gtfsId: null, name: { ja: '駅前', 'ja-Hrkt': 'えきまえ', en: 'Station' }, lat: 34.7067, lon: 135.1953, platformCode: null },
      { id: 'stop-2', gtfsId: 'yakuba', name: { ja: '役場, 本庁', 'ja-Hrkt': 'やくばほんちょう', en: 'Town Hall' }, lat: 34.6995, lon: 135.1915, platformCode: '1' },
      { id: 'stop-3', gtfsId: null, name: { ja: '病院', 'ja-Hrkt': 'びょういん', en: 'Hospital' }, lat: 34.6897, lon: 135.1866, platformCode: null },
    ],
    shapes: [{ id: 'shape-1', gtfsId: null, points: [
      { lat: 34.7067, lon: 135.1953, dist: 0 }, { lat: 34.6995, lon: 135.1915, dist: 872 }, { lat: 34.6897, lon: 135.1866, dist: 2048 },
    ] }],
    patterns: [
      { id: 'pattern-1', name: '循環', direction: 0, stops: [
        { sequence: 1, stopId: 'stop-1', arrival: 0, departure: 0, dist: 0 },
        { sequence: 2, stopId: 'stop-2', arrival: 240, departure: 270, dist: 872 },
        { sequence: 3, stopId: 'stop-3', arrival: 600, departure: 600, dist: 2048.04 },
      ] },
      { id: 'pattern-2', name: '病院', direction: null, stops: [
        { sequence: 1, stopId: 'stop-1', arrival: 0, departure: 0, dist: null },
        { sequence: 2, stopId: 'stop-3', arrival: 480, departure: 480, dist: null },
      ] },
    ],
    calendars: [{ id: 'cal-1', gtfsId: null, name: '平日', weekdays: 31, startDate: '2026-04-01', endDate: '2027-03-31' }],
    days,
    trips: [
      { id: 'trip-1', gtfsId: null, patternId: 'pattern-1', routeId: 'route-1', calendarId: 'cal-1', shapeId: 'shape-1', startTime: 8 * 3600, headsign: { ja: '病院', en: 'Hospital' } },
      { id: 'trip-2', gtfsId: null, patternId: 'pattern-1', routeId: 'route-1', calendarId: 'cal-1', shapeId: 'shape-1', startTime: 23 * 3600 + 3300, headsign: null },
      { id: 'trip-3', gtfsId: null, patternId: 'pattern-2', routeId: 'route-2', calendarId: 'cal-1', shapeId: null, startTime: 9 * 3600, headsign: null },
    ],
  };
}
