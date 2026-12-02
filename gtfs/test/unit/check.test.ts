import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { CheckDeps } from '../../src/check.ts';
import { runCheck } from '../../src/check.ts';
import type { SourceList } from '../../src/config.ts';
import { parseSources } from '../../src/config.ts';
import type { SourceRow, SourceStore, VersionStatus, VersionWrite } from '../../src/db.ts';
import type { RepoFeed, RepoFile } from '../../src/gtfsdatajp.ts';
import { silentLogger } from '../../src/log.ts';
import { msUntilHourJst } from '../../src/main.ts';
import { FsStorage } from '../../src/storage.ts';
import { buildZip, minimalFeed } from '../zipbuilder.ts';

class MemoryStore implements SourceStore {
  sources = new Map<string, SourceRow & { excludedReason: string | null; error: string | null; prefId: number }>();
  versions: VersionWrite[] = [];

  upsertSource(_provider: string, f: RepoFile, _feed: RepoFeed | undefined, excludedReason: string | null): Promise<SourceRow> {
    const key = `${f.organizationId}/${f.feedId}`;
    const prev = this.sources.get(key);
    const row = { id: prev?.id ?? key, organizationId: f.organizationId, feedId: f.feedId, prefId: f.prefId, status: excludedReason ? 'excluded' : (prev?.status ?? 'new'), excludedReason, error: null };
    this.sources.set(key, row);
    return Promise.resolve(row);
  }

  knownVersions(sourceId: string): Promise<Map<string, { sha256: string | null; status: VersionStatus }>> {
    return Promise.resolve(new Map(this.versions.filter((v) => v.sourceId === sourceId).map((v) => [v.fileUid, { sha256: v.sha256, status: v.status }])));
  }

  insertVersion(v: VersionWrite): Promise<void> {
    this.versions.push(v);
    return Promise.resolve();
  }

  markChecked(sourceId: string, error: string | null): Promise<void> {
    for (const s of this.sources.values()) if (s.id === sourceId) s.error = error;
    return Promise.resolve();
  }

  markGone(_provider: string, prefIds: number[], listed: { organizationId: string; feedId: string }[]): Promise<string[]> {
    const keys = new Set(listed.map((l) => `${l.organizationId}/${l.feedId}`));
    const gone: string[] = [];
    for (const [k, s] of this.sources) {
      if (prefIds.includes(s.prefId) && !keys.has(k) && s.status !== 'gone' && s.status !== 'excluded') {
        s.status = 'gone';
        gone.push(k);
      }
    }
    return Promise.resolve(gone);
  }

  close(): Promise<void> { return Promise.resolve(); }
}

function file(org: string, feed: string, uid: string): RepoFile {
  return {
    organizationId: org, organizationName: org, organizationUrl: null, feedId: feed, feedName: feed, prefId: 28,
    licenceId: 'CC BY 4.0', licenceUrl: null, feedPageUrl: null, fileUid: uid, fromDate: null, toDate: null,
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
    deps = {
      repo, store, storage: new FsStorage(dir), log: silentLogger,
      tools: { gtfsJpKit: null, mobilityDataJar: null, java: 'java', timeoutMs: 1000, memoryMb: 256 },
      validate: () => { validated++; return Promise.resolve([]); },
    };
  }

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

  it('falls back to the content hash when the next uid is unknown', async () => {
    setup();
    const f = file('a', 'b', 'uid-1');
    repo.files = [f];
    const zip = minimalFeed();
    repo.zips.set(f.fileUrl, zip);
    repo.next.set('a/b', null);
    repo.zips.set('https://api.gtfs-data.jp/v2/organizations/a/feeds/b/files/feed.zip?rid=next', zip);
    const s = await runCheck(deps, sources);
    assert.equal(s.fetched, 1, 'same content as current: not a new version');
    assert.equal(repo.downloads.length, 2);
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
    repo.files = [a];
    const s2 = await runCheck(deps, sources);
    assert.deepEqual(s2.gone, ['b/two']);
  });
});

describe('config and schedule', () => {
  it('requires a reason for every excluded feed', () => {
    assert.throws(() => parseSources(JSON.stringify({ provider: 'gtfs-data.jp', prefectures: [28], exclude: [{ organization_id: 'a', feed_id: 'b' }] })));
    assert.throws(() => parseSources(JSON.stringify({ provider: 'gtfs-data.jp', prefectures: [99], exclude: [] })));
  });

  it('runs at the next hour in Japan time', () => {
    // 2026-12-02 12:00 JST = 03:00 UTC → next 04:00 JST is 2026-12-03 04:00 JST = 2026-12-02 19:00 UTC.
    assert.equal(msUntilHourJst(4, new Date('2026-12-02T03:00:00Z')), 16 * 3600_000);
    // 03:59 JST → one minute.
    assert.equal(msUntilHourJst(4, new Date('2026-12-01T18:59:00Z')), 60_000);
  });
});
