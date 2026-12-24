/**
 * The second source: the Public Transportation Open Data Center (ODPT,
 * server#161). Only the feeds listed in sources.json (`odpt.feeds`) are
 * fetched, from api-public.odpt.org, which needs no key.
 *
 * ODPT has no API for its catalogue (ckan.odpt.org): its API addresses lead
 * to the HTML pages. So, per feed and run:
 * - a dated feed (`<path>?date=YYYYMMDD`): one catalogue page, whose
 *   resources are the files by date ("…-20261201"). The newest date up to
 *   today (Japan time) is the current file, the first later one the next.
 *   The date is the file uid.
 * - a fixed file: one request for its redirect and a HEAD on the stored file
 *   it leads to; the file's MD5 (or ETag) is the uid.
 * Then a download only for a uid we don't have, as for gtfs-data.jp.
 */
import type { BaseDeps, CheckSummary, WantedFile } from './check.ts';
import { fetchVersions, settle } from './check.ts';
import type { OdptFeed } from './config.ts';
import { ODPT_LICENCES } from './config.ts';
import type { RepoFile } from './gtfsdatajp.ts';
import { RepoError, readLimited, userAgent } from './gtfsdatajp.ts';
import { errorMessage } from './log.ts';
import { todayJst } from './versions.ts';

export const PROVIDER = 'odpt';
export const fileBase = 'https://api-public.odpt.org/api/v4/files';
export const catalogueBase = 'https://ckan.odpt.org';
/** Where the file server's redirects may lead (its storage, 2026-12); anything else is refused. */
export const fileHosts: readonly string[] = ['dataodpt.blob.core.windows.net'];

export interface OdptOptions {
  fetch?: typeof fetch;
  /** Hosts a file redirect may lead to (default fileHosts; tests only). */
  fileHosts?: readonly string[];
  pauseMs?: number;
  maxDownloadBytes?: number;
  timeoutMs?: number;
}

const DATE = /^\d{8}$/;
const UID = /^[A-Za-z0-9-]{1,64}$/;

export class OdptClient {
  private readonly fetchImpl: typeof fetch;
  private readonly pauseMs: number;
  private readonly maxDownloadBytes: number;
  private readonly timeoutMs: number;
  private readonly hosts: readonly string[];
  private last = 0;

  constructor(options: OdptOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.pauseMs = options.pauseMs ?? 2000;
    this.maxDownloadBytes = options.maxDownloadBytes ?? 50 * 1024 * 1024;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.hosts = options.fileHosts ?? fileHosts;
  }

  /** The stored file a file-server address redirects to: https, on an expected host. */
  private async target(url: string, what: string): Promise<string> {
    const res = await this.request(url, { redirect: 'manual' });
    await res.body?.cancel();
    if (res.status === 404) throw new RepoError('not-found', `${what}: not found`);
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) throw new RepoError('http', `${what}: HTTP ${res.status}, no redirect`);
    const target = new URL(location, url);
    if (target.protocol !== 'https:' || !this.hosts.includes(target.hostname)) throw new RepoError('bad-url', `${what}: redirect to an unexpected host`);
    return target.toString();
  }

  /** One request at a time, at least pauseMs apart. */
  private async request(url: string, init: Omit<RequestInit, 'headers'> = {}): Promise<Response> {
    const wait = this.last + this.pauseMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await this.fetchImpl(url, { ...init, headers: { 'user-agent': userAgent }, signal: AbortSignal.timeout(this.timeoutMs) });
    } finally {
      this.last = Date.now();
    }
  }

  /** The address of a feed's file (of that date, for a dated feed). */
  fileUrl(feed: Pick<OdptFeed, 'path'>, date?: string): string {
    const url = `${fileBase}/${feed.path}`;
    if (date === undefined) return url;
    if (!DATE.test(date)) throw new RepoError('bad-date', `bad date ${date}`);
    return `${url}?date=${date}`;
  }

  /** The dates of a dated feed's files, from its catalogue page (oldest first). */
  async catalogueDates(dataset: string): Promise<string[]> {
    const res = await this.request(`${catalogueBase}/dataset/${encodeURIComponent(dataset)}`);
    if (!res.ok) {
      await res.body?.cancel();
      throw new RepoError(res.status === 404 ? 'not-found' : 'http', `catalogue ${dataset}: HTTP ${res.status}`);
    }
    return resourceDates(await res.text());
  }

  /** The version of a fixed file: its MD5 (else ETag) and last change, without downloading it. */
  async fixedFileVersion(feed: Pick<OdptFeed, 'path'>): Promise<{ uid: string; lastModified: string | null }> {
    const target = await this.target(this.fileUrl(feed), feed.path);
    const head = await this.request(target, { method: 'HEAD', redirect: 'error' });
    await head.body?.cancel();
    if (!head.ok) throw new RepoError('http', `${feed.path}: file HTTP ${head.status}`);
    const uid = versionUid(head.headers.get('content-md5'), head.headers.get('etag'));
    if (!uid) throw new RepoError('no-version', `${feed.path}: the file has no MD5 or ETag`);
    const modified = head.headers.get('last-modified');
    const at = modified ? new Date(modified) : null;
    return { uid, lastModified: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null };
  }

  /** Downloads a feed file (through its redirect, checked), at most maxDownloadBytes. */
  async download(url: string): Promise<Buffer> {
    if (new URL(url).origin !== new URL(fileBase).origin) throw new RepoError('bad-url', 'downloads only from the ODPT file server');
    const target = await this.target(url, 'download');
    return readLimited(await this.request(target, { redirect: 'error' }), this.maxDownloadBytes);
  }
}

