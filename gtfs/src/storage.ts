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
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { AwsClient } from 'aws4fetch';

export interface Storage {
  /** Stores bytes under key; sha256 is the hex hash of body, checked by the backend. */
  put(key: string, body: Buffer, sha256: string): Promise<void>;
  /** The bytes, or null if there is no such object. */
  get(key: string): Promise<Buffer | null>;
}

const KEY = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export function checkKey(key: string): string {
  if (!KEY.test(key) || key.split('/').some((p) => p === '.' || p === '..')) throw new Error(`bad storage key ${JSON.stringify(key)}`);
  return key;
}

export function sha256Hex(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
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

  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.path(key));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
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

  private async send(url: string, init: RequestInit): Promise<Response> {
    return this.fetchImpl(await this.client.sign(url, { ...init, signal: AbortSignal.timeout(120_000) }));
  }

  private url(key: string): string {
    return `${this.base}/${checkKey(key).split('/').map(encodeURIComponent).join('/')}`;
  }

  async put(key: string, body: Buffer, sha256: string): Promise<void> {
    const res = await this.send(this.url(key), {
      method: 'PUT',
      body,
      headers: { 'content-type': 'application/zip', 'x-amz-content-sha256': sha256 },
    });
    if (!res.ok) throw new Error(`storage put ${key}: HTTP ${res.status}`);
    await res.body?.cancel();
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
}
