/** Our reader and matcher on files recorded from four publishers (server#47), see test/fixtures/publisher-rt/README.md. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import { mergeFeedFiles } from '../../../gtfs/src/merge.ts';
import type { ImportModel } from '../../../gtfs/src/model.ts';
import { writeFeedFile } from '../../../gtfs/src/sqlite.ts';
import type { Matched, PublisherTrip } from '../../src/publisher-rt/match.ts';
import { Matcher, PUBLISHER_STALE_S, runId } from '../../src/publisher-rt/match.ts';
import { readFeed } from '../../src/publisher-rt/read.ts';
import { PublisherTimetable } from '../../src/publisher-rt/timetable.ts';
import { stableRef } from '../../src/ref.ts';

const FIXTURES = new URL('../fixtures/publisher-rt/', import.meta.url);
const recorded = JSON.parse(readFileSync(new URL('timetables.json', FIXTURES), 'utf8')) as Record<string, { at: number; model: ImportModel }>;
const DAY = '2026-12-25';

describe('recorded feeds of publishers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'publisher-recorded-'));
  let db: DatabaseSync;
  before(() => {
    const path = join(dir, 't.sqlite');
    const none = { routes: new Map(), stops: new Map(), shapes: new Map(), calendars: new Map(), patterns: new Map(), trips: new Map() };
    const operators = new Map<string, { slug: string; name: { ja: string }; defaultVisibility: 'public' }>();
    const files = Object.entries(recorded).map(([key, { model }], i) => {
      const operatorPgId = `00000000-0000-4000-8000-00000000000${String(i)}`;
      operators.set(operatorPgId, { slug: key, name: { ja: key }, defaultVisibility: 'public' });
      writeFeedFile(join(dir, key), { key, organizationId: 'test', feedId: key, prefId: 16, versionId: 'v1', fileUid: 'uid', name: { ja: key }, timezone: 'Asia/Tokyo', operatorPgId }, model, none);
      return { path: join(dir, key), attribution: null, access: 'open' as const, realtime: null, prefId: 16 };
    });
    mergeFeedFiles(path, files, { build: 'test' }, { operators, routes: new Map(), slugHistory: [], codes: [] });
    db = new DatabaseSync(path, { readOnly: true });
  });
  after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const match = (name: string): Matched & { now: Date } => {
    const now = new Date((recorded[name]?.at ?? 0) * 1000);
    const file = (kind: string) => readFeed(readFileSync(new URL(`${name}.${kind}.pb`, FIXTURES)));
    return { ...new Matcher(new PublisherTimetable(() => db)).match(name, 'Asia/Tokyo', { tripUpdates: file('tu'), vehiclePositions: file('vp') }, now), now };
  };
  const run = (m: Matched, name: string, tripId: string): PublisherTrip => {
    const r = m.trips.get(runId(stableRef(name, tripId) ?? '', DAY));
    assert.ok(r, `${tripId} runs on ${DAY}`);
    return r;
  };
  /** The next stop: its sequence and how late the bus is there (s). */
  const next = (r: PublisherTrip) => {
    const i = r.stops.findIndex((s) => !s.passed);
    return [r.pattern.stops[i]?.sequence, r.stops[i]?.arrivalDelayS];
  };
  const ageS = (d: Date | null | undefined, now: Date): number => (now.getTime() - (d?.getTime() ?? 0)) / 1000;

  for (const name of Object.keys(recorded)) {
    it(`${name}: both trips fit the timetable, with a place and expected times for every stop ahead`, () => {
      const m = match(name);
      assert.deepEqual(m.counts, { trips: 2, unknownTrips: 0, extraTrips: 0, wrongDay: 0, unknownStops: 0, oddTimes: 0 });
      for (const r of m.trips.values()) {
        assert.equal(r.serviceDate, DAY);
        assert.ok(r.position && !r.cancelled);
        assert.ok(r.stops.every((s) => !s.skipped), 'a stop left out is not a skipped one');
        assert.ok(r.stops.every((s) => s.passed || s.arrivalDelayS !== null));
      }
    });
  }

  it('reads each way to tell a delay', () => {
    const tram = match('toyama-tram');
    assert.deepEqual(next(run(tram, 'toyama-tram', '平日_07時04分_系統3002-1')), [15, 273], '07:34:33 for 07:30');
    assert.deepEqual(next(run(tram, 'toyama-tram', '平日_07時22分_系統3004-2')), [6, 95], '07:29:35 for 07:28: just over, but still listed');
    const mie = match('mie-chusei');
    assert.deepEqual(next(run(mie, 'mie-chusei', '2_1_3020912_1_152_20261222')), [17, 119]);
    assert.deepEqual(next(run(mie, 'mie-chusei', '2_1_3130111_2_1225_20261222')), [11, 172], '07:27:52 for 07:25, but the bus is between stops 10 and 11');
    assert.deepEqual(next(run(match('kumamoto-sanko'), 'kumamoto-sanko', '728801_7393_20261204')), [18, 86]);
    const nagai = match('nagai');
    assert.deepEqual(next(run(nagai, 'nagai', '平日_07時26分_系統124')), [4, 0]);
    const late = run(nagai, 'nagai', '平日_07時10分_系統116');
    assert.deepEqual(next(late), [16, 236], '07:28:56 for 07:25: over for a minute, but the bus is on its way there');
    assert.equal(late.stops.at(-1)?.arrivalDelayS, 236, 'the one delay counts for the stops after it');
  });

  it('shows the age of each vehicle, not of the file', () => {
    const m = match('kumamoto-sanko');
    const old = run(m, 'kumamoto-sanko', '727701_7258_20261204');
    assert.ok(ageS(old.position?.at, m.now) > PUBLISHER_STALE_S && ageS(old.predictedAt, m.now) > PUBLISHER_STALE_S);
    const fresh = run(m, 'kumamoto-sanko', '728801_7393_20261204');
    assert.ok(ageS(fresh.position?.at, m.now) < 60 && ageS(fresh.predictedAt, m.now) < 60);
  });
});
