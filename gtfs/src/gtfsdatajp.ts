/**
 * Client for the GTFS data repository (gtfs-data.jp) API, v2 (beta).
 *
 * Its terms of use: fetching means agreeing to them; no disturbing the
 * servers. So: server side only, at most daily, one request at a time with a
 * pause, a plain User-Agent, and a zip is downloaded only when its file uid
 * changed (we keep our own copy).
 *
 * Used:
 * - GET /v2/files?pref=<n>: the current file of every feed in a prefecture,
 *   with licence and attribution data.
 * - GET /v2/feeds: all feeds with their GTFS-RT addresses and whether they
 *   are discontinued.
 * - HEAD …/files/feed.zip?rid=current|next: answers with a redirect to the
 *   file, whose path contains the file uid. `next` is the coming timetable
 *   when the publisher uploaded one ahead of time, otherwise the current file.
 *   The path format is not documented: when no uid can be read, the caller
 *   downloads and compares the hash instead.
 */

import type { FeedAccess } from './access.ts';

export const apiBase = 'https://api.gtfs-data.jp/v2';
/** Where the API's redirects to a file may lead (its storage, 2026-12); anything else is refused. */
export const fileHosts: readonly string[] = ['prodgtfsdatareposharedinfrasta-filebucketcdfcd6de-1qqhtsxlwh6la.s3.amazonaws.com'];
export const userAgent = 'Buspilot gtfs import (+https://buspilot.org)';

export interface RepoFile {
  organizationId: string;
  organizationName: string;
  organizationUrl: string | null;
  feedId: string;
  feedName: string;
  prefId: number;
  licenceId: string | null;
  licenceUrl: string | null;
  /** Who gets the timetable in bulk (server#217): open for this repository's feeds. */
  access: FeedAccess;
  feedPageUrl: string | null;
  fileUid: string;
  fromDate: string | null;
  toDate: string | null;
  fileUrl: string;
  lastUpdatedAt: string | null;
  publishedAt: string | null;
}

export interface RepoFeed {
  organizationId: string;
  feedId: string;
  prefId: number;
  discontinued: boolean;
  realtime: { vehicle_position_url?: string; trip_update_url?: string; alert_url?: string; update_interval?: number };
}

export interface ClientOptions {
  fetch?: typeof fetch;
  /** API root; only tests point it elsewhere. */
  apiBase?: string;
  /** Pause between two requests (ms). */
  pauseMs?: number;
  /** Largest zip downloaded (bytes). */
  maxDownloadBytes?: number;
  timeoutMs?: number;
}

const ID = /^[A-Za-z0-9_.-]{1,100}$/;
const UID = /^[A-Za-z0-9-]{1,64}$/;

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}

function httpsUrl(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch {
    return null;
  }
}

export class RepoError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = 'RepoError';
  }
}

export class GtfsDataJp {
  private readonly fetchImpl: typeof fetch;
  private readonly pauseMs: number;
  private readonly maxDownloadBytes: number;
  private readonly timeoutMs: number;
  private readonly base: string;
  private last = 0;

  constructor(options: ClientOptions = {}) {
    this.base = (options.apiBase ?? apiBase).replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? fetch;
    this.pauseMs = options.pauseMs ?? 2000;
    this.maxDownloadBytes = options.maxDownloadBytes ?? 50 * 1024 * 1024;
    this.timeoutMs = options.timeoutMs ?? 120_000;
  }

