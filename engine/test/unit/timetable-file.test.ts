import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { after, describe, it } from 'node:test';
import { silentLogger } from '../../src/log.ts';
import { timetablesForStops } from '../../src/timetables/alerts.ts';
import { SCHEMA_VERSION } from '../../../gtfs/src/sqlite.ts';
import { MANIFEST_KEY, SCHEMA_VERSIONS, TimetableFile } from '../../src/timetables/file.ts';
import { FsSource, S3Source, checkKey, streamTo } from '../../src/timetables/source.ts';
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
function publish(bucket: string, build: string, startTime: number, override: Record<string, unknown> = {}, schema: number = SCHEMA_VERSION): void {
  mkdirSync(join(bucket, 'timetables', 'builds'), { recursive: true });
  const path = join(bucket, 'timetables', 'builds', `${build}.sqlite`);
  writeTimetableFile(path, spec(startTime));
  if (schema !== SCHEMA_VERSION) {
    const db = new DatabaseSync(path);
    db.exec(`pragma user_version = ${String(schema)}`);
    db.close();
  }
  const body = readFileSync(path);
  writeFileSync(join(bucket, MANIFEST_KEY), JSON.stringify({
    v: 1, schema, build, file: `timetables/builds/${build}.sqlite`, bytes: body.length,
    sha256: createHash('sha256').update(body).digest('hex'), ...override,
  }));
}

const startOf = (f: TimetableFile): number | undefined => {
  if (!f.db) return undefined;
  return (f.db.prepare('select start_time from trip').get() as { start_time: number }).start_time;
};

