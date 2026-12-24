/**
 * The daily check against a local database and a local stand-in for the
 * repository API (nothing leaves the machine).
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
 *
 * With GTFS_TEST_S3_ENDPOINT, _BUCKET, _ACCESS_KEY_ID and _SECRET_ACCESS_KEY
 * set (e.g. the local Supabase stack's S3 endpoint and a bucket made there),
 * our copies go to that bucket instead of a temporary folder.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { CheckSummary } from '../../src/check.ts';
import { runCheck } from '../../src/check.ts';
import type { OdptFeed } from '../../src/config.ts';
import { parseSources } from '../../src/config.ts';
import { PgSourceStore } from '../../src/db.ts';
import { GtfsDataJp } from '../../src/gtfsdatajp.ts';
import { silentLogger } from '../../src/log.ts';
import { OdptClient, odptRepoFile, runOdptCheck } from '../../src/odpt.ts';
import type { Storage } from '../../src/storage.ts';
import { FsStorage, S3Storage } from '../../src/storage.ts';
import { minimalFeed } from '../zipbuilder.ts';

const databaseUrl = process.env.DATABASE_URL;

const current = minimalFeed();
const next = minimalFeed({
  'feed_info.txt': 'feed_publisher_name,feed_publisher_url,feed_lang,feed_start_date,feed_end_date,feed_version\nT,https://example.org,ja,20261202,20270331,next\n',
});

describe('daily check (database)', { skip: databaseUrl ? false : 'DATABASE_URL not set' }, () => {
  let store: PgSourceStore;
  let storage: Storage;
  let dir = '';
  let base = '';
  let downloads = 0;
  let nextUid = 'uid-current';
  let listed = true;
  let feedListOk = true;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', base);
    const p = url.pathname;
    if (p === '/v2/feeds') {
      if (!feedListOk) {
        res.statusCode = 503;
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ code: 200, body: [
        { organization_id: 'test-town', feed_id: 'loop', feed_pref_id: 28, feed_is_discontinued: false, real_time: { vehicle_position_url: 'https://example.org/vp', trip_update_url: '', alert_url: '' } },
      ] }));
      return;
    }
    if (p === '/v2/files') {
      res.setHeader('content-type', 'application/json');
      const town = { organization_id: 'test-town', organization_name: 'テスト町', feed_id: 'loop', feed_name: '循環バス', feed_pref_id: 28,
        feed_license_id: 'CC BY 4.0', feed_license_url: 'https://creativecommons.org/licenses/by/4.0/deed.ja',
        file_uid: 'uid-current', file_url: `${base}/v2/organizations/test-town/feeds/loop/files/feed.zip?uid=uid-current`,
        file_last_updated_at: '2026-10-04T15:16:46+09:00', file_published_at: '2026-10-04T15:17:15+09:00' };
      const excluded = { organization_id: 'chitetsu', organization_name: '富山地方鉄道', feed_id: 'chitetsubus', feed_name: 'バス', feed_pref_id: 28,
        file_uid: 'uid-x', file_url: `${base}/v2/organizations/chitetsu/feeds/chitetsubus/files/feed.zip?uid=uid-x` };
      const body = url.searchParams.get('pref') !== '28' ? [] : listed ? [town, excluded] : [excluded];
      res.end(JSON.stringify({ code: 200, body }));
      return;
    }
    const m = /^\/v2\/organizations\/test-town\/feeds\/loop\/files\/feed\.zip$/.exec(p);
    if (m) {
      const uid = url.searchParams.get('uid') ?? (url.searchParams.get('rid') === 'next' ? nextUid : 'uid-current');
      res.statusCode = 302;
      res.setHeader('location', `${base}/bucket/test-town/loop/${uid}/feed.zip?sig=x`);
      res.end();
      return;
    }
    const f = /^\/bucket\/test-town\/loop\/([^/]+)\/feed\.zip$/.exec(p);
    if (f) {
      downloads++;
      res.end(f[1] === 'uid-current' ? current : next);
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  before(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    store = new PgSourceStore(databaseUrl ?? '');
    await store.sql`delete from public.gtfs_source where organization_id in ('test-town', 'chitetsu')`;
    dir = await mkdtemp(join(tmpdir(), 'gtfs-db-'));
    const e = process.env;
    storage = e.GTFS_TEST_S3_ENDPOINT && e.GTFS_TEST_S3_BUCKET && e.GTFS_TEST_S3_ACCESS_KEY_ID && e.GTFS_TEST_S3_SECRET_ACCESS_KEY
      ? new S3Storage({ endpoint: e.GTFS_TEST_S3_ENDPOINT, bucket: e.GTFS_TEST_S3_BUCKET, accessKeyId: e.GTFS_TEST_S3_ACCESS_KEY_ID, secretAccessKey: e.GTFS_TEST_S3_SECRET_ACCESS_KEY, region: e.GTFS_TEST_S3_REGION ?? 'auto' })
      : new FsStorage(dir);
  });

  after(async () => {
    await store.sql`delete from public.gtfs_source where organization_id in ('test-town', 'chitetsu')`;
    await store.close();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  const sources = parseSources(JSON.stringify({
    provider: 'gtfs-data.jp',
    prefectures: [28],
    exclude: [{ organization_id: 'chitetsu', feed_id: 'chitetsubus', reason: 'licence unclear' }],
  }));
  const deps = () => ({
    repo: new GtfsDataJp({ apiBase: `${base}/v2`, pauseMs: 0 }),
    store,
    storage,
    tools: { gtfsJpKit: null, mobilityDataJar: null, java: 'java', timeoutMs: 1000, memoryMb: 256 },
    log: silentLogger,
  });

  it('records the feed, its attribution, realtime addresses and the current file', async () => {
    const s = await runCheck(deps(), sources);
    assert.deepEqual({ fetched: s.fetched, excluded: s.excluded, failed: s.failed }, { fetched: 1, excluded: 1, failed: 0 });
    const [src] = await store.sql<{ status: string; organization_name: string; licence_id: string; realtime: Record<string, string>; last_checked_at: Date | null }[]>`
      select status, organization_name, licence_id, realtime, last_checked_at from public.gtfs_source where organization_id = 'test-town'`;
    assert.ok(src);
    assert.equal(src.organization_name, 'テスト町');
    assert.equal(src.licence_id, 'CC BY 4.0');
    assert.deepEqual(src.realtime, { vehicle_position_url: 'https://example.org/vp' });
    assert.ok(src.last_checked_at);
    const [ex] = await store.sql<{ status: string; excluded_reason: string }[]>`
      select status, excluded_reason from public.gtfs_source where organization_id = 'chitetsu'`;
    assert.deepEqual({ ...ex }, { status: 'excluded', excluded_reason: 'licence unclear' });
    const versions = await store.sql<{ file_uid: string; rid: string; status: string; starts_on: string; storage_key: string; feed_version: string }[]>`
      select v.file_uid, v.rid, v.status, v.starts_on::text, v.storage_key, v.feed_version
        from public.gtfs_source_version v join public.gtfs_source s on s.id = v.source_id where s.organization_id = 'test-town'`;
    assert.deepEqual(versions.map((r) => ({ ...r })), [{ file_uid: 'uid-current', rid: 'current', status: 'received', starts_on: '2026-12-01', storage_key: 'gtfs-data.jp/test-town/loop/uid-current.zip', feed_version: 'v1' }]);
    assert.deepEqual(await storage.get('gtfs-data.jp/test-town/loop/uid-current.zip'), current);
  });

  it('keeps the realtime addresses on a day the feed list fails (server#47)', async () => {
    feedListOk = false;
    try {
      const s = await runCheck(deps(), sources);
      assert.equal(s.failed, 0);
    } finally {
      feedListOk = true;
    }
    const [src] = await store.sql<{ realtime: Record<string, string> }[]>`select realtime from public.gtfs_source where organization_id = 'test-town'`;
    assert.deepEqual(src?.realtime, { vehicle_position_url: 'https://example.org/vp' });
  });

  it('downloads nothing while nothing changed, and a next timetable once', async () => {
    downloads = 0;
    await runCheck(deps(), sources);
    assert.equal(downloads, 0);
    nextUid = 'uid-next';
    await runCheck(deps(), sources);
    await runCheck(deps(), sources);
    assert.equal(downloads, 1);
    const rows = await store.sql<{ file_uid: string; rid: string; starts_on: string }[]>`
      select v.file_uid, v.rid, v.starts_on::text from public.gtfs_source_version v
        join public.gtfs_source s on s.id = v.source_id where s.organization_id = 'test-town' order by v.fetched_at`;
    assert.deepEqual(rows.map((r) => [r.file_uid, r.rid, r.starts_on]), [['uid-current', 'current', '2026-12-01'], ['uid-next', 'next', '2026-12-02']]);
  });

  it('validates a file again from our copy after a tool failure', async () => {
    const [src] = await store.sql<{ id: string }[]>`select id from public.gtfs_source where organization_id = 'test-town'`;
    assert.ok(src);
    await store.sql`
      update public.gtfs_source_version
      set validation = jsonb_set(validation, '{tools}', '[{"tool": "gtfs-jp-kit", "status": "failed", "ms": 1, "findings": []}]')
      where source_id = ${src.id} and file_uid = 'uid-current'`;
    assert.equal((await store.versionsToRevalidate(src.id)).length, 1);
    let calls = 0;
    await runCheck({ ...deps(), validate: () => { calls++; return Promise.resolve([{ tool: 'gtfs-jp-kit', status: 'ok', ms: 1, findings: [] }]); } }, sources);
    assert.equal(calls, 1);
    assert.equal((await store.versionsToRevalidate(src.id)).length, 0);
    const [v] = await store.sql<{ status: string }[]>`
      select validation -> 'tools' -> 0 ->> 'status' as status from public.gtfs_source_version where source_id = ${src.id} and file_uid = 'uid-current'`;
    assert.equal(v?.status, 'ok');
  });

  it('marks a feed that is no longer listed as gone, and back when it returns', async () => {
    listed = false;
    const s = await runCheck(deps(), sources);
    assert.deepEqual(s.gone, ['test-town/loop']);
    listed = true;
    await runCheck(deps(), sources);
    const [src] = await store.sql<{ status: string }[]>`select status from public.gtfs_source where organization_id = 'test-town'`;
    assert.equal(src?.status, 'ok', 'listed again and checked');
  });
});

describe('daily check of ODPT feeds (database, server#161)', { skip: databaseUrl ? false : 'DATABASE_URL not set' }, () => {
  let store: PgSourceStore;
  let dir = '';
  const feed: OdptFeed = {
    dataset: 'test_city_all_lines', organization_id: 'TestCity', organization_name: 'テスト市', feed_name: 'テスト市コミュニティバス',
    pref_id: 13, licence: 'CC0 1.0', path: 'odpt/TestCity/AllLines.zip', dated: true, reason: 'test',
  };
  const url = 'https://api-public.odpt.org/api/v4/files/odpt/TestCity/AllLines.zip?date=20261201';
  const odpt = {
    catalogueDates: () => Promise.resolve(['20261201']),
    fixedFileVersion: () => Promise.reject(new Error('not used')),
    fileUrl: (f: Pick<OdptFeed, 'path'>, date?: string) => new OdptClient().fileUrl(f, date),
    download: (u: string) => (u === url ? Promise.resolve(current) : Promise.reject(new Error(`no file ${u}`))),
  };

  before(async () => {
    store = new PgSourceStore(databaseUrl ?? '');
    await store.sql`delete from public.gtfs_source where provider = 'odpt' and organization_id = 'TestCity'`;
    dir = await mkdtemp(join(tmpdir(), 'gtfs-db-odpt-'));
  });
  after(async () => {
    await store.sql`delete from public.gtfs_source where provider = 'odpt' and organization_id = 'TestCity'`;
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('records the feed under the ODPT provider, with its licence and catalogue page, and marks it gone once off the list', async () => {
    const deps = {
      odpt, store, storage: new FsStorage(dir), log: silentLogger, now: () => new Date('2026-12-06T03:00:00Z'),
      tools: { gtfsJpKit: null, mobilityDataJar: null, java: 'java', timeoutMs: 1000, memoryMb: 256 },
    };
    const s: CheckSummary = { feeds: 0, excluded: 0, fetched: 0, rejected: 0, failed: 0, gone: [] };
    await runOdptCheck(deps, [feed], s);
    assert.deepEqual({ fetched: s.fetched, failed: s.failed }, { fetched: 1, failed: 0 });
    const [src] = await store.sql<{ provider: string; provider_url: string; licence_url: string; feed_page_url: string; pref_id: number; status: string }[]>`
      select s.provider, p.url as provider_url, s.licence_url, s.feed_page_url, s.pref_id, s.status
        from public.gtfs_source s join public.gtfs_provider p on p.id = s.provider
       where s.provider = 'odpt' and s.organization_id = 'TestCity'`;
    assert.deepEqual({ ...src }, {
      provider: 'odpt', provider_url: 'https://www.odpt.org/', licence_url: 'https://creativecommons.org/publicdomain/zero/1.0/deed.ja',
      feed_page_url: 'https://ckan.odpt.org/dataset/test_city_all_lines', pref_id: 13, status: 'ok',
    });
    const [v] = await store.sql<{ file_uid: string; storage_key: string; published_at: Date }[]>`
      select v.file_uid, v.storage_key, v.published_at from public.gtfs_source_version v join public.gtfs_source s on s.id = v.source_id
       where s.provider = 'odpt' and s.organization_id = 'TestCity'`;
    assert.equal(v?.file_uid, '20261201');
    assert.equal(v.storage_key, 'odpt/TestCity/test_city_all_lines/20261201.zip');
    assert.equal(v.published_at.toISOString(), '2026-11-30T15:00:00.000Z');
    const s2: CheckSummary = { feeds: 0, excluded: 0, fetched: 0, rejected: 0, failed: 0, gone: [] };
    await runOdptCheck(deps, [], s2);
    assert.deepEqual(s2.gone, ['TestCity/test_city_all_lines']);
  });

  it('records a feed under the Basic License as restricted; it can\'t be made open (server#217)', async () => {
    const access = async () => (await store.sql<{ access: string }[]>`
      select access from public.gtfs_source where provider = 'odpt' and organization_id = 'TestCity'`)[0]?.access;
    const upsert = (licence: OdptFeed['licence']) => store.upsertSource('odpt', odptRepoFile({ ...feed, licence }, url), undefined, null);
    await upsert('CC0 1.0');
    assert.equal(await access(), 'open');
    await upsert('ODPT Basic License');
    assert.equal(await access(), 'restricted');
    await assert.rejects(store.sql`update public.gtfs_source set access = 'open' where provider = 'odpt' and organization_id = 'TestCity'`, /gtfs_source_open_licence/);
    await upsert('CC0 1.0');
    assert.equal(await access(), 'open');
  });

  it('refuses a provider that isn\'t in gtfs_provider', async () => {
    await assert.rejects(store.sql`insert into public.gtfs_source (provider, organization_id, feed_id, pref_id) values ('nowhere', 'x', 'y', 13)`, /gtfs_source_provider_fkey/);
  });
});
