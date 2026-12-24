/**
 * Our own copy of every feed file we fetched (the repository's terms: fetch
 * on the server, keep a copy, never re-download for a re-import).
 *
 * Two backends with the same interface:
 * - `s3`: any S3-compatible bucket (Cloudflare R2 in production), configured
 *   by environment only: endpoint, bucket, access key id and secret.
 * - `fs`: a local folder, for development and tests.
 *
 * Keys are `<provider>/<organization_id>/<feed_id>/<file_uid>.zip`. Objects
 * are written once and never changed (a new file has a new uid).
 *
 * Timetable files (server#172, timetables.ts) are under `timetables/`: per
 * feed `timetables/feeds/<feed key>/<sha256 prefix>.sqlite`, merged builds
 * `timetables/builds/<build>-<sha256 prefix>.sqlite`, and `timetables/manifest.json`, the
 * only object there that is replaced.
 *
 * Our operators' own feeds (server#44, export/publish.ts) are
 * `<feed code>/gtfs.zip` in a bucket of their own, or without one under
 * `exports/` here; replaced with each build.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { AwsClient } from 'aws4fetch';

export interface PutOptions {
  /** Cache-Control the object is served with, for a bucket with a public address. */
  cacheControl?: string;
  /** Default two minutes. */
  timeoutMs?: number;
}

export interface Storage {
  /** Stores bytes under key; sha256 is the hex hash of body, checked by the backend. */
  put(key: string, body: Buffer, sha256: string, options?: PutOptions): Promise<void>;
  /** Stores the file at path under key without reading it into memory (large timetable files, server#160). */
  putFile(key: string, path: string, sha256: string): Promise<void>;
  /** The bytes, or null if there is no such object. */
  get(key: string): Promise<Buffer | null>;
  /** Writes the object to path without holding it in memory; its size and hash, or null if there is no such object. */
  getToFile(key: string, path: string): Promise<{ bytes: number; sha256: string } | null>;
  /** Removes an object; no error if there is none. */
  delete(key: string, timeoutMs?: number): Promise<void>;
}

/** The content type an object is stored with, by its extension. */
export function contentType(key: string): string {
  if (key.endsWith('.json')) return 'application/json';
  if (key.endsWith('.sqlite')) return 'application/vnd.sqlite3';
  // Area files (server#173): stored gzipped as they are served, no Content-Encoding.
  if (key.endsWith('.gz')) return 'application/gzip';
  return 'application/zip';
}

const KEY = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export function checkKey(key: string): string {
  if (!KEY.test(key) || key.split('/').some((p) => p === '.' || p === '..')) throw new Error(`bad storage key ${JSON.stringify(key)}`);
  return key;
}

export function sha256Hex(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

/** The hex hash of a file, read as a stream. */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/** Writes a stream to path, hashing it on the way. */
async function streamToFile(body: Readable, path: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      bytes += chunk.length;
      done(null, chunk);
    },
  });
  try {
    await pipeline(body, tap, createWriteStream(path));
  } catch (err) {
    await rm(path, { force: true }); // no partial file left behind
    throw err;
  }
  return { bytes, sha256: hash.digest('hex') };
}

export function feedKey(provider: string, organizationId: string, feedId: string, fileUid: string): string {
  for (const part of [provider, organizationId, feedId, fileUid]) {
    if (part.includes('/')) throw new Error(`bad storage key part ${JSON.stringify(part)}`);
  }
  return checkKey(`${provider}/${organizationId}/${feedId}/${fileUid}.zip`);
}

export class FsStorage implements Storage {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private path(key: string): string {
    const p = resolve(join(this.root, checkKey(key)));
    if (!p.startsWith(this.root + sep)) throw new Error('storage key escapes the root');
    return p;
  }

