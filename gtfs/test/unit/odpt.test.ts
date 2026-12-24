import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { CheckSummary } from '../../src/check.ts';
import type { OdptFeed } from '../../src/config.ts';
import { parseSources } from '../../src/config.ts';
import { ImportLockLost } from '../../src/lock.ts';
import { silentLogger } from '../../src/log.ts';
import type { OdptDeps } from '../../src/odpt.ts';
import { OdptClient, pickDates, resourceDates, runOdptCheck, versionUid, odptRepoFile } from '../../src/odpt.ts';
import { FsStorage } from '../../src/storage.ts';
import { MemoryStore } from '../memory-store.ts';
import { minimalFeed } from '../zipbuilder.ts';

// The shape of a ckan.odpt.org dataset page's resource list (2026-12).
const item = (title: string, format: string): string => `
<li class="resource-item" data-id="x">
  <a class="heading" href="/dataset/d/resource/x" title="${title}">
    ${title}<span class="format-label" property="dc:format" data-format="${format}">GTFS/GTFS-JP</span>
  </a>
  <p class="description">…</p>
</li>`;

const page = (...items: string[]): string => `<html><body><ul class="resource-list">${items.join('')}</ul></body></html>`;

describe('ODPT catalogue and files (server#161)', () => {
  it('reads the dates of the GTFS files from the resource titles', () => {
    const html = page(
      item('関越交通バス-20261226', 'gtfs/gtfs-jp'),
      item('青森市営バス路線情報-20261201 / Aomori City Bus information-20261201', 'gtfs/gtfs-jp'),
      item('西東京市はなバス-20261201 / Nishitokyo City Hana Bus-20261201', 'gtfs/gtfs-jp'), // same date twice
      item('リアルタイム-20261205', 'gtfs-rt'),
      item('Protocol-20261205', 'protocol buffers'),
      item('バス関連情報 / Bus information', 'gtfs/gtfs-jp'), // no date
      item('壊れた日付-20261341', 'gtfs/gtfs-jp'),
    );
    assert.deepEqual(resourceDates(html), ['20261201', '20261226']);
  });

  it('treats a page without resources as an error, not as "no files"', () => {
    assert.throws(() => resourceDates('<html><body>メンテナンス中</body></html>'), /lists no resources/);
  });

  it('takes the newest file up to today as current and the first later one as next', () => {
    const dates = ['20261201', '20261216', '20261226'];
    assert.deepEqual(pickDates(dates, '2026-12-06'), { current: '20261201', next: '20261216' });
    assert.deepEqual(pickDates(dates, '2026-12-16'), { current: '20261216', next: '20261226' });
    assert.deepEqual(pickDates(dates, '2027-01-01'), { current: '20261226', next: null });
    assert.deepEqual(pickDates(dates, '2026-11-30'), { current: null, next: '20261201' });
  });

  it('identifies a fixed file by its MD5, else its ETag', () => {
    assert.equal(versionUid('jx31RJONv5JuBHXpa3b6XQ==', '"0x8DF53070EE2767F"'), 'md5-8f1df544938dbf926e0475e96b76fa5d');
    assert.equal(versionUid(null, '"0x8DF53070EE2767F"'), 'etag-0x8DF53070EE2767F');
    assert.equal(versionUid(null, null), null);
  });

  it('reads a fixed file\'s version from the redirect and a HEAD, and downloads only from the file server', async () => {
    const calls: string[] = [];
    const fake = (url: string, init?: RequestInit): Promise<Response> => {
      const u = url;
      calls.push(`${init?.method ?? 'GET'} ${u}`);
      if (u.startsWith('https://api-public.odpt.org/')) {
        return Promise.resolve(new Response(null, { status: 302, headers: { location: 'https://files.example/Toei/data/ToeiBus-GTFS.zip?sig=1' } }));
      }
      return Promise.resolve(new Response(init?.method === 'HEAD' ? null : 'zip', { status: 200, headers: { 'content-md5': 'jx31RJONv5JuBHXpa3b6XQ==', 'last-modified': 'Sat, 05 Dec 2026 19:36:28 GMT' } }));
    };
    const client = new OdptClient({ fetch: fake as unknown as typeof fetch, pauseMs: 0, fileHosts: ['files.example'] });
    const v = await client.fixedFileVersion({ path: 'Toei/data/ToeiBus-GTFS.zip' });
    assert.deepEqual(v, { uid: 'md5-8f1df544938dbf926e0475e96b76fa5d', lastModified: '2026-12-05T19:36:28.000Z' });
    assert.deepEqual(calls, ['GET https://api-public.odpt.org/api/v4/files/Toei/data/ToeiBus-GTFS.zip', 'HEAD https://files.example/Toei/data/ToeiBus-GTFS.zip?sig=1']);
    calls.length = 0;
    await client.download('https://api-public.odpt.org/api/v4/files/Toei/data/ToeiBus-GTFS.zip');
    assert.deepEqual(calls, ['GET https://api-public.odpt.org/api/v4/files/Toei/data/ToeiBus-GTFS.zip', 'GET https://files.example/Toei/data/ToeiBus-GTFS.zip?sig=1']);
    await assert.rejects(client.download('https://example.org/x.zip'), /only from the ODPT file server/);
    assert.equal(client.fileUrl({ path: 'odpt/AomoriCity/AllLines.zip' }, '20261201'), 'https://api-public.odpt.org/api/v4/files/odpt/AomoriCity/AllLines.zip?date=20261201');
  });
});

