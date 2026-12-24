import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { CheckDeps } from '../../src/check.ts';
import { runCheck } from '../../src/check.ts';
import type { SourceList } from '../../src/config.ts';
import { parseSources } from '../../src/config.ts';
import type { RepoFeed, RepoFile } from '../../src/gtfsdatajp.ts';
import { ImportLockLost } from '../../src/lock.ts';
import { silentLogger } from '../../src/log.ts';
import { BUSY_RETRY_MS, msUntilHourJst, msUntilNextCheck } from '../../src/main.ts';
import { FsStorage } from '../../src/storage.ts';
import { MemoryStore } from '../memory-store.ts';
import { buildZip, minimalFeed } from '../zipbuilder.ts';

function file(org: string, feed: string, uid: string): RepoFile {
  return {
    organizationId: org, organizationName: org, organizationUrl: null, feedId: feed, feedName: feed, prefId: 28,
    licenceId: 'CC BY 4.0', licenceUrl: null, access: 'open', feedPageUrl: null, fileUid: uid, fromDate: null, toDate: null,
    fileUrl: `https://api.gtfs-data.jp/v2/organizations/${org}/feeds/${feed}/files/feed.zip?uid=${uid}`,
    lastUpdatedAt: '2026-10-04T15:16:46+09:00', publishedAt: '2026-10-04T15:17:15+09:00',
  };
}

class FakeRepo {
  files: RepoFile[] = [];
  next = new Map<string, string | null>();
  zips = new Map<string, Buffer>();
  downloads: string[] = [];
  heads = 0;

  listFiles(): Promise<RepoFile[]> { return Promise.resolve(this.files); }
  listFeeds(): Promise<RepoFeed[]> { return Promise.resolve([]); }
  resolveUid(org: string, feed: string): Promise<string | null> {
    this.heads++;
    const k = `${org}/${feed}`;
    return Promise.resolve(this.next.has(k) ? (this.next.get(k) ?? null) : (this.files.find((f) => `${f.organizationId}/${f.feedId}` === k)?.fileUid ?? null));
  }
  fileAddress(org: string, feed: string, rid: 'current' | 'next'): string {
    return `https://api.gtfs-data.jp/v2/organizations/${org}/feeds/${feed}/files/feed.zip?rid=${rid}`;
  }
  download(url: string): Promise<Buffer> {
    this.downloads.push(url);
    const z = this.zips.get(url);
    if (!z) return Promise.reject(new Error(`no zip for ${url}`));
    return Promise.resolve(z);
  }
}

const sources: SourceList = parseSources(JSON.stringify({
  provider: 'gtfs-data.jp',
  prefectures: [28],
  exclude: [{ organization_id: 'chitetsu', feed_id: 'chitetsubus', reason: 'licence unclear' }],
}));

