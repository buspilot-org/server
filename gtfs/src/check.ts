/**
 * The daily check (part 1 of the import, server#46): for every feed of the
 * configured prefectures, find out whether its current or next file changed,
 * fetch a changed file once, keep our copy, guard and validate it, and record
 * the version. Applying versions to the schedule tables is part 2.
 *
 * Requests to the repository, per run: one /feeds, one /files per prefecture,
 * one HEAD per feed for `next`, and a download only for a file uid we don't
 * have yet. The current file's uid comes from /files, so it needs no request.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SourceList } from './config.ts';
import type { SourceRow, SourceStore, VersionWrite } from './db.ts';
import { FeedError, openFeed } from './feed.ts';
import type { GtfsDataJp, RepoFeed, RepoFile } from './gtfsdatajp.ts';
import type { Logger } from './log.ts';
import { errorMessage } from './log.ts';
import { feedPeriod } from './period.ts';
import type { Storage } from './storage.ts';
import { feedKey, sha256Hex } from './storage.ts';
import type { ToolConfig, ToolResult } from './validate.ts';
import { runGtfsJpKit, runMobilityData } from './validate.ts';

export interface CheckDeps {
  repo: Pick<GtfsDataJp, 'listFiles' | 'listFeeds' | 'resolveUid' | 'download' | 'fileAddress'>;
  store: SourceStore;
  storage: Storage;
  tools: ToolConfig;
  log: Logger;
  /** Runs the validators; replaced in tests. */
  validate?: (zipPath: string, tools: ToolConfig) => Promise<ToolResult[]>;
}

export interface CheckSummary {
  feeds: number;
  excluded: number;
  fetched: number;
  rejected: number;
  failed: number;
  gone: string[];
}

export async function runValidators(zipPath: string, tools: ToolConfig): Promise<ToolResult[]> {
  // One after the other: each may use the whole memory limit.
  return [await runGtfsJpKit(zipPath, tools), await runMobilityData(zipPath, tools)];
}

