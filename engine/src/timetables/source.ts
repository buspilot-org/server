/**
 * Where the engine reads the gtfs service's timetable files (server#173):
 * the bucket the service writes to (read-only access is enough), or a
 * folder with the same layout for development and tests.
 */
import { readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { AwsClient } from 'aws4fetch';

export interface TimetableSource {
  /** The object's bytes, or null if there is none. */
  get(key: string): Promise<Buffer | null>;
}

const KEY = /^timetables(\/[A-Za-z0-9._~-]+)+$/;

/** Only keys under timetables/, without . or .. parts: a manifest can't point anywhere else. */
export function checkKey(key: string): string {
  if (!KEY.test(key) || key.split('/').some((p) => p === '.' || p === '..')) throw new Error(`bad timetable key ${JSON.stringify(key)}`);
  return key;
}

export class FsSource implements TimetableSource {
  readonly #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
  }

  async get(key: string): Promise<Buffer | null> {
    const path = resolve(join(this.#root, checkKey(key)));
    if (!path.startsWith(this.#root + sep)) throw new Error('timetable key escapes the folder');
    try {
      return await readFile(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }
}

export interface S3SourceConfig {
  /** The account's S3 API address (from the environment, never in the repository). */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

/** Signed GETs (SigV4, path style) against an S3-compatible bucket. */
export class S3Source implements TimetableSource {
  readonly #client: AwsClient;
  readonly #base: string;
  readonly #fetch: typeof fetch;

  constructor(config: S3SourceConfig, fetchImpl: typeof fetch = fetch) {
    const url = new URL(config.endpoint);
    if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') throw new Error('S3 endpoint must use https');
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket)) throw new Error('bad bucket name');
    this.#client = new AwsClient({ accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey, service: 's3', region: config.region });
    this.#base = `${url.origin}${url.pathname.replace(/\/+$/, '')}/${config.bucket}`;
    this.#fetch = fetchImpl;
  }

  async get(key: string): Promise<Buffer | null> {
    const url = `${this.#base}/${checkKey(key).split('/').map(encodeURIComponent).join('/')}`;
    const res = await this.#fetch(await this.#client.sign(url, { method: 'GET', signal: AbortSignal.timeout(300_000) }));
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`timetable get ${key}: HTTP ${String(res.status)}`);
    }
    return Buffer.from(await res.arrayBuffer());
  }
}
