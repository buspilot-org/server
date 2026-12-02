import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { GtfsDataJp, RepoError, userAgent } from '../../src/gtfsdatajp.ts';
import { feedKey, FsStorage, S3Storage, sha256Hex } from '../../src/storage.ts';

interface Call { url: string; method: string; headers: Headers }

function fakeFetch(handler: (url: string, init: RequestInit) => Response): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = ((input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    calls.push({ url: req.url, method: req.method, headers: req.headers });
    return Promise.resolve(handler(req.url, { method: req.method, headers: req.headers }));
  }) as typeof fetch;
  return { fetch: f, calls };
}

const filesBody = {
  code: 200,
  message: 'ok',
  body: [
    {
      organization_id: 'akashicity', organization_name: '明石市', organization_web_url: 'https://www.city.akashi.lg.jp/',
      feed_id: 'tacobus', feed_name: 'たこバス', feed_pref_id: 28, feed_license_id: 'CC BY 4.0',
      feed_license_url: 'https://creativecommons.org/licenses/by/4.0/deed.ja', feed_page_url: 'https://gtfs-data.jp/search?target_feed=akashicity*tacobus',
      file_uid: '9d477cda-0811-4a1e-a2e1-ed06382e0497', file_from_date: '2026-11-01', file_to_date: '2027-11-30',
      file_url: 'https://api.gtfs-data.jp/v2/organizations/akashicity/feeds/tacobus/files/feed.zip?uid=9d477cda-0811-4a1e-a2e1-ed06382e0497',
      file_last_updated_at: '2026-10-04T15:16:46+09:00', file_published_at: '2026-10-04T15:17:15+09:00',
    },
    { organization_id: '../evil', feed_id: 'x', file_uid: 'u', file_url: 'https://example.org/x.zip' },
  ],
};

describe('GtfsDataJp', () => {
  it('lists files and drops entries with bad ids', async () => {
    const { fetch, calls } = fakeFetch(() => Response.json(filesBody));
    const files = await new GtfsDataJp({ fetch, pauseMs: 0 }).listFiles(28);
    const [first] = files;
    assert.equal(files.length, 1);
    assert.ok(first);
    assert.equal(first.organizationName, '明石市');
    assert.equal(first.licenceId, 'CC BY 4.0');
    const [call] = calls;
    assert.ok(call);
    assert.equal(call.url, 'https://api.gtfs-data.jp/v2/files?pref=28');
    assert.equal(call.headers.get('user-agent'), userAgent);
  });

  it('reads GTFS-RT addresses and discontinued feeds', async () => {
    const { fetch } = fakeFetch(() => Response.json({
      code: 200,
      body: [{
        organization_id: 'toyamacity', feed_id: 'maidohayabus', feed_pref_id: 16, feed_is_discontinued: false,
        real_time: { vehicle_position_url: 'https://example.org/vp.bin', trip_update_url: '', alert_url: 'javascript:alert(1)', update_interval: 0 },
      }],
    }));
    const [feed] = await new GtfsDataJp({ fetch, pauseMs: 0 }).listFeeds();
    assert.ok(feed);
    assert.deepEqual(feed.realtime, { vehicle_position_url: 'https://example.org/vp.bin' });
    assert.equal(feed.discontinued, false);
  });

  it('reads the file uid from the redirect without downloading', async () => {
    const { fetch, calls } = fakeFetch(() => new Response(null, {
      status: 302,
      headers: { location: 'https://bucket.s3.amazonaws.com/akashicity/tacobus/6ad0f880-7104-483b-97ac-edf660eeb7ec/feed.zip?X-Amz-Signature=abc' },
    }));
    const repo = new GtfsDataJp({ fetch, pauseMs: 0 });
    assert.equal(await repo.resolveUid('akashicity', 'tacobus', 'next'), '6ad0f880-7104-483b-97ac-edf660eeb7ec');
    const [call] = calls;
    assert.ok(call);
    assert.equal(call.method, 'HEAD');
    assert.equal(call.url, 'https://api.gtfs-data.jp/v2/organizations/akashicity/feeds/tacobus/files/feed.zip?rid=next');
  });

  it('returns null when the redirect has no recognisable uid', async () => {
    const { fetch } = fakeFetch(() => new Response(null, { status: 302, headers: { location: 'https://cdn.example.org/files/abc.zip' } }));
    assert.equal(await new GtfsDataJp({ fetch, pauseMs: 0 }).resolveUid('akashicity', 'tacobus', 'next'), null);
  });

  it('stops a download at the size limit and only downloads from the API', async () => {
    const { fetch } = fakeFetch(() => new Response(new Uint8Array(2000)));
    const repo = new GtfsDataJp({ fetch, pauseMs: 0, maxDownloadBytes: 1000 });
    await assert.rejects(repo.download('https://api.gtfs-data.jp/v2/organizations/a/feeds/b/files/feed.zip?rid=current'), RepoError);
    await assert.rejects(repo.download('https://example.org/feed.zip'), /only from the repository/);
  });

  it('waits between requests', async () => {
    const { fetch } = fakeFetch(() => Response.json(filesBody));
    const repo = new GtfsDataJp({ fetch, pauseMs: 150 });
    const t0 = Date.now();
    await repo.listFiles(28);
    await repo.listFiles(16);
    assert.ok(Date.now() - t0 >= 140);
  });
});