describe('timetable schema', () => {
  it('reads the gtfs service\'s schema version (server#204), and none that doesn\'t say who may get a feed (server#217)', () => {
    assert.equal(SCHEMA_VERSIONS.at(-1), SCHEMA_VERSION);
    assert.ok(SCHEMA_VERSIONS.every((v) => v >= 7));
  });
});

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
    publish(bucket, 'cccccccccccccccc', 32_400, { schema: SCHEMA_VERSION + 1 });
    assert.equal(await f.sync(), false, 'a build of another schema is left alone');
    publish(bucket, 'dddddddddddddddd', 32_400, { file: 'other/place.sqlite' });
    assert.equal(await f.sync(), false, 'a file outside timetables/ is refused');
    assert.equal(f.build, 'aaaaaaaaaaaaaaaa');
    assert.equal(startOf(f), 28_800);

    // Builds of a gtfs service from before server#217, also when the manifest names another schema than the file has.
    for (const schema of [5, 6]) {
      publish(bucket, '5555555555555555', 30_000, {}, schema);
      assert.equal(await f.sync(), false, `schema ${String(schema)}`);
      publish(bucket, '5555555555555555', 30_000, { schema: SCHEMA_VERSION }, schema);
      assert.equal(await f.sync(), false, `schema ${String(schema)} named ${String(SCHEMA_VERSION)}`);
      assert.equal(startOf(f), 28_800);
    }

    publish(bucket, 'eeeeeeeeeeeeeeee', 32_400);
    assert.equal(await f.sync(), true);
    assert.equal(startOf(f), 32_400);
    assert.deepEqual(readdirSync(data).filter((n) => n.endsWith('.sqlite')), ['eeeeeeeeeeeeeeee.sqlite'], 'only the open build is kept');
    f.close();
  });

  it('does not open a stored file of an earlier schema at the start (server#217)', async () => {
    const dir = join(root, 'data-6');
    mkdirSync(dir);
    const path = join(dir, '6666666666666666.sqlite');
    writeTimetableFile(path, spec(30_000));
    const db = new DatabaseSync(path);
    db.exec('pragma user_version = 6');
    db.close();
    writeFileSync(join(dir, 'current.json'), JSON.stringify({ build: '6666666666666666', file: 'x', sha256: createHash('sha256').update(readFileSync(path)).digest('hex') }));
    const f = new TimetableFile({ source: new FsSource(bucket), dataDir: dir, log: silentLogger });
    await f.open();
    assert.equal(f.db, null);
    f.close();
  });

  it('removes leftovers of a crashed download, and opens nothing after close()', async () => {
    writeFileSync(join(data, 'ffffffffffffffff.sqlite.1.tmp'), 'partial');
    const f = file();
    await f.open();
    assert.equal(f.build, 'eeeeeeeeeeeeeeee');
    assert.deepEqual(readdirSync(data).filter((n) => n.endsWith('.tmp')), []);
    publish(bucket, 'ffffffffffffffff', 36_000);
    const running = f.sync();
    f.close();
    assert.equal(await running, false);
    assert.equal(f.db, null);
    assert.deepEqual(readdirSync(data).filter((n) => n.endsWith('.tmp')), []);
  });

  it('close() during a download: the build is neither opened nor kept', async () => {
    publish(bucket, '2222222222222222', 39_600);
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const downloading = new Promise<void>((r) => { started = r; });
    const fs = new FsSource(bucket);
    const slow = {
      get: (key: string) => fs.get(key),
      download: async (key: string, path: string, maxBytes: number) => {
        started();
        await gate;
        return fs.download(key, path, maxBytes);
      },
    };
    const f = new TimetableFile({ source: slow, dataDir: data, log: silentLogger });
    await f.open();
    const running = f.sync();
    await downloading;
    f.close();
    release();
    assert.equal(await running, false);
    assert.equal(f.db, null);
    assert.deepEqual(readdirSync(data).filter((n) => n.startsWith('2222')), []);
  });

  it('a body that breaks off: nothing kept, the current file stays', async () => {
    publish(bucket, '3333333333333333', 39_600);
    const fs = new FsSource(bucket);
    const broken = {
      get: (key: string) => fs.get(key),
      download: (_key: string, path: string, maxBytes: number) => streamTo(Readable.from((function* () {
        yield Buffer.from('SQLite format 3');
        throw new Error('connection reset');
      })()), path, maxBytes),
    };
    const f = new TimetableFile({ source: broken, dataDir: data, log: silentLogger });
    await f.open();
    const build = f.build;
    assert.equal(await f.sync(), false);
    assert.equal(f.metrics.failures, 1);
    assert.equal(f.build, build);
    assert.deepEqual(readdirSync(data).filter((n) => n.startsWith('3333')), []);
    f.close();
  });

  it('a file larger than the manifest says: stopped on the way, nothing kept, the current file stays', async () => {
    publish(bucket, '4444444444444444', 39_600);
    const manifest = JSON.parse(readFileSync(join(bucket, MANIFEST_KEY), 'utf8')) as { bytes: number };
    writeFileSync(join(bucket, MANIFEST_KEY), JSON.stringify({ ...manifest, bytes: 1000 }));
    const fs = new FsSource(bucket);
    let sent = 0;
    let onDisk = -1;
    const endless = {
      get: (key: string) => fs.get(key),
      download: async (_key: string, path: string, maxBytes: number) => {
        try {
          return await streamTo(Readable.from((function* () {
            for (let i = 0; i < 100_000; i++) {
              sent += 400;
              yield Buffer.alloc(400);
            }
          })()), path, maxBytes);
        } finally {
          onDisk = readFileSync(path).length;
        }
      },
    };
    const f = new TimetableFile({ source: endless, dataDir: data, log: silentLogger });
    await f.open();
    const build = f.build;
    assert.equal(await f.sync(), false);
    assert.equal(f.metrics.failures, 1);
    assert.equal(f.build, build);
    assert.ok(sent < 100_000, `read ${String(sent)} bytes`);
    assert.ok(onDisk <= 1000, `wrote ${String(onDisk)} bytes`);
    assert.deepEqual(readdirSync(data).filter((n) => n.startsWith('4444')), []);
    f.close();
  });

  it('a manifest naming a missing build: the current file stays', async () => {
    const f = file();
    await f.open();
    const build = f.build;
    writeFileSync(join(bucket, MANIFEST_KEY), JSON.stringify({
      v: 1, schema: SCHEMA_VERSION, build: '1111111111111111', file: 'timetables/builds/1111111111111111.sqlite', bytes: 1, sha256: '0'.repeat(64),
    }));
    assert.equal(await f.sync(), false);
    assert.equal(f.build, build);
    assert.deepEqual(readdirSync(data).filter((n) => n.endsWith('.tmp')), []);
    f.close();
  });

  it('refuses keys outside timetables/', () => {
    assert.throws(() => checkKey('timetables/../secret'));
    assert.throws(() => checkKey('/etc/passwd'));
    assert.equal(checkKey('timetables/builds/abc.sqlite'), 'timetables/builds/abc.sqlite');
  });

  it('gives alert timetables for followed stops only, with Postgres ids and refs', async () => {
    const f = file();
    await f.open();
    assert.ok(f.db);
    const t = timetablesForStops(f.db, ['stop-2']).get('op-1');
    assert.ok(t);
    assert.deepEqual(t.patterns, [{ id: 'pattern-1', routeId: 'route-1', routeRef: '9000020282031-t:R1' }]);
    assert.deepEqual(t.trips, [{ id: 'trip-1', patternId: 'pattern-1', startTimeS: 32_400, calendarId: 'cal-1', ref: '9000020282031-t:T1' }]);
    assert.deepEqual(t.calendars[0]?.removed, [{ start: '2027-03-04', end: '2027-03-04' }]);
    assert.equal(timetablesForStops(f.db, ['stop-unknown']).size, 0);
    assert.equal(timetablesForStops(f.db, []).size, 0);
    f.close();
  });
});