/**
 * The dates of the GTFS files a catalogue page lists: resource titles end in
 * "-YYYYMMDD" (also before " / " and an English title). Live data (GTFS-RT)
 * is left out. A page without any resource is an error (the page changed).
 */
export function resourceDates(html: string): string[] {
  const items = html.split('<li class="resource-item"').slice(1);
  if (items.length === 0) throw new RepoError('bad-response', 'catalogue page lists no resources');
  const dates = new Set<string>();
  for (const item of items) {
    const title = /\btitle="([^"]*)"/.exec(item)?.[1] ?? '';
    const format = (/\bdata-format="([^"]*)"/.exec(item)?.[1] ?? '').toLowerCase();
    // e.g. "gtfs/gtfs-jp"; live data is "gtfs-rt" or "protocol buffers".
    if (!format.includes('gtfs') || /gtfs-?rt|realtime|protocol/.test(format)) continue;
    const date = /-(\d{8})(?:\s|$)/.exec(title)?.[1];
    if (date && validDate(date)) dates.add(date);
  }
  return [...dates].sort();
}

function validDate(d: string): boolean {
  const y = Number(d.slice(0, 4)), m = Number(d.slice(4, 6)), day = Number(d.slice(6, 8));
  const t = new Date(Date.UTC(y, m - 1, day));
  return y >= 2000 && t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === day;
}