describe('daily check', () => {
  let dir = '';
  let store: MemoryStore;
  let repo: FakeRepo;
  let deps: CheckDeps;
  let validated = 0;
  let toolStatus: 'ok' | 'failed' = 'ok';

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gtfs-check-'));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function setup(): void {
    store = new MemoryStore();
    repo = new FakeRepo();
    validated = 0;
    toolStatus = 'ok';
    deps = {
      repo, store, storage: new FsStorage(dir), log: silentLogger,
      tools: { gtfsJpKit: null, mobilityDataJar: null, java: 'java', timeoutMs: 1000, memoryMb: 256 },
      validate: () => {
        validated++;
        return Promise.resolve([{ tool: 'gtfs-jp-kit', status: toolStatus, ms: 1, findings: [] }]);
      },
    };
  }

  it('stops at the next feed once the import lock is gone, and marks nothing gone (server#400)', async () => {
    setup();
    const files = [file('a', 'one', 'uid-1'), file('b', 'two', 'uid-2')];
    repo.files = files;
    for (const f of files) repo.zips.set(f.fileUrl, minimalFeed());
    let lost = false;
    const download = repo.download.bind(repo);
    // Lost while the first feed is fetched.
    repo.download = (url) => { lost = true; return download(url); };
    const lock = { confirm: () => (lost ? Promise.reject(new ImportLockLost('test')) : Promise.resolve()) };
    let marked = 0;
    store.markGone = () => { marked++; return Promise.resolve([]); };
    await assert.rejects(runCheck({ ...deps, lock }, sources), ImportLockLost);
    assert.deepEqual(repo.downloads, [files[0]?.fileUrl]);
    assert.equal(marked, 0);
  });

  it('marks nothing gone without the import lock (server#400)', async () => {
    setup();
    repo.files = [file('a', 'one', 'uid-1')];
    repo.zips.set(repo.files[0]?.fileUrl ?? '', minimalFeed());
    let marked = 0;
    store.markGone = () => { marked++; return Promise.resolve([]); };
    let asked = 0;
    // Held for the one feed, gone afterwards.
    const lock = { confirm: () => (++asked === 1 ? Promise.resolve() : Promise.reject(new ImportLockLost('test'))) };
    await assert.rejects(runCheck({ ...deps, lock }, sources), ImportLockLost);
    assert.deepEqual([asked, marked], [2, 0]);
  });

  it('a check that could not start or lost its lock is tried again soon, any other the next day (server#400)', () => {
    const now = new Date('2026-12-24T19:05:00Z'); // 04:05 JST
    const tomorrow = 23 * 3600_000 + 55 * 60_000;
    assert.equal(msUntilNextCheck('busy', 9, 4, now), BUSY_RETRY_MS);
    for (const outcome of ['ok', 'failed'] as const) assert.equal(msUntilNextCheck(outcome, 0, 4, now), tomorrow);
    // One that lost its lock asked the repositories already: not all day long.
    assert.deepEqual([1, 2, 3, 4].map((lost) => msUntilNextCheck('lost', lost, 4, now)), [BUSY_RETRY_MS, BUSY_RETRY_MS, BUSY_RETRY_MS, tomorrow]);
  });

  it('fetches a new current file once, then nothing while it is unchanged', async () => {
    setup();
    const f = file('akashicity', 'tacobus', 'uid-1');
    repo.files = [f];
    repo.zips.set(f.fileUrl, minimalFeed());
    let s = await runCheck(deps, sources);
    assert.equal(s.fetched, 1);
    const v = store.versions[0];
    assert.ok(v);
    assert.equal(v.status, 'received');
    assert.equal(v.startsOn, '2026-12-01');
    assert.equal(v.storageKey, 'gtfs-data.jp/akashicity/tacobus/uid-1.zip');
    assert.equal(validated, 1);
    s = await runCheck(deps, sources);
    assert.equal(s.fetched, 0);
    assert.equal(repo.downloads.length, 1);
  });

  it('fails only the feed whose file is too big to read, and reads it again on the next run (server#218)', async () => {
    setup();
    const big = file('bigcity', 'bigbus', 'uid-big');
    const small = file('akashicity', 'tacobus', 'uid-1');
    repo.files = [big, small];
    repo.zips.set(big.fileUrl, minimalFeed({ 'feed_info.txt': 'feed_publisher_name,feed_publisher_url,feed_lang,feed_version\nT,https://example.org,ja,big\n' }));
    repo.zips.set(small.fileUrl, minimalFeed());
    const bigZip = repo.zips.get(big.fileUrl);
    const { inspectZip } = await import('../../src/inspect.ts');
    deps.inspect = (zip) => Promise.resolve(zip === bigZip ? { kind: 'too-big', maxHeapMb: 640 } : inspectZip(zip));
    let s = await runCheck(deps, sources);
    assert.equal(s.failed, 1);
    assert.deepEqual(store.versions.map((v) => [v.fileUid, v.status]), [['uid-1', 'received']]);
    s = await runCheck(deps, sources);
    assert.equal(s.failed, 1);
    assert.equal(repo.downloads.filter((u) => u === big.fileUrl).length, 2);
  });

  it('fetches a next timetable when next differs from current', async () => {
    setup();
    const f = file('tateyamatown', 'tateyama', 'uid-current');
    repo.files = [f];
    repo.zips.set(f.fileUrl, minimalFeed());
    repo.next.set('tateyamatown/tateyama', 'uid-next');
    repo.zips.set('https://api.gtfs-data.jp/v2/organizations/tateyamatown/feeds/tateyama/files/feed.zip?rid=next', minimalFeed({
      'feed_info.txt': 'feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_version\nT,https://example.org,ja,20261202,20270331,next\n',
    }));
    await runCheck(deps, sources);
    assert.deepEqual(store.versions.map((v) => [v.rid, v.fileUid, v.startsOn]), [
      ['current', 'uid-current', '2026-12-01'],
      ['next', 'uid-next', '2026-12-02'],
    ]);
  });

  it('never downloads the next file blindly when its uid is unknown', async () => {
    setup();
    const f = file('a', 'b', 'uid-1');
    repo.files = [f];
    repo.zips.set(f.fileUrl, minimalFeed());
    repo.next.set('a/b', null);
    await runCheck(deps, sources);
    await runCheck(deps, sources);
    assert.equal(repo.downloads.length, 1, 'only the current file, once');
  });

  it('records a file with known content under a new uid as a duplicate, once', async () => {
    setup();
    const zip = minimalFeed();
    const a = file('a', 'b', 'uid-1');
    repo.files = [a];
    repo.zips.set(a.fileUrl, zip);
    await runCheck(deps, sources);
    const b = file('a', 'b', 'uid-2');
    repo.files = [b];
    repo.zips.set(b.fileUrl, zip);
    const s1 = await runCheck(deps, sources);
    const s2 = await runCheck(deps, sources);
    assert.equal(s1.fetched + s2.fetched, 0);
    assert.equal(repo.downloads.length, 2);
    assert.deepEqual(store.versions.map((v) => [v.fileUid, v.status, v.storageKey]), [
      ['uid-1', 'received', 'gtfs-data.jp/a/b/uid-1.zip'],
      ['uid-2', 'duplicate', 'gtfs-data.jp/a/b/uid-1.zip'],
    ]);
  });

  it('validates again from our copy after a tool failure, without downloading', async () => {
    setup();
    const f = file('a', 'b', 'uid-1');
    repo.files = [f];
    repo.zips.set(f.fileUrl, minimalFeed());
    toolStatus = 'failed';
    await runCheck(deps, sources);
    toolStatus = 'ok';
    await runCheck(deps, sources);
    await runCheck(deps, sources);
    assert.equal(validated, 2, 'once on receipt, once again, then never');
    assert.equal(repo.downloads.length, 1);
    assert.equal(store.versions[0]?.validation.tools[0]?.status, 'ok');
  });

  it('rejects a file whose calendar cannot be parsed, without failing the check', async () => {
    setup();
    const f = file('a', 'b', 'uid-1');
    repo.files = [f];
    repo.zips.set(f.fileUrl, minimalFeed({
      'feed_info.txt': 'feed_publisher_name,feed_publisher_url,feed_lang\nT,https://example.org,ja\n',
      'calendar.txt': 'service_id,start_date\n"a"b,20261201\n',
    }));
    const s = await runCheck(deps, sources);
    assert.equal(s.failed, 0);
    const v = store.versions[0];
    assert.ok(v);
    assert.equal(v.status, 'rejected', 'no calendar, so no trip can run');
    assert.equal(v.startsOn, null);
    assert.ok(v.validation.notes.includes('period-unreadable'));
    assert.deepEqual(v.validation.import?.blocking.map((b) => b.code), ['no-calendar', 'no-trips', 'too-many-trips-dropped']);
  });

  it('marks nothing gone when a listing comes back empty or much shorter', async () => {
    setup();
    const all = ['one', 'two', 'three', 'four'].map((n) => file('t', n, `u-${n}`));
    for (const f of all) repo.zips.set(f.fileUrl, minimalFeed());
    repo.files = all;
    await runCheck(deps, sources);
    repo.files = [];
    assert.deepEqual((await runCheck(deps, sources)).gone, []);
    repo.files = all.slice(0, 1);
    assert.deepEqual((await runCheck(deps, sources)).gone, []);
    repo.files = all.slice(0, 3);
    assert.deepEqual((await runCheck(deps, sources)).gone, ['t/four']);
  });

  it('records a file that fails the guards as rejected, without validating or storing it', async () => {
    setup();
    const f = file('shinonsentown', 'yumetsubame', 'uid-x');
    repo.files = [f];
    repo.zips.set(f.fileUrl, buildZip([{ name: 'stops.txt', data: Buffer.from([0x83, 0x6f]) }]));
    const s = await runCheck(deps, sources);
    assert.equal(s.rejected, 1);
    const v = store.versions[0];
    assert.ok(v);
    assert.equal(v.status, 'rejected');
    assert.equal(v.storageKey, null);
    assert.equal(v.validation.guard[0]?.code, 'not-utf8');
    assert.equal(validated, 0);
  });

  it('never fetches an excluded feed', async () => {
    setup();
    repo.files = [file('chitetsu', 'chitetsubus', 'uid-1')];
    const s = await runCheck(deps, sources);
    assert.equal(s.excluded, 1);
    assert.equal(repo.downloads.length, 0);
    assert.equal(repo.heads, 0);
    assert.equal(store.sources.get('chitetsu/chitetsubus')?.status, 'excluded');
  });

  it('marks a feed that is no longer listed as gone, and a failed download as failed', async () => {
    setup();
    const a = file('a', 'one', 'u1');
    const b = file('b', 'two', 'u2');
    repo.files = [a, b];
    repo.zips.set(a.fileUrl, minimalFeed());
    repo.zips.set(b.fileUrl, minimalFeed());
    await runCheck(deps, sources);
    repo.files = [a, file('b', 'two', 'u3')];
    const s1 = await runCheck(deps, sources);
    assert.equal(s1.failed, 1);
    assert.match(store.sources.get('b/two')?.error ?? '', /no zip/);
    repo.files = [a, file('c', 'three', 'u4')];
    repo.zips.set(file('c', 'three', 'u4').fileUrl, minimalFeed());
    const s2 = await runCheck(deps, sources);
    assert.deepEqual(s2.gone, ['b/two']);
  });
});