describe('S3 source (server#173)', () => {
  const config = { endpoint: 'https://s3.example.test', bucket: 'gtfs-files', accessKeyId: 'AK', secretAccessKey: 'SK', region: 'auto' };

  it('signs GETs for the key, streams downloads, maps 404 to null and refuses other errors', async () => {
    const seen: { url: string; auth: string | null }[] = [];
    const fake = ((input: Request | string | URL) => {
      const req = input as Request;
      seen.push({ url: req.url, auth: req.headers.get('authorization') });
      if (req.url.endsWith('/missing.sqlite')) return Promise.resolve(new Response('no', { status: 404 }));
      if (req.url.endsWith('/broken.sqlite')) return Promise.resolve(new Response('no', { status: 403 }));
      return Promise.resolve(new Response('timetable bytes'));
    }) as typeof fetch;
    const src = new S3Source(config, fake);
    const path = join(root, 's3-download');
    assert.deepEqual(await src.download('timetables/builds/abc.sqlite', path, 15), {
      bytes: 15, sha256: createHash('sha256').update('timetable bytes').digest('hex'),
    });
    assert.equal(readFileSync(path, 'utf8'), 'timetable bytes');
    const [first] = seen;
    assert.ok(first?.auth);
    assert.equal(first.url, 'https://s3.example.test/gtfs-files/timetables/builds/abc.sqlite');
    assert.match(first.auth, /^AWS4-HMAC-SHA256 Credential=AK\//);
    assert.equal(await src.get('timetables/missing.sqlite'), null);
    assert.equal(await src.download('timetables/missing.sqlite', join(root, 's3-missing'), 15), null);
    await assert.rejects(src.get('timetables/broken.sqlite'), /HTTP 403/);
    await assert.rejects(src.get('../etc/passwd'), /bad timetable key/);
  });

  it('stops a body that grows past the stated size, also without a content-length', async () => {
    let cancelled = 0;
    const fake = (() => {
      let left = 100;
      return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        pull(c) {
          if (left-- > 0) c.enqueue(new Uint8Array(400));
          else c.close();
        },
        cancel() { cancelled++; },
      })));
    }) as typeof fetch;
    const src = new S3Source(config, fake);
    await assert.rejects(src.download('timetables/builds/abc.sqlite', join(root, 's3-too-large'), 1000), /^Error: timetables\/.*: larger than the 1000 bytes/);
    await assert.rejects(src.get('timetables/areas/catalogue.json', 1000), /^Error: timetables\/.*: larger than the 1000 bytes/);
    assert.equal(cancelled, 2);
  });

  it('refuses a plain-http endpoint other than localhost', () => {
    assert.throws(() => new S3Source({ ...config, endpoint: 'http://s3.example.test' }), /https/);
  });
});