/** A file uid from Content-MD5 (base64 → hex) or else the ETag (its letters and digits). */
export function versionUid(contentMd5: string | null, etag: string | null): string | null {
  if (contentMd5) {
    const hex = Buffer.from(contentMd5, 'base64').toString('hex');
    if (hex.length === 32) return `md5-${hex}`;
  }
  const tag = etag?.replace(/^W\//, '').replace(/[^A-Za-z0-9]/g, '');
  return tag && UID.test(`etag-${tag}`) ? `etag-${tag}` : null;
}

/** The current file (newest up to today) and the next (first after today) of a dated feed. */
export function pickDates(dates: readonly string[], today: string): { current: string | null; next: string | null } {
  const t = today.replaceAll('-', '');
  let current: string | null = null;
  let next: string | null = null;
  for (const d of dates) {
    if (d <= t) current = d;
    else if (next === null) next = d;
  }
  return { current, next };
}

/** A date YYYYMMDD as the start of that day in Japan (ISO 8601). */
function jstDay(d: string): string {
  return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T00:00:00+09:00`;
}

/** The source row's details for an ODPT feed, as gtfs-data.jp's file listing gives them (the file fields aren't stored). */
export function odptRepoFile(f: OdptFeed, url: string): RepoFile {
  return {
    organizationId: f.organization_id,
    organizationName: f.organization_name,
    organizationUrl: null,
    feedId: f.dataset,
    feedName: f.feed_name,
    prefId: f.pref_id,
    licenceId: f.licence,
    licenceUrl: ODPT_LICENCES[f.licence].url,
    access: ODPT_LICENCES[f.licence].access,
    feedPageUrl: `${catalogueBase}/dataset/${f.dataset}`,
    fileUid: '',
    fromDate: null,
    toDate: null,
    fileUrl: url,
    lastUpdatedAt: null,
    publishedAt: null,
  };
}

export interface OdptDeps extends BaseDeps {
  odpt: Pick<OdptClient, 'catalogueDates' | 'fixedFileVersion' | 'fileUrl' | 'download'>;
  now?: () => Date;
}

/** The files an ODPT feed offers today. */
async function wantedFiles(deps: OdptDeps, f: OdptFeed): Promise<WantedFile[]> {
  if (!f.dated) {
    const v = await deps.odpt.fixedFileVersion(f);
    return [{ uid: v.uid, rid: 'current', url: deps.odpt.fileUrl(f), publishedAt: null, lastUpdatedAt: v.lastModified }];
  }
  const dates = await deps.odpt.catalogueDates(f.dataset);
  if (dates.length === 0) throw new RepoError('no-files', 'the catalogue lists no dated GTFS file');
  const { current, next } = pickDates(dates, todayJst(deps.now?.()));
  const out: WantedFile[] = [];
  if (current) out.push({ uid: current, rid: 'current', url: deps.odpt.fileUrl(f, current), publishedAt: jstDay(current), lastUpdatedAt: null });
  if (next) out.push({ uid: next, rid: 'next', url: deps.odpt.fileUrl(f, next), publishedAt: jstDay(next), lastUpdatedAt: null });
  return out;
}

/**
 * Checks the ODPT feeds of sources.json. A feed taken off the list is marked
 * gone (left out of the next timetable build), as a feed gtfs-data.jp stops
 * listing.
 */
export async function runOdptCheck(deps: OdptDeps, feeds: readonly OdptFeed[], summary: CheckSummary, only?: { prefId?: number; feed?: string }): Promise<void> {
  const { store, log } = deps;
  const settled = new Set<string>();
  for (const f of feeds) {
    const name = `${f.organization_id}/${f.dataset}`;
    if (only?.feed !== undefined && only.feed !== name) continue;
    if (only?.prefId !== undefined && only.prefId !== f.pref_id) continue;
    deps.lock?.signal.throwIfAborted();
    summary.feeds++;
    // Everything the row needs is in sources.json: written first, so a failed check is recorded on it.
    const source = await store.upsertSource(PROVIDER, odptRepoFile(f, deps.odpt.fileUrl(f)), undefined, null);
    try {
      const wanted = await wantedFiles(deps, f);
      const known = await store.knownVersions(source.id);
      await fetchVersions(deps, (url) => deps.odpt.download(url), PROVIDER, source, name, known, wanted, summary);
      await store.markChecked(source.id, null);
      await settle(deps, source.id, name, new Set(wanted.map((w) => w.uid)), settled);
    } catch (err) {
      summary.failed++;
      log.warn('feed check failed', { feed: name, error: errorMessage(err) });
      await store.markChecked(source.id, errorMessage(err));
      // A next timetable due today is switched in even when ODPT can't be reached.
      await settle(deps, source.id, name, null, settled);
    }
  }
  if (only?.feed !== undefined) return;
  deps.lock?.signal.throwIfAborted();
  if (only?.prefId === undefined) {
    const all = Array.from({ length: 47 }, (_, i) => i + 1);
    const gone = await store.markGone(PROVIDER, all, feeds.map((f) => ({ organizationId: f.organization_id, feedId: f.dataset })));
    for (const g of gone) log.warn('feed no longer listed', { feed: g.key });
    summary.gone.push(...gone.map((g) => g.key));
  }
  // As runCheck: feeds not reached today still switch to a next timetable that is due.
  for (const p of await store.pendingSources(PROVIDER)) {
    deps.lock?.signal.throwIfAborted();
    await settle(deps, p.id, p.key, null, settled);
  }
}