describe('storage', () => {
  it('builds safe keys', () => {
    assert.equal(feedKey('gtfs-data.jp', 'akashicity', 'tacobus', 'abc-1'), 'gtfs-data.jp/akashicity/tacobus/abc-1.zip');
    assert.throws(() => feedKey('gtfs-data.jp', '..', 'tacobus', 'abc'));
    assert.throws(() => feedKey('gtfs-data.jp', 'a/b', 'tacobus', 'abc'));
  });

  it('stores and reads files in a folder', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gtfs-storage-'));
    try {
      const s = new FsStorage(dir);
      const body = Buffer.from('zip bytes');
      await s.put('gtfs-data.jp/a/b/u1.zip', body, sha256Hex(body));
      assert.deepEqual(await s.get('gtfs-data.jp/a/b/u1.zip'), body);
      assert.equal(await s.get('gtfs-data.jp/a/b/missing.zip'), null);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('signs S3 requests (path style) and maps 404 to null', async () => {
    const { fetch, calls } = fakeFetch((url, init) => (init.method === 'GET' ? new Response(null, { status: 404 }) : new Response(null, { status: 200 })));
    const s = new S3Storage({ endpoint: 'https://account.r2.example', bucket: 'buspilot-gtfs-sources', accessKeyId: 'AKID', secretAccessKey: 'secret', region: 'auto' }, fetch);
    const body = Buffer.from('zip');
    await s.put('gtfs-data.jp/a/b/u1.zip', body, sha256Hex(body));
    assert.equal(await s.get('gtfs-data.jp/a/b/u1.zip'), null);
    const [put] = calls;
    assert.ok(put);
    assert.equal(put.url, 'https://account.r2.example/buspilot-gtfs-sources/gtfs-data.jp/a/b/u1.zip');
    assert.equal(put.method, 'PUT');
    assert.match(put.headers.get('authorization') ?? '', /^AWS4-HMAC-SHA256 Credential=AKID\/\d{8}\/auto\/s3\/aws4_request/);
    assert.equal(put.headers.get('x-amz-content-sha256'), sha256Hex(body));
  });

  it('keeps a path in the endpoint', async () => {
    const { fetch, calls } = fakeFetch(() => new Response(null, { status: 404 }));
    const s = new S3Storage({ endpoint: 'http://127.0.0.1:9000/storage/v1/s3/', bucket: 'bucket', accessKeyId: 'a', secretAccessKey: 'b', region: 'local' }, fetch);
    await s.get('k.zip');
    assert.equal(calls[0]?.url, 'http://127.0.0.1:9000/storage/v1/s3/bucket/k.zip');
  });

  it('refuses plain http endpoints except localhost', () => {
    assert.throws(() => new S3Storage({ endpoint: 'http://r2.example', bucket: 'bucket', accessKeyId: 'a', secretAccessKey: 'b', region: 'auto' }));
    assert.doesNotThrow(() => new S3Storage({ endpoint: 'http://127.0.0.1:9000', bucket: 'bucket', accessKeyId: 'a', secretAccessKey: 'b', region: 'auto' }));
  });
});
