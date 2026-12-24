/**
 * Where the engine reads the gtfs service's timetable files (server#173):
 * the bucket the service writes to (read-only access is enough), or a
 * folder with the same layout for development and tests.
 */
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { AwsClient } from 'aws4fetch';

/** What a download wrote: its size and sha256 (hex), worked out while streaming. */
export interface Written {
  bytes: number;
  sha256: string;
}

export interface TimetableSource {
  /** A small object's bytes (the manifest, a catalogue), or null if there is none. Fails once it is larger than maxBytes. */
  get(key: string, maxBytes?: number): Promise<Buffer | null>;
  /**
   * Streams an object into `path` (never held in memory whole), or null if
   * there is none. Stops and fails once it is larger than maxBytes, the size
   * the manifest names; the caller removes the partial file.
   */
  download(key: string, path: string, maxBytes: number): Promise<Written | null>;
}

function tooLarge(what: string, maxBytes: number): Error {
  return new Error(`${what}: larger than the ${String(maxBytes)} bytes the manifest names: stopped`);
}

/** Streams `from` into `path`, counting and hashing on the way; stops before writing more than maxBytes. */
export async function streamTo(from: Readable, path: string, maxBytes: number, what = 'download'): Promise<Written> {
  const hash = createHash('sha256');
  let bytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        done(tooLarge(what, maxBytes));
        return;
      }
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(from, tap, createWriteStream(path));
  return { bytes, sha256: hash.digest('hex') };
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

  #path(key: string): string {
    const path = resolve(join(this.#root, checkKey(key)));
    if (!path.startsWith(this.#root + sep)) throw new Error('timetable key escapes the folder');
    return path;
  }

  async get(key: string, maxBytes = Infinity): Promise<Buffer | null> {
    const path = this.#path(key);
    try {
      if ((await stat(path)).size > maxBytes) throw tooLarge(key, maxBytes);
      return await readFile(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async download(key: string, path: string, maxBytes: number): Promise<Written | null> {
    const from = this.#path(key);
    try {
      await stat(from);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    return streamTo(createReadStream(from), path, maxBytes, key);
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

  /** The response for `key`, or null on 404. */
  async #fetchKey(key: string): Promise<Response | null> {
    const url = `${this.#base}/${checkKey(key).split('/').map(encodeURIComponent).join('/')}`;
    const res = await this.#fetch(await this.#client.sign(url, { method: 'GET', signal: AbortSignal.timeout(300_000) }));
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel();
      throw new Error(`timetable get ${key}: HTTP ${String(res.status)}`);
    }
    return res;
  }

  async get(key: string, maxBytes = Infinity): Promise<Buffer | null> {
    const res = await this.#fetchKey(key);
    if (!res?.body) return null;
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    // Leaving the loop early cancels the response.
    for await (const chunk of res.body as WebReadableStream<Uint8Array>) {
      bytes += chunk.length;
      if (bytes > maxBytes) throw tooLarge(key, maxBytes);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  async download(key: string, path: string, maxBytes: number): Promise<Written | null> {
    const res = await this.#fetchKey(key);
    if (!res?.body) return null;
    return streamTo(Readable.fromWeb(res.body as WebReadableStream<Uint8Array>), path, maxBytes, key);
  }
}