  /** One request at a time, at least pauseMs apart. */
  private async request(url: string, init: Omit<RequestInit, 'headers'> = {}, headers: Record<string, string> = {}): Promise<Response> {
    const wait = this.last + this.pauseMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await this.fetchImpl(url, {
        ...init,
        headers: { 'user-agent': userAgent, accept: 'application/json, application/zip;q=0.9', ...headers },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } finally {
      this.last = Date.now();
    }
  }

  private async json(path: string): Promise<unknown[]> {
    const res = await this.request(`${this.base}${path}`);
    if (!res.ok) throw new RepoError('http', `${path}: HTTP ${res.status}`);
    const data = (await res.json()) as { code?: unknown; body?: unknown };
    if (data.code !== 200 || !Array.isArray(data.body)) throw new RepoError('bad-response', `${path}: unexpected response`);
    return data.body as unknown[];
  }

  async listFiles(prefId: number): Promise<RepoFile[]> {
    const body = await this.json(`/files?pref=${String(prefId)}`);
    const out: RepoFile[] = [];
    for (const raw of body) {
      const f = raw as Record<string, unknown>;
      const organizationId = str(f.organization_id);
      const feedId = str(f.feed_id);
      const fileUid = str(f.file_uid);
      const fileUrl = httpsUrl(f.file_url);
      if (!organizationId || !feedId || !fileUid || !fileUrl || !ID.test(organizationId) || !ID.test(feedId) || !UID.test(fileUid)) continue;
      out.push({
        organizationId,
        organizationName: str(f.organization_name) ?? organizationId,
        organizationUrl: httpsUrl(f.organization_web_url),
        feedId,
        feedName: str(f.feed_name) ?? feedId,
        prefId: typeof f.feed_pref_id === 'number' ? f.feed_pref_id : prefId,
        licenceId: str(f.feed_license_id),
        licenceUrl: httpsUrl(f.feed_license_url),
        access: 'open',
        feedPageUrl: httpsUrl(f.feed_page_url),
        fileUid,
        fromDate: str(f.file_from_date),
        toDate: str(f.file_to_date),
        fileUrl,
        lastUpdatedAt: str(f.file_last_updated_at),
        publishedAt: str(f.file_published_at),
      });
    }
    return out;
  }

  async listFeeds(): Promise<RepoFeed[]> {
    const body = await this.json('/feeds');
    const out: RepoFeed[] = [];
    for (const raw of body) {
      const f = raw as Record<string, unknown>;
      const organizationId = str(f.organization_id);
      const feedId = str(f.feed_id);
      if (!organizationId || !feedId || !ID.test(organizationId) || !ID.test(feedId)) continue;
      const rt = (f.real_time ?? {}) as Record<string, unknown>;
      const realtime: RepoFeed['realtime'] = {};
      const vp = httpsUrl(rt.vehicle_position_url);
      const tu = httpsUrl(rt.trip_update_url);
      const al = httpsUrl(rt.alert_url);
      if (vp) realtime.vehicle_position_url = vp;
      if (tu) realtime.trip_update_url = tu;
      if (al) realtime.alert_url = al;
      if (typeof rt.update_interval === 'number' && rt.update_interval > 0) realtime.update_interval = rt.update_interval;
      out.push({
        organizationId,
        feedId,
        prefId: typeof f.feed_pref_id === 'number' ? f.feed_pref_id : 0,
        discontinued: f.feed_is_discontinued === true,
        realtime,
      });
    }
    return out;
  }

  /** The fixed address of a feed's current or next file. */
  fileAddress(organizationId: string, feedId: string, rid: 'current' | 'next'): string {
    if (!ID.test(organizationId) || !ID.test(feedId)) throw new RepoError('bad-id', 'bad organisation or feed id');
    return `${this.base}/organizations/${organizationId}/feeds/${feedId}/files/feed.zip?rid=${rid}`;
  }

  /**
   * The file uid behind `rid`, read from the redirect without downloading.
   * Null when the redirect has no recognisable uid (then compare hashes).
   */
  async resolveUid(organizationId: string, feedId: string, rid: 'current' | 'next'): Promise<string | null> {
    const res = await this.request(this.fileAddress(organizationId, feedId, rid), { method: 'HEAD', redirect: 'manual' });
    await res.body?.cancel();
    if (res.status === 404) throw new RepoError('not-found', `${organizationId}/${feedId} ${rid}: not found`);
    if (res.status < 300 || res.status >= 400) return null;
    const location = res.headers.get('location');
    if (!location) return null;
    try {
      const parts = new URL(location).pathname.split('/');
      // …/<organization_id>/<feed_id>/<file uid>/feed.zip
      const i = parts.lastIndexOf('feed.zip');
      const uid = i >= 3 && parts[i - 2] === feedId && parts[i - 3] === organizationId ? parts[i - 1] : undefined;
      return uid && UID.test(uid) ? uid : null;
    } catch {
      return null;
    }
  }

  /**
   * Downloads a feed file, at most maxDownloadBytes. The API answers with a
   * redirect to its storage, which is followed once: over https to one of
   * fileHosts, or on the API's own origin.
   */
  async download(url: string): Promise<Buffer> {
    const origin = new URL(this.base).origin;
    if (new URL(url).origin !== origin) throw new RepoError('bad-url', 'downloads only from the repository API');
    const res = await this.request(url, { redirect: 'manual' });
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) return readLimited(res, this.maxDownloadBytes);
    await res.body?.cancel();
    const target = URL.parse(location, url);
    if (!target) throw new RepoError('bad-url', 'download: redirect to an unreadable address');
    if (target.origin !== origin && !(target.protocol === 'https:' && target.port === '' && fileHosts.includes(target.hostname))) {
      throw new RepoError('bad-url', `download: redirect to an unexpected host (${target.protocol}//${target.host}); if the repository moved its files, add it to fileHosts`);
    }
    // Not followed again: a second redirect fails as "HTTP 302".
    return readLimited(await this.request(target.toString(), { redirect: 'manual' }), this.maxDownloadBytes);
  }
}

/** A download's body, at most maxBytes (by the declared length and as read). */
export async function readLimited(res: Response, maxBytes: number): Promise<Buffer> {
  if (!res.ok || !res.body) throw new RepoError('http', `download: HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > maxBytes) {
    await res.body.cancel();
    throw new RepoError('too-large', `download is ${declared} bytes, limit ${maxBytes}`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += (chunk as Uint8Array).length;
    if (size > maxBytes) throw new RepoError('too-large', `download exceeds ${maxBytes} bytes`);
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}