describe('settling feeds', () => {
  it('settles every feed with a pending version, also when the repository is down', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfs-settle-'));
    try {
      const store = new MemoryStore();
      const repo = new FakeRepo();
      const settledIds: [string, string | null][] = [];
      const importer = {
        settle: (id: string, offered: Set<string> | null) => { settledIds.push([id, offered ? [...offered].join(',') : null]); return Promise.resolve(); },
        deactivate: () => Promise.resolve(),
      };
      const deps: CheckDeps = {
        repo, store, storage: new FsStorage(dir), log: silentLogger, importer,
        tools: { gtfsJpKit: null, mobilityDataJar: null, java: 'java', timeoutMs: 1000, memoryMb: 256 },
        validate: () => Promise.resolve([]),
      };
      const f = file('tateyamatown', 'tateyama', 'uid-c');
      repo.files = [f];
      repo.zips.set(f.fileUrl, minimalFeed());
      await runCheck(deps, sources);
      assert.deepEqual(settledIds, [['tateyamatown/tateyama', 'uid-c']]);
      settledIds.length = 0;
      repo.listFiles = () => Promise.reject(new Error('503'));
      const s = await runCheck(deps, sources);
      assert.equal(s.failed, 1);
      assert.deepEqual(settledIds, [['tateyamatown/tateyama', null]], 'settled from our copy');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('config and schedule', () => {
  it('requires a reason for every excluded feed', () => {
    assert.throws(() => parseSources(JSON.stringify({ provider: 'gtfs-data.jp', prefectures: [28], exclude: [{ organization_id: 'a', feed_id: 'b' }] })));
    assert.throws(() => parseSources(JSON.stringify({ provider: 'gtfs-data.jp', prefectures: [99], exclude: [] })));
  });

  it('reads "all" prefectures and refuses a prefecture listed twice (server#160)', () => {
    const all = parseSources(JSON.stringify({ provider: 'gtfs-data.jp', prefectures: 'all', exclude: [] }));
    assert.equal(all.prefectures.length, 47);
    assert.deepEqual([all.prefectures[0], all.prefectures[46]], [1, 47]);
    assert.throws(() => parseSources(JSON.stringify({ provider: 'gtfs-data.jp', prefectures: 'some', exclude: [] })));
    assert.throws(() => parseSources(JSON.stringify({ provider: 'gtfs-data.jp', prefectures: [28, 28], exclude: [] })));
  });

  it('reads the repository\'s sources.json', () => {
    const s = parseSources(readFileSync(new URL('../../sources.json', import.meta.url), 'utf8'));
    assert.ok(s.prefectures.length > 0);
    assert.ok(s.exclude.every((e) => !s.feed_keys.some((k) => k.organization_id === e.organization_id && k.feed_id === e.feed_id)));
  });

  it('runs at the next hour in Japan time', () => {
    // 2026-12-02 12:00 JST = 03:00 UTC → next 04:00 JST is 2026-12-03 04:00 JST = 2026-12-02 19:00 UTC.
    assert.equal(msUntilHourJst(4, new Date('2026-12-02T03:00:00Z')), 16 * 3600_000);
    // 03:59 JST → one minute.
    assert.equal(msUntilHourJst(4, new Date('2026-12-01T18:59:00Z')), 60_000);
  });
});