describe('ODPT redirects (server#161)', () => {
  const redirectTo = (location: string) => {
    const fetched: string[] = [];
    const fake = (url: string): Promise<Response> => {
      fetched.push(url);
      return Promise.resolve(url.startsWith('https://api-public.odpt.org/')
        ? new Response(null, { status: 302, headers: { location } })
        : new Response('zip', { status: 200, headers: { 'content-md5': 'jx31RJONv5JuBHXpa3b6XQ==' } }));
    };
    return { fetched, client: new OdptClient({ fetch: fake as unknown as typeof fetch, pauseMs: 0 }) };
  };

  it('follows a redirect only to the file storage, over https', async () => {
    const url = 'https://api-public.odpt.org/api/v4/files/odpt/AomoriCity/AllLines.zip?date=20261201';
    for (const location of ['https://evil.example/x.zip', 'http://dataodpt.blob.core.windows.net/x.zip', 'https://127.0.0.1/x.zip']) {
      const t = redirectTo(location);
      await assert.rejects(t.client.download(url), /unexpected host/);
      await assert.rejects(t.client.fixedFileVersion({ path: 'Toei/data/ToeiBus-GTFS.zip' }), /unexpected host/);
      assert.equal(t.fetched.some((u) => !u.startsWith('https://api-public.odpt.org/')), false, location);
    }
    const ok = redirectTo('https://dataodpt.blob.core.windows.net/files-open/odpt/AomoriCity/AllLines-20261201.zip?sig=x');
    assert.equal((await ok.client.download(url)).toString(), 'zip');
  });
});

describe('ODPT feeds in sources.json (server#161)', () => {
  const feed = (over: Partial<OdptFeed> = {}): OdptFeed => ({
    dataset: 'aomori_city_all_lines', organization_id: 'AomoriCity', organization_name: '青森市企業局交通部', feed_name: '青森市営バス',
    pref_id: 2, licence: 'CC BY 4.0', path: 'odpt/AomoriCity/AllLines.zip', dated: true, reason: 'test', ...over,
  });
  const parse = (feeds: unknown[]): OdptFeed[] => parseSources(JSON.stringify({ provider: 'gtfs-data.jp', prefectures: [], exclude: [], odpt: { feeds } })).odpt;

  it('reads the allow-list, and only clear licences, file paths and each dataset once', () => {
    assert.deepEqual(parse([feed()]), [feed()]);
    assert.throws(() => parse([feed({ licence: 'GTFS-RU' as OdptFeed['licence'] })]), /licence must be one of/);
    assert.throws(() => parse([feed({ licence: 'toString' as OdptFeed['licence'] })]), /licence must be one of/);
    assert.throws(() => parse([feed({ path: 'odpt/../x.zip' })]), /path/);
    assert.throws(() => parse([feed({ path: 'odpt/AomoriCity/AllLines.zip?date=20261201' })]), /path/);
    assert.throws(() => parse([feed(), feed()]), /listed twice/);
    assert.throws(() => parse([feed({ pref_id: 0 })]), /pref_id/);
    assert.throws(() => parse([feed({ feed_key: 'Bad' })]), /feed_key/);
    assert.throws(() => parse([feed({ organization_id: '..' })]), /organization_id/);
  });

  it('the licence decides who gets the timetable in bulk (server#217)', () => {
    const access = (licence: OdptFeed['licence']) => odptRepoFile(parse([feed({ licence })])[0] ?? feed(), 'https://example.jp/x.zip').access;
    assert.equal(access('CC BY 4.0'), 'open');
    assert.equal(access('CC0 1.0'), 'open');
    assert.equal(access('ODPT Basic License'), 'restricted');
  });

  it('the repository\'s list is valid and names no dataset twice', () => {
    const s = parseSources(readFileSync(new URL('../../sources.json', import.meta.url), 'utf8'));
    assert.ok(s.odpt.length >= 25);
    assert.ok(s.odpt.every((f) => f.reason !== ''));
  });
});