/** Guards, our copy, validation → the version row (not yet applied). */
export async function receiveFile(
  deps: CheckDeps,
  provider: string,
  source: SourceRow,
  file: { uid: string; rid: 'current' | 'next'; publishedAt: string | null; lastUpdatedAt: string | null },
  zip: Buffer,
): Promise<VersionWrite> {
  const sha256 = sha256Hex(zip);
  const base: VersionWrite = {
    sourceId: source.id,
    fileUid: file.uid,
    rid: file.rid,
    status: 'rejected',
    storageKey: null,
    sizeBytes: zip.length,
    sha256,
    feedVersion: null,
    startsOn: null,
    endsOn: null,
    publishedAt: file.publishedAt,
    lastUpdatedAt: file.lastUpdatedAt,
    validation: { guard: [], tools: [], notes: [] },
  };
  let feed;
  try {
    feed = openFeed(zip);
  } catch (err) {
    if (!(err instanceof FeedError)) throw err;
    base.validation.guard.push({ tool: 'guard', code: err.code, severity: 'error', count: 1, sample: err.message.slice(0, 300) });
    return base;
  }
  const key = feedKey(provider, source.organizationId, source.feedId, file.uid);
  await deps.storage.put(key, zip, sha256);
  const period = feedPeriod(feed);
  const dir = await mkdtemp(join(tmpdir(), 'gtfs-feed-'));
  let tools: ToolResult[];
  try {
    const path = join(dir, 'feed.zip');
    await writeFile(path, zip);
    tools = await (deps.validate ?? runValidators)(path, deps.tools);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  return {
    ...base,
    status: 'received',
    storageKey: key,
    feedVersion: period.feedVersion,
    startsOn: period.startsOn,
    endsOn: period.endsOn,
    validation: { guard: [], tools, notes: feed.notes },
  };
}

async function checkFeed(deps: CheckDeps, sources: SourceList, file: RepoFile, feed: RepoFeed | undefined, summary: CheckSummary): Promise<void> {
  const { store, repo, log } = deps;
  const excluded = sources.exclude.find((e) => e.organization_id === file.organizationId && e.feed_id === file.feedId);
  const source = await store.upsertSource(sources.provider, file, feed, excluded?.reason ?? null);
  const name = `${file.organizationId}/${file.feedId}`;
  if (excluded) {
    summary.excluded++;
    log.info('feed excluded', { feed: name });
    return;
  }
  try {
    const known = await store.knownVersions(source.id);
    const wanted: { uid: string | null; rid: 'current' | 'next'; url: string }[] = [
      { uid: file.fileUid, rid: 'current', url: file.fileUrl },
    ];
    const nextUid = await repo.resolveUid(file.organizationId, file.feedId, 'next');
    if (nextUid !== file.fileUid) wanted.push({ uid: nextUid, rid: 'next', url: repo.fileAddress(file.organizationId, file.feedId, 'next') });
    for (const w of wanted) {
      if (w.uid !== null && known.has(w.uid)) continue;
      const zip = await repo.download(w.url);
      const sha = sha256Hex(zip);
      // No uid from the redirect: the file is new only if its content is.
      const uid = w.uid ?? `sha-${sha.slice(0, 40)}`;
      if (known.has(uid) || [...known.values()].some((k) => k.sha256 === sha)) continue;
      const version = await receiveFile(deps, sources.provider, source, {
        uid,
        rid: w.rid,
        publishedAt: w.rid === 'current' ? file.publishedAt : null,
        lastUpdatedAt: w.rid === 'current' ? file.lastUpdatedAt : null,
      }, zip);
      await store.insertVersion(version);
      known.set(uid, { sha256: sha, status: version.status });
      summary.fetched++;
      if (version.status === 'rejected') summary.rejected++;
      const failedTools = version.validation.tools.filter((t) => t.status === 'failed').map((t) => t.tool);
      log.info('feed file received', {
        feed: name, rid: w.rid, uid, status: version.status, bytes: zip.length,
        starts_on: version.startsOn, failed_tools: failedTools.join(',') || undefined,
      });
    }
    await store.markChecked(source.id, null);
  } catch (err) {
    summary.failed++;
    log.warn('feed check failed', { feed: name, error: errorMessage(err) });
    await store.markChecked(source.id, errorMessage(err));
  }
}

export async function runCheck(deps: CheckDeps, sources: SourceList, only?: { prefId?: number; feed?: string }): Promise<CheckSummary> {
  const summary: CheckSummary = { feeds: 0, excluded: 0, fetched: 0, rejected: 0, failed: 0, gone: [] };
  const feeds = await deps.repo.listFeeds();
  const byKey = new Map(feeds.map((f) => [`${f.organizationId}/${f.feedId}`, f]));
  const prefs = only?.prefId !== undefined ? [only.prefId] : sources.prefectures;
  const listed: { organizationId: string; feedId: string }[] = [];
  for (const pref of prefs) {
    const files = await deps.repo.listFiles(pref);
    for (const file of files) {
      const key = `${file.organizationId}/${file.feedId}`;
      listed.push({ organizationId: file.organizationId, feedId: file.feedId });
      if (only?.feed !== undefined && only.feed !== key) continue;
      const feed = byKey.get(key);
      if (feed?.discontinued) continue; // listed but discontinued: treated as gone below
      summary.feeds++;
      await checkFeed(deps, sources, file, feed, summary);
    }
  }
  if (only?.feed === undefined) {
    const stillListed = listed.filter((l) => !byKey.get(`${l.organizationId}/${l.feedId}`)?.discontinued);
    summary.gone = await deps.store.markGone(sources.provider, prefs, stillListed);
    for (const g of summary.gone) deps.log.warn('feed no longer listed', { feed: g });
  }
  return summary;
}
