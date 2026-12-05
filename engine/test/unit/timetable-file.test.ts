import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { silentLogger } from '../../src/log.ts';
import { timetablesForStops } from '../../src/timetables/alerts.ts';
import { MANIFEST_KEY, TimetableFile } from '../../src/timetables/file.ts';
import { FsSource, checkKey } from '../../src/timetables/source.ts';
import type { FeedSpec } from '../timetable-file.ts';
import { writeTimetableFile } from '../timetable-file.ts';

const root = mkdtempSync(join(tmpdir(), 'timetable-file-'));
after(() => { rmSync(root, { recursive: true, force: true }); });

const spec = (startTime: number): FeedSpec => ({
  key: '9000020282031-t', operatorId: 'op-1',
  stops: [
    { gtfsId: 'S1', pgId: 'stop-1', name: { ja: '駅前' }, lat: 34.7, lon: 135.2 },
    { gtfsId: 'S2', pgId: 'stop-2', name: { ja: '病院前' }, lat: 34.7, lon: 135.21 },
  ],
  route: { gtfsId: 'R1', pgId: 'route-1', name: { ja: '本線' }, shortName: '1' },
  calendar: { gtfsId: 'wd', pgId: 'cal-1', weekdays: 31, startDate: '2027-01-01', endDate: '2027-12-31', removed: [['2027-03-04', '2027-03-04']] },
  pattern: { key: 'p', pgId: 'pattern-1', stops: [{ seq: 1, stop: 'S1', arrival: 0, departure: 0 }, { seq: 2, stop: 'S2', arrival: 600, departure: 600 }] },
  trips: [{ gtfsId: 'T1', pgId: 'trip-1', startTime }],
});

/** A bucket folder with a build of `spec` and a manifest naming it. */
function publish(bucket: string, build: string, startTime: number, override: Record<string, unknown> = {}): void {
  mkdirSync(join(bucket, 'timetables', 'builds'), { recursive: true });
  const path = join(bucket, 'timetables', 'builds', `${build}.sqlite`);
  writeTimetableFile(path, spec(startTime));
  const body = readFileSync(path);
  writeFileSync(join(bucket, MANIFEST_KEY), JSON.stringify({
    v: 1, schema: 1, build, file: `timetables/builds/${build}.sqlite`, bytes: body.length,
    sha256: createHash('sha256').update(body).digest('hex'), ...override,
  }));
}

const startOf = (f: TimetableFile): number | undefined => {
  if (!f.db) return undefined;
  return (f.db.prepare('select start_time from trip').get() as { start_time: number }).start_time;
};

describe('timetable file sync (server#173)', () => {
  const bucket = join(root, 'bucket');
  const data = join(root, 'data');
  const file = (): TimetableFile => new TimetableFile({ source: new FsSource(bucket), dataDir: data, log: silentLogger });

  it('starts without a file, then switches to the build in the manifest', async () => {
    const f = file();
    await f.open();
    assert.equal(f.db, null);
    publish(bucket, 'aaaaaaaaaaaaaaaa', 28_800);
    let changed = 0;
    f.onChange(() => { changed++; });
    assert.equal(await f.sync(), true);
    assert.equal(f.build, 'aaaaaaaaaaaaaaaa');
    assert.equal(startOf(f), 28_800);
    assert.equal(changed, 1);
    assert.equal(await f.sync(), false, 'the same build: nothing to do');
    assert.equal(changed, 1);
    f.close();
  });

  it('keeps the current file when a build fails a check', async () => {
    const f = file();
    await f.open();
    assert.equal(f.build, 'aaaaaaaaaaaaaaaa', 'the last good file after a restart');
    publish(bucket, 'bbbbbbbbbbbbbbbb', 32_400, { sha256: '0'.repeat(64) });
    assert.equal(await f.sync(), false);
    assert.equal(f.metrics.failures, 1);
    publish(bucket, 'cccccccccccccccc', 32_400, { schema: 2 });
    assert.equal(await f.sync(), false, 'a build of another schema is left alone');
    publish(bucket, 'dddddddddddddddd', 32_400, { file: 'other/place.sqlite' });
    assert.equal(await f.sync(), false, 'a file outside timetables/ is refused');
    assert.equal(f.build, 'aaaaaaaaaaaaaaaa');
    assert.equal(startOf(f), 28_800);

    publish(bucket, 'eeeeeeeeeeeeeeee', 32_400);
    assert.equal(await f.sync(), true);
    assert.equal(startOf(f), 32_400);
    assert.deepEqual(readdirSync(data).filter((n) => n.endsWith('.sqlite')), ['eeeeeeeeeeeeeeee.sqlite'], 'only the open build is kept');
    f.close();
  });

  it('refuses keys outside timetables/', () => {
    assert.throws(() => checkKey('timetables/../secret'));
    assert.throws(() => checkKey('/etc/passwd'));
    assert.equal(checkKey('timetables/builds/abc.sqlite'), 'timetables/builds/abc.sqlite');
  });

  it('gives alert timetables for followed stops only, with Postgres ids', async () => {
    const f = file();
    await f.open();
    assert.ok(f.db);
    const t = timetablesForStops(f.db, ['stop-2']).get('op-1');
    assert.ok(t);
    assert.deepEqual(t.patterns, [{ id: 'pattern-1', routeId: 'route-1' }]);
    assert.deepEqual(t.trips, [{ id: 'trip-1', patternId: 'pattern-1', startTimeS: 32_400, calendarId: 'cal-1' }]);
    assert.deepEqual(t.calendars[0]?.removed, [{ start: '2027-03-04', end: '2027-03-04' }]);
    assert.equal(timetablesForStops(f.db, ['stop-unknown']).size, 0);
    assert.equal(timetablesForStops(f.db, []).size, 0);
    f.close();
  });
});