describe('ODPT daily check (server#161)', () => {
  let dir = '';
  before(async () => { dir = await mkdtemp(join(tmpdir(), 'gtfs-odpt-')); });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  const dated: OdptFeed = {
    dataset: 'kan_etsu_transportation_all_lines', organization_id: 'Kan_etsuTransportation', organization_name: '関越交通株式会社',
    feed_name: '関越交通バス', pref_id: 10, licence: 'CC BY 4.0', path: 'odpt/Kan_etsuTransportation/AllLines.zip', dated: true, reason: 'test',
  };
  const fixed: OdptFeed = {
    dataset: 'b_bus_gtfs_jp-toei', organization_id: 'Toei', organization_name: '東京都交通局', feed_name: '都営バス',
    pref_id: 13, licence: 'CC BY 4.0', path: 'Toei/data/ToeiBus-GTFS.zip', dated: false, reason: 'test',
  };
  const zip = (v: string): Buffer => minimalFeed({ 'feed_info.txt': `feed_publisher_name,feed_publisher_url,feed_lang,feed_version\nX,https://example.org,ja,${v}\n` });

  function setup(now: string) {
    const store = new MemoryStore();
    const files = new Map<string, Buffer>();
    const odpt = {
      dates: ['20261201', '20261216', '20261226'],
      fixedUid: 'md5-aa',
      downloads: [] as string[],
      catalogueDates: (): Promise<string[]> => Promise.resolve(odpt.dates),
      fixedFileVersion: (): Promise<{ uid: string; lastModified: string | null }> => Promise.resolve({ uid: odpt.fixedUid, lastModified: '2026-12-05T19:36:28.000Z' }),
      fileUrl: (f: Pick<OdptFeed, 'path'>, date?: string): string => new OdptClient().fileUrl(f, date),
      download: (url: string): Promise<Buffer> => {
        odpt.downloads.push(url);
        const z = files.get(url);
        return z ? Promise.resolve(z) : Promise.reject(new Error(`no file ${url}`));
      },
    };
    const deps: OdptDeps = {
      odpt, store, storage: new FsStorage(dir), log: silentLogger, now: () => new Date(now),
      tools: { gtfsJpKit: null, mobilityDataJar: null, java: 'java', timeoutMs: 1000, memoryMb: 256 },
      validate: () => Promise.resolve([]),
    };
    return { store, files, odpt, deps };
  }
  const summary = (): CheckSummary => ({ feeds: 0, excluded: 0, fetched: 0, rejected: 0, failed: 0, gone: [] });
  const base = 'https://api-public.odpt.org/api/v4/files/odpt/Kan_etsuTransportation/AllLines.zip?date=';

  it('stops at the next feed once the import lock is gone, and marks nothing gone (server#400)', async () => {
    const t = setup('2026-12-20T00:00:00Z');
    let marked = 0;
    t.deps.store.markGone = () => { marked++; return Promise.resolve([]); };
    for (const held of [1, 2]) {
      let asked = 0;
      const lock = { confirm: () => (++asked <= held ? Promise.resolve() : Promise.reject(new ImportLockLost('test'))) };
      const summary = { feeds: 0, excluded: 0, fetched: 0, rejected: 0, failed: 0, gone: [] };
      await assert.rejects(runOdptCheck({ ...t.deps, lock }, [dated, fixed], summary), ImportLockLost);
      assert.deepEqual([summary.feeds, marked], [held, 0]);
    }
  });

  it('fetches the current and the next dated file once, then nothing until a new date', async () => {
    const t = setup('2026-12-06T03:00:00Z');
    for (const d of t.odpt.dates) t.files.set(`${base}${d}`, zip(d));
    let s = summary();
    await runOdptCheck(t.deps, [dated], s);
    assert.equal(s.fetched, 2);
    assert.deepEqual(t.odpt.downloads, [`${base}20261201`, `${base}20261216`]);
    assert.deepEqual(t.store.versions.map((v) => [v.fileUid, v.rid, v.publishedAt, v.storageKey]), [
      ['20261201', 'current', '2026-12-01T00:00:00+09:00', 'odpt/Kan_etsuTransportation/kan_etsu_transportation_all_lines/20261201.zip'],
      ['20261216', 'next', '2026-12-16T00:00:00+09:00', 'odpt/Kan_etsuTransportation/kan_etsu_transportation_all_lines/20261216.zip'],
    ]);
    s = summary();
    await runOdptCheck(t.deps, [dated], s);
    assert.equal(s.fetched, 0);
    assert.equal(t.odpt.downloads.length, 2);
  });

  it('fetches a fixed file again only when its MD5 changes', async () => {
    const t = setup('2026-12-06T03:00:00Z');
    const url = 'https://api-public.odpt.org/api/v4/files/Toei/data/ToeiBus-GTFS.zip';
    t.files.set(url, zip('a'));
    let s = summary();
    await runOdptCheck(t.deps, [fixed], s);
    await runOdptCheck(t.deps, [fixed], s);
    assert.equal(t.odpt.downloads.length, 1);
    assert.equal(t.store.versions[0]?.lastUpdatedAt, '2026-12-05T19:36:28.000Z');
    t.odpt.fixedUid = 'md5-bb';
    t.files.set(url, zip('b'));
    s = summary();
    await runOdptCheck(t.deps, [fixed], s);
    assert.equal(s.fetched, 1);
    assert.deepEqual(t.store.versions.map((v) => v.fileUid), ['md5-aa', 'md5-bb']);
  });

  it('counts a failed feed and goes on; marks a feed taken off the list as gone', async () => {
    const t = setup('2026-12-06T03:00:00Z');
    t.files.set('https://api-public.odpt.org/api/v4/files/Toei/data/ToeiBus-GTFS.zip', zip('a'));
    let s = summary();
    await runOdptCheck(t.deps, [dated, fixed], s); // no dated files to download
    assert.equal(s.failed, 1);
    assert.equal(s.fetched, 1);
    // A failure before anything is fetched (e.g. the catalogue page) is recorded on the feed, too.
    t.odpt.catalogueDates = () => Promise.reject(new Error('catalogue page lists no resources'));
    s = summary();
    await runOdptCheck(t.deps, [dated], s);
    assert.match(t.store.sources.get('Kan_etsuTransportation/kan_etsu_transportation_all_lines')?.error ?? '', /no resources/);
    s = summary();
    await runOdptCheck(t.deps, [fixed], s);
    assert.deepEqual(s.gone, ['Kan_etsuTransportation/kan_etsu_transportation_all_lines']);
  });

  it('checks only the asked feed, and marks nothing gone then', async () => {
    const t = setup('2026-12-06T03:00:00Z');
    t.files.set('https://api-public.odpt.org/api/v4/files/Toei/data/ToeiBus-GTFS.zip', zip('a'));
    const s = summary();
    await runOdptCheck(t.deps, [dated, fixed], s, { feed: 'Toei/b_bus_gtfs_jp-toei' });
    assert.equal(s.feeds, 1);
    assert.deepEqual(s.gone, []);
  });
});