  async put(key: string, body: Buffer, sha256: string): Promise<void> {
    if (sha256Hex(body) !== sha256) throw new Error(`storage put ${key}: sha256 does not match`);
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.${String(process.pid)}.tmp`;
    await writeFile(tmp, body);
    await rename(tmp, p);
  }

  async putFile(key: string, path: string, sha256: string): Promise<void> {
    if ((await sha256File(path)) !== sha256) throw new Error(`storage put ${key}: sha256 does not match`);
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.${String(process.pid)}.tmp`;
    try {
      await copyFile(path, tmp);
      await rename(tmp, p);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.path(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async getToFile(key: string, path: string): Promise<{ bytes: number; sha256: string } | null> {
    try {
      return await streamToFile(createReadStream(this.path(key)), path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        await rm(path, { force: true });
        return null;
      }
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }
}

export interface S3Config {
  /** e.g. https://<account>.r2.cloudflarestorage.com (from the environment, never in the repository). */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** R2 uses "auto". */
  region: string;
}

/** Path-style S3 requests signed with SigV4 (aws4fetch). */
export class S3Storage implements Storage {
  private readonly client: AwsClient;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: S3Config, fetchImpl: typeof fetch = fetch) {
    const url = new URL(config.endpoint);
    if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
      throw new Error('S3 endpoint must use https');
    }
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket)) throw new Error('bad bucket name');
    this.client = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      service: 's3',
      region: config.region,
    });
    this.fetchImpl = fetchImpl;
    // Keep a path in the endpoint (some S3-compatible servers live under one).
    this.base = `${url.origin}${url.pathname.replace(/\/+$/, '')}/${config.bucket}`;
  }

  private async send(url: string, init: RequestInit, timeoutMs = 120_000): Promise<Response> {
    return this.fetchImpl(await this.client.sign(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }));
  }

  private url(key: string): string {
    return `${this.base}/${checkKey(key).split('/').map(encodeURIComponent).join('/')}`;
  }

  async put(key: string, body: Buffer, sha256: string, options: PutOptions = {}): Promise<void> {
    const headers: Record<string, string> = { 'content-type': contentType(key), 'x-amz-content-sha256': sha256 };
    if (options.cacheControl !== undefined) headers['cache-control'] = options.cacheControl;
    const res = await this.send(this.url(key), { method: 'PUT', body, headers }, options.timeoutMs);
    if (!res.ok) throw new Error(`storage put ${key}: HTTP ${res.status}`);
    await res.body?.cancel();
  }

  /**
   * One PUT streamed from disk: a file-backed Blob has a known length, so it
   * is sent with Content-Length (S3 and R2 take up to 5 GB in one PUT), and
   * the hash in the header means the body is never read for signing.
   */
  async putFile(key: string, path: string, sha256: string): Promise<void> {
    const size = (await stat(path)).size;
    const body = await openAsBlob(path, { type: contentType(key) });
    const res = await this.send(this.url(key), {
      method: 'PUT',
      body,
      headers: { 'content-type': contentType(key), 'content-length': String(size), 'x-amz-content-sha256': sha256 },
    }, 120_000 + Math.ceil(size / 1_000_000) * 1_000); // two minutes, plus a second a MB
    if (!res.ok) throw new Error(`storage put ${key}: HTTP ${res.status}`);
    await res.body?.cancel();
  }

  async getToFile(key: string, path: string): Promise<{ bytes: number; sha256: string } | null> {
    // Feed files are small, a merged build is not: ten minutes for the whole body.
    const res = await this.send(this.url(key), { method: 'GET' }, 600_000);
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok || !res.body) throw new Error(`storage get ${key}: HTTP ${res.status}`);
    return streamToFile(Readable.fromWeb(res.body as WebReadableStream<Uint8Array>), path);
  }

  async get(key: string): Promise<Buffer | null> {
    const res = await this.send(this.url(key), { method: 'GET' });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) throw new Error(`storage get ${key}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async delete(key: string, timeoutMs?: number): Promise<void> {
    const res = await this.send(this.url(key), { method: 'DELETE' }, timeoutMs);
    await res.body?.cancel();
    if (!res.ok && res.status !== 404) throw new Error(`storage delete ${key}: HTTP ${res.status}`);
  }
}
