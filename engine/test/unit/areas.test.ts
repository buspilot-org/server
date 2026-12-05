/**
 * Area files served from the data folder (server#173): synced from the
 * manifest's `areas` (built by the gtfs service, gtfs/test/unit/areas.test.ts),
 * answered with the same headers as before.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { CACHE_AREA_FILE, CACHE_CATALOGUE, acceptsGzip, registerAreaRoutes } from '../../src/http/areas.ts';
import { silentLogger } from '../../src/log.ts';
import type { ManifestAreas } from '../../src/timetables/areas.ts';
import { AreaFiles, KEEP_REPLACED_MS, parseManifestAreas } from '../../src/timetables/areas.ts';
import { MANIFEST_KEY, TimetableFile } from '../../src/timetables/file.ts';
import { FsSource } from '../../src/timetables/source.ts';

const root = mkdtempSync(join(tmpdir(), 'areas-test-'));
after(() => { rmSync(root, { recursive: true, force: true }); });

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
let dirs = 0;

/** A bucket folder and a data folder. */
function folders(): { bucket: string; data: string } {
  dirs++;
  const bucket = join(root, `bucket-${String(dirs)}`);
  const data = join(root, `data-${String(dirs)}`);
  mkdirSync(join(bucket, 'timetables', 'areas'), { recursive: true });
  return { bucket, data };
}

/** Writes area files with these contents (by area id) and their catalogue into the bucket, as the gtfs service does. */
function publish(bucket: string, areas: Record<string, string>): ManifestAreas {
  const files: ManifestAreas['files'] = [];
  const entries = [];
  for (const [id, text] of Object.entries(areas)) {
    const json = JSON.stringify({ v: 1, area: { id }, text });
    const version = sha(Buffer.from(json)).slice(0, 16);
    const gz = gzipSync(json);
    const key = `timetables/areas/${id}/${version}.json.gz`;
    mkdirSync(join(bucket, 'timetables', 'areas', id), { recursive: true });
    writeFileSync(join(bucket, key), gz);
    files.push({ id, version, key, bytes: gz.length, sha256: sha(gz) });
    entries.push({ id, version, url: `/v1/public/areas/${id}/${version}.json`, bytes: gz.length });
  }
  const catalogue = Buffer.from(JSON.stringify({ v: 1, areas: entries, provider: null }));
  const key = `timetables/areas/catalogue-${sha(catalogue).slice(0, 16)}.json`;
  writeFileSync(join(bucket, key), catalogue);
  return { v: 1, catalogue: { key, bytes: catalogue.length, sha256: sha(catalogue) }, files };
}

function serve(o: { bucket: string; data: string; now?: () => number }): { files: AreaFiles; app: Hono } {
  const files = new AreaFiles({ source: new FsSource(o.bucket), dataDir: o.data, log: silentLogger, ...(o.now ? { now: o.now } : {}) });
  const app = new Hono();
  registerAreaRoutes(app, files);
  return { files, app };
}

interface CatalogueBody { areas: { id: string; version: string; url: string; bytes: number }[] }
const catalogueOf = (files: AreaFiles): CatalogueBody => JSON.parse(files.catalogue()?.json ?? '') as CatalogueBody;

