/** Reading publishers' GTFS-Realtime feeds (server#47): written with the official package, and broken in every way. */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
import { FeedError, MAX_MESSAGES, readFeed } from '../../src/publisher-rt/read.ts';

const { FeedMessage } = GtfsRealtimeBindings.transit_realtime;
const write = (m: Record<string, unknown>): Buffer => Buffer.from(FeedMessage.encode(FeedMessage.fromObject(m)).finish());
const header = { gtfsRealtimeVersion: '2.0', incrementality: 0, timestamp: 1_798_150_000 };

const full = write({
  header,
  entity: [
    { id: 'tu', tripUpdate: {
      trip: { tripId: '平日_1便', startDate: '20261225', startTime: '07:30:00', scheduleRelationship: 0, routeId: 'R1', directionId: 1 },
      vehicle: { id: 'bus-1', label: '12' },
      stopTimeUpdate: [
        { stopSequence: 3, stopId: 'S3', arrival: { delay: -45, time: 1_798_150_120, uncertainty: 30 }, departure: { delay: 120 } },
        { stopSequence: 4, scheduleRelationship: 1 },
      ],
      timestamp: 1_798_149_990, delay: 60,
    } },
    { id: 'vp', vehicle: {
      trip: { tripId: 'T2' }, position: { latitude: 36.5, longitude: 137.25, bearing: 90, odometer: 12.5, speed: 8.5 },
      currentStopSequence: 7, currentStatus: 2, timestamp: 1_798_149_991, stopId: 'S7', vehicle: { id: 'bus-2' },
    } },
    { id: 'al', alert: {
      activePeriod: [{ start: 1, end: 2 }, {}], informedEntity: [{ agencyId: 'A' }, { routeId: 'R1', stopId: 'S1' }, { trip: { tripId: 'T1' } }],
      cause: 8, effect: 4, headerText: { translation: [{ text: '迂回', language: 'ja' }, { text: 'Detour', language: 'en' }] },
    } },
    { id: 'gone', isDeleted: true },
  ],
});

describe('reading a publisher\'s GTFS-Realtime feed', () => {
  it('reads trip updates, positions and alerts, and skips fields it does not use', () => {
    const f = readFeed(full);
    assert.deepEqual(f.header, header);
    assert.deepEqual(f.entity.map((e) => e.id), ['tu', 'vp', 'al']);
    assert.deepEqual(f.entity[0]?.tripUpdate, {
      trip: { tripId: '平日_1便', startDate: '20261225', startTime: '07:30:00', scheduleRelationship: 0, routeId: 'R1', directionId: 1 },
      stopTimeUpdate: [
        { stopSequence: 3, stopId: 'S3', arrival: { delay: -45, time: 1_798_150_120 }, departure: { delay: 120 } },
        { stopSequence: 4, scheduleRelationship: 1 },
      ],
      timestamp: 1_798_149_990, delay: 60,
    });
    assert.deepEqual(f.entity[1]?.vehicle, {
      trip: { tripId: 'T2' }, position: { latitude: 36.5, longitude: 137.25, bearing: 90, speed: 8.5 },
      currentStopSequence: 7, currentStatus: 2, timestamp: 1_798_149_991, stopId: 'S7', vehicle: { id: 'bus-2' },
    });
    assert.deepEqual(f.entity[2]?.alert, {
      activePeriod: [{ start: 1, end: 2 }, {}], informedEntity: [{ agencyId: 'A' }, { routeId: 'R1', stopId: 'S1' }, { trip: { tripId: 'T1' } }],
      cause: 8, effect: 4, headerText: { translation: [{ text: '迂回', language: 'ja' }, { text: 'Detour', language: 'en' }] },
    });
  });

  it('leaves out a time of 0: the publisher does not know', () => {
    const feed = readFeed(write({
      header: { ...header, timestamp: 0 }, entity: [{ id: '1', tripUpdate: { trip: { tripId: 'T' }, timestamp: 0 } }, { id: '2', vehicle: { timestamp: 0 } }],
    }));
    assert.deepEqual([feed.header.timestamp, feed.entity[0]?.tripUpdate?.timestamp, feed.entity[1]?.vehicle?.timestamp], [undefined, undefined, undefined]);
  });

  it('reads an empty feed (no bus is running)', () => {
    assert.deepEqual(readFeed(write({ header, entity: [] })), { header, entity: [] });
  });

  it('reads on after a text cut inside a character', () => {
    // An entity whose id is the first two bytes of 日, then a good one.
    const f = readFeed(Buffer.concat([write({ header, entity: [] }), Buffer.from([0x12, 0x04, 0x0a, 0x02, 0xe6, 0x97, 0x12, 0x03, 0x0a, 0x01, 0x32])]));
    assert.deepEqual(f.entity.map((e) => e.id), ['\ufffd', '2']);
  });

  it('refuses what is not a full GTFS-Realtime dataset', () => {
    assert.throws(() => readFeed(Buffer.alloc(0)), /no GTFS-Realtime header/);
    assert.throws(() => readFeed(Buffer.from('<!DOCTYPE html><title>Maintenance</title>')), FeedError);
    assert.throws(() => readFeed(Buffer.from('{"error":"not found"}')), FeedError);
    assert.throws(() => readFeed(write({ header: { ...header, incrementality: 1 }, entity: [] })), /not a full dataset/);
  });

  it('never reads past the end: every cut and every changed byte gives a feed or a FeedError', () => {
    const attempt = (b: Buffer): void => {
      try {
        readFeed(b);
      } catch (err) {
        assert.ok(err instanceof FeedError, String(err));
      }
    };
    for (let n = 0; n < full.length; n++) attempt(full.subarray(0, n));
    for (let n = 0; n < full.length; n++) {
      for (const x of [0x00, 0x7f, 0x80, 0xff, (full[n] ?? 0) ^ 1]) {
        const b = Buffer.from(full);
        b[n] = x;
        attempt(b);
      }
    }
  });

  it('refuses lengths beyond the end, endless numbers, groups and too many messages', () => {
    const head = write({ header, entity: [] });
    const plus = (...bytes: number[]): Buffer => Buffer.concat([head, Buffer.from(bytes)]);
    assert.throws(() => readFeed(plus(0x12, 0xff, 0xff, 0xff, 0xff, 0x0f)), /length beyond/);
    assert.throws(() => readFeed(plus(0x18, ...Array<number>(11).fill(0xff))), /longer than 10 bytes/);
    assert.throws(() => readFeed(plus(0x1b, 0x1c)), /wire type 3/);
    // Two bytes per empty entity: a small file could name very many.
    assert.throws(() => readFeed(Buffer.concat([head, Buffer.alloc(2 * (MAX_MESSAGES + 1), Buffer.from([0x12, 0x00]))])), /more than/);
  });
});
