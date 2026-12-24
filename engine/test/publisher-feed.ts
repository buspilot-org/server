/** A timetable file and GTFS-Realtime files for tests of publishers' live data (server#47). */
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import type { FeedSpec, PgExtras } from './timetable-file.ts';

const { FeedMessage } = GtfsRealtimeBindings.transit_realtime;

/** A GTFS-Realtime file as a publisher sends it (written with the official package). */
export function rtFile(at: Date, entity: Record<string, unknown>[]): Buffer {
  const header = { gtfsRealtimeVersion: '2.0', incrementality: 0, timestamp: Math.floor(at.getTime() / 1000) };
  return Buffer.from(FeedMessage.encode(FeedMessage.fromObject({ header, entity: entity.map((e, i) => ({ id: String(i), ...e })) })).finish());
}

export const FEED_KEY = '8000020282049-loop';
export const OPERATOR = '00000000-0000-4000-8000-0000000000f1';
export const ROUTE = `${FEED_KEY}:R1`;

/**
 * S1 – S2 – S3 – S1 (a loop), weekdays: T1 at 08:00, T2 at 09:00, N1 at 23:50.
 * Stops at sequence 1, 5, 10 and 15; 0, 10, 20 and 30 minutes after the start.
 */
export const spec: FeedSpec = {
  key: FEED_KEY,
  operatorId: OPERATOR,
  withoutRows: true,
  stops: [
    { gtfsId: 'S1', pgId: 's1', name: { ja: '駅前' }, lat: 36.7, lon: 137.2 },
    { gtfsId: 'S2', pgId: 's2', name: { ja: '市役所' }, lat: 36.71, lon: 137.21 },
    { gtfsId: 'S3', pgId: 's3', name: { ja: '病院' }, lat: 36.72, lon: 137.22 },
  ],
  route: { gtfsId: 'R1', pgId: 'r1', name: { ja: '循環線' }, shortName: '1' },
  calendar: { gtfsId: 'WD', pgId: 'c1', weekdays: 0b0011111, startDate: '2026-10-01', endDate: '2027-03-31' },
  pattern: {
    key: 'p1', pgId: 'p1', direction: 0,
    stops: [{ seq: 1, stop: 'S1', arrival: 0, departure: 0 }, { seq: 5, stop: 'S2', arrival: 600, departure: 630 },
      { seq: 10, stop: 'S3', arrival: 1200, departure: 1200 }, { seq: 15, stop: 'S1', arrival: 1800, departure: 1800 }],
  },
  trips: [{ gtfsId: 'T1', pgId: 't1', startTime: 8 * 3600 }, { gtfsId: 'T2', pgId: 't2', startTime: 9 * 3600 }, { gtfsId: 'N1', pgId: 'n1', startTime: 23 * 3600 + 50 * 60 }],
};

export const extras: PgExtras = {
  operators: new Map([[OPERATOR, { slug: 'loop', name: { ja: 'テスト町' }, defaultVisibility: 'public' }]]),
  routes: new Map(), slugHistory: [], codes: [],
};