describe('area files: sync and HTTP (server#173)', () => {
  it('503 before the first sync, also after opening an empty data folder', async () => {
    const { files, app } = serve(folders());
    await files.open();
    const r = await app.request('/v1/public/areas');
    assert.equal(r.status, 503);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.equal((await app.request('/v1/public/areas/jp-28/0123456789abcdef.json')).status, 503);
  });

  it('catalogue, gzipped file, 304, 404 and CORS', async () => {
    const f = folders();
    const { files, app } = serve(f);
    assert.equal(await files.sync(publish(f.bucket, { 'jp-28': 'hyogo', 'jp-16': 'toyama' })), true);
    const r = await app.request('/v1/public/areas', { headers: { Origin: 'https://example.org' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), CACHE_CATALOGUE);
    assert.equal(r.headers.get('access-control-allow-origin'), '*');
    const etag = r.headers.get('etag') ?? '';
    assert.match(etag, /^"[0-9a-f]{16}"$/);
    const cat = await r.json() as CatalogueBody;
    const area = cat.areas[0];
    assert.ok(area);
    assert.equal((await app.request('/v1/public/areas', { headers: { 'If-None-Match': etag } })).status, 304);
    const zipped = await app.request('/v1/public/areas', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(zipped.headers.get('content-encoding'), 'gzip');
    assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(await zipped.arrayBuffer())).toString('utf8')), cat);

    const res = await app.request(area.url, { headers: { 'Accept-Encoding': 'gzip, deflate' } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-encoding'), 'gzip');
    assert.equal(res.headers.get('cache-control'), CACHE_AREA_FILE);
    assert.equal(res.headers.get('etag'), `"${area.version}"`);
    const gz = Buffer.from(await res.arrayBuffer());
    assert.equal(gz.length, area.bytes);
    assert.equal((JSON.parse(gunzipSync(gz).toString('utf8')) as { area: { id: string } }).area.id, area.id);

    const plain = await app.request(area.url);
    assert.equal(plain.headers.get('content-encoding'), null);
    assert.equal((JSON.parse(await plain.text()) as { area: { id: string } }).area.id, area.id);
    assert.equal((await app.request(area.url, { headers: { 'If-None-Match': `"${area.version}"` } })).status, 304);

    const other = cat.areas.find((a) => a.id !== area.id);
    for (const path of [`/v1/public/areas/${area.id}/0123456789abcdef.json`, `/v1/public/areas/${other?.id ?? ''}/${area.version}.json`, '/v1/public/areas/x/y']) {
      const miss = await app.request(path);
      assert.equal(miss.status, 404, path);
      assert.equal(miss.headers.get('cache-control'), 'public, max-age=60, s-maxage=60');
    }
  });

  it('Accept-Encoding', () => {
    assert.equal(acceptsGzip('gzip, deflate, br'), true);
    assert.equal(acceptsGzip('br;q=1.0, gzip;q=0.5'), true);
    assert.equal(acceptsGzip('*'), true);
    assert.equal(acceptsGzip('gzip;q=0'), false);
    assert.equal(acceptsGzip('identity'), false);
    assert.equal(acceptsGzip(undefined), false);
  });

  it('HEAD, weak ETags; a broken or missing download keeps the current files', async () => {
    const f = folders();
    const { files, app } = serve(f);
    await files.sync(publish(f.bucket, { 'jp-28': 'one' }));
    const url = catalogueOf(files).areas[0]?.url ?? '';
    const head = await app.request(url, { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-encoding'), 'gzip');
    const etag = files.catalogue()?.etag ?? '';
    assert.equal((await app.request('/v1/public/areas', { headers: { 'If-None-Match': `W/${etag}` } })).status, 304);

    const changed = publish(f.bucket, { 'jp-28': 'two' });
    const file = changed.files[0];
    assert.ok(file);
    writeFileSync(join(f.bucket, file.key), 'not what the manifest says');
    assert.equal(await files.sync(changed), false);
    assert.equal(files.metrics.failures, 1);
    rmSync(join(f.bucket, file.key));
    assert.equal(await files.sync(changed), false);
    assert.equal(files.catalogue()?.etag, etag, 'the last catalogue keeps answering');
    assert.equal((await app.request(url)).status, 200);
    assert.equal(await files.sync(null), false, 'a manifest without area files changes nothing');
    assert.throws(() => parseManifestAreas({ v: 1, catalogue: changed.catalogue, files: [{ ...file, key: '../x' }] }), /bad timetable key/);
  });

  it('downloads only new files; a replaced file answers for KEEP_REPLACED_MS, then it is deleted', async () => {
    let now = 1_000_000;
    const f = folders();
    const { files, app } = serve({ ...f, now: () => now });
    await files.sync(publish(f.bucket, { 'jp-28': 'v1', 'jp-16': 'toyama' }));
    assert.equal(files.metrics.downloads, 2);
    const v1 = catalogueOf(files).areas.find((a) => a.id === 'jp-28')?.url ?? '';
    assert.equal(await files.sync(publish(f.bucket, { 'jp-28': 'v1', 'jp-16': 'toyama' })), false, 'same catalogue');
    for (const text of ['v2', 'v3', 'v4']) {
      now += 60_000;
      assert.equal(await files.sync(publish(f.bucket, { 'jp-28': text, 'jp-16': 'toyama' })), true);
    }
    assert.equal(files.metrics.downloads, 5, 'Toyama was not downloaded again');
    const v4 = catalogueOf(files).areas.find((a) => a.id === 'jp-28')?.url ?? '';
    assert.equal((await app.request(v1)).status, 200, 'three switches within minutes: still there (replaced at the first)');
    now += KEEP_REPLACED_MS - 2 * 60_000;
    assert.equal((await app.request(v1)).status, 200);
    now += 60_000;
    assert.equal((await app.request(v1)).status, 404, 'expired');
    assert.equal((await app.request(v4)).status, 200, 'the current one never expires');
    const v1Path = join(f.data, 'areas', `jp-28-${v1.split('/').at(-1)?.replace('.json', '') ?? ''}.json.gz`);
    assert.ok(existsSync(v1Path));
    await files.sync(publish(f.bucket, { 'jp-28': 'v4', 'jp-16': 'toyama', 'jp-01': 'hokkaido' }));
    assert.ok(!existsSync(v1Path), 'deleted at the next sync');
    assert.equal((await app.request(v4)).status, 200);
  });

  it('a restart serves the last files from the data folder, without the bucket', async () => {
    let now = 5_000_000;
    const f = folders();
    const first = serve({ ...f, now: () => now });
    await first.files.sync(publish(f.bucket, { 'jp-28': 'old' }));
    const old = catalogueOf(first.files).areas[0]?.url ?? '';
    await first.files.sync(publish(f.bucket, { 'jp-28': 'new' }));
    const current = catalogueOf(first.files).areas[0]?.url ?? '';

    rmSync(f.bucket, { recursive: true });
    const again = serve({ bucket: f.bucket, data: f.data, now: () => now });
    await again.files.open();
    assert.equal(again.files.catalogue()?.json, first.files.catalogue()?.json);
    assert.equal((await again.app.request(current)).status, 200);
    assert.equal((await again.app.request(old)).status, 200, 'a file from before the start counts as replaced at the start');
    now += KEEP_REPLACED_MS + 1;
    assert.equal((await again.app.request(old)).status, 404);
    assert.equal((await again.app.request(current)).status, 200);

    // A damaged file in the data folder: not served, the next sync downloads it again.
    const f2 = folders();
    const a = serve(f2);
    const m = publish(f2.bucket, { 'jp-16': 'x' });
    await a.files.sync(m);
    const local = join(f2.data, 'areas', `jp-16-${m.files[0]?.version ?? ''}.json.gz`);
    writeFileSync(local, 'broken');
    const b = serve(f2);
    await b.files.open();
    assert.equal(b.files.loaded, false);
    assert.equal(await b.files.sync(m), true);
    assert.equal((await b.app.request(`/v1/public/areas/jp-16/${m.files[0]?.version ?? ''}.json`)).status, 200);
  });

  it('files of a failed sync are deleted like replaced ones', async () => {
    let now = 9_000_000;
    const f = folders();
    const { files } = serve({ ...f, now: () => now });
    await files.sync(publish(f.bucket, { 'jp-28': 'a' }));
    const failed = publish(f.bucket, { 'jp-28': 'b' });
    rmSync(join(f.bucket, failed.catalogue.key));
    assert.equal(await files.sync(failed), false, 'the catalogue is missing');
    const leftover = join(f.data, 'areas', `jp-28-${failed.files[0]?.version ?? ''}.json.gz`);
    assert.ok(existsSync(leftover), 'downloaded before the failure');
    now += KEEP_REPLACED_MS + 1;
    await files.sync(publish(f.bucket, { 'jp-28': 'c' }));
    assert.ok(!existsSync(leftover), 'deleted once it was older than KEEP_REPLACED_MS');
  });

  it('synced by the timetable file from its manifest, also when the build is of another schema', async () => {
    const f = folders();
    const areas = new AreaFiles({ source: new FsSource(f.bucket), dataDir: f.data, log: silentLogger });
    const file = new TimetableFile({ source: new FsSource(f.bucket), dataDir: f.data, log: silentLogger, areas });
    await file.open();
    const manifest = {
      v: 1, schema: 99, build: '0123456789abcdef', file: 'timetables/builds/0123456789abcdef.sqlite', bytes: 1, sha256: 'a'.repeat(64),
      areas: publish(f.bucket, { 'jp-28': 'hyogo' }),
    };
    writeFileSync(join(f.bucket, MANIFEST_KEY), JSON.stringify(manifest));
    assert.equal(await file.sync(), false, 'the build is of another schema');
    assert.equal(areas.loaded, true);
    assert.equal(areas.metrics.areas, 1);
    // A manifest without area files (a gtfs service before server#173) changes nothing.
    writeFileSync(join(f.bucket, MANIFEST_KEY), JSON.stringify({ ...manifest, areas: undefined, build: 'fedcba9876543210' }));
    await file.sync();
    assert.equal(areas.metrics.areas, 1);
    assert.equal(areas.loaded, true);
    file.close();
  });
});
