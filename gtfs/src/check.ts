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
import type { KnownVersion, SourceRow, SourceStore, VersionWrite } from './db.ts';
import type { Importer } from './importer.ts';
import type { Inspection } from './inspect.ts';
import { inspectZipInWorker } from './inspect.ts';
import type { GtfsDataJp, RepoFeed, RepoFile } from './gtfsdatajp.ts';
import type { HeldLock } from './lock.ts';
import type { Logger } from './log.ts';
import { errorMessage } from './log.ts';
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
  /** Reads a new file (guards, model, policy); in a worker with its own heap limit unless replaced in tests. */
  inspect?: (zip: Buffer) => Promise<Inspection>;
  /** Puts versions into the schedule tables (part 2); without it, versions are only recorded. */
  importer?: Importer;
  /** The run's import lock (server#400): the run stops at the next feed once it is gone. */
  lock?: Pick<HeldLock, 'signal'>;
}

/** What every source's check needs (the repository client differs). */
export type BaseDeps = Omit<CheckDeps, 'repo'>;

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
  deps: BaseDeps,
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
  const read = await (deps.inspect ?? inspectZipInWorker)(zip);
  if (read.kind === 'unreadable') {
    base.validation.guard.push({ tool: 'guard', code: read.code, severity: 'error', count: 1, sample: read.message.slice(0, 300) });
    return base;
  }
  if (read.kind === 'too-big') {
    // A failure of this feed only, not a verdict on the file: no version is
    // recorded, so it is read again on the next run (server#218).
    throw new Error(`feed file ${file.uid} too big to read: needs more than ${String(read.maxHeapMb)} MB of heap`);
  }
  const key = feedKey(provider, source.organizationId, source.feedId, file.uid);
  await deps.storage.put(key, zip, sha256);
  const { period, decision } = read;
  return {
    ...base,
    status: decision.ok ? 'received' : 'rejected',
    storageKey: key,
    feedVersion: period.feedVersion,
    startsOn: period.startsOn,
    endsOn: period.endsOn,
    validation: {
      guard: [],
      tools: await validateZip(deps, zip),
      notes: read.notes,
      import: { ok: decision.ok, blocking: decision.blocking, findings: read.findings, counts: read.counts },
    },
  };
}

/** Runs the validators on a zip (written to a temporary file for them). */
async function validateZip(deps: BaseDeps, zip: Buffer): Promise<ToolResult[]> {
  const dir = await mkdtemp(join(tmpdir(), 'gtfs-feed-'));
  try {
    const path = join(dir, 'feed.zip');
    await writeFile(path, zip);
    return await (deps.validate ?? runValidators)(path, deps.tools);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Versions whose validation had a tool failure: validated again from our copy (no download). */
async function revalidate(deps: BaseDeps, source: SourceRow, name: string, skip: Set<string>): Promise<void> {
  for (const v of await deps.store.versionsToRevalidate(source.id)) {
    if (skip.has(v.fileUid)) continue; // received in this run: tomorrow
    const zip = await deps.storage.get(v.storageKey);
    if (!zip) {
      deps.log.warn('our copy is missing', { feed: name, key: v.storageKey });
      continue;
    }
    const tools = await validateZip(deps, zip);
    await deps.store.updateTools(v.id, tools);
    deps.log.info('feed file validated again', { feed: name, uid: v.fileUid, failed_tools: tools.filter((t) => t.status === 'failed').map((t) => t.tool).join(',') || undefined });
  }
}

/** A file a provider offers today, with what it says about it. */
export interface WantedFile {
  uid: string;
  rid: 'current' | 'next';
  url: string;
  publishedAt: string | null;
  lastUpdatedAt: string | null;
}

/**
 * Fetches the wanted files we don't have yet (each once), records each as a
 * version (received, rejected or a duplicate of one we have), and validates
 * again the versions whose tools failed before.
 */
export async function fetchVersions(
  deps: BaseDeps,
  download: (url: string) => Promise<Buffer>,
  provider: string,
  source: SourceRow,
  name: string,
  known: Map<string, KnownVersion>,
  wanted: readonly WantedFile[],
  summary: CheckSummary,
): Promise<void> {
  const { store, log } = deps;
  const fetchedNow = new Set<string>();
  for (const w of wanted) {
    if (known.has(w.uid)) continue;
    fetchedNow.add(w.uid);
    const zip = await download(w.url);
    const sha = sha256Hex(zip);
    const meta = { uid: w.uid, rid: w.rid, publishedAt: w.publishedAt, lastUpdatedAt: w.lastUpdatedAt };
    const same = [...known.entries()].find(([, k]) => k.sha256 === sha);
    let version: VersionWrite;
    if (same) {
      // Same content under a new uid (e.g. a next file that became current):
      // recorded, so it is never downloaded again, and otherwise ignored.
      version = {
        sourceId: source.id, fileUid: w.uid, rid: w.rid, status: 'duplicate', storageKey: same[1].storageKey,
        sizeBytes: zip.length, sha256: sha, feedVersion: null, startsOn: null, endsOn: null,
        publishedAt: meta.publishedAt, lastUpdatedAt: meta.lastUpdatedAt,
        validation: { guard: [], tools: [], notes: [`same-as:${same[0]}`] },
      };
    } else {
      version = await receiveFile(deps, provider, source, meta, zip);
      summary.fetched++;
      if (version.status === 'rejected') summary.rejected++;
    }
    await store.insertVersion(version);
    known.set(w.uid, { sha256: sha, status: version.status, storageKey: version.storageKey });
    const failedTools = version.validation.tools.filter((t) => t.status === 'failed').map((t) => t.tool);
    log.info('feed file received', {
      feed: name, rid: w.rid, uid: w.uid, status: version.status, bytes: zip.length,
      starts_on: version.startsOn, failed_tools: failedTools.join(',') || undefined,
    });
  }
  await revalidate(deps, source, name, fetchedNow);
}

/** Settles a feed; a failure there is logged, never stops the run. */
export async function settle(deps: BaseDeps, sourceId: string, name: string, offered: Set<string> | null, settled: Set<string>): Promise<void> {
  if (!deps.importer || settled.has(sourceId)) return;
  settled.add(sourceId);
  try {
    await deps.importer.settle(sourceId, offered);
  } catch (err) {
    deps.log.warn('import failed', { feed: name, error: errorMessage(err) });
  }
}

async function checkFeed(deps: CheckDeps, sources: SourceList, file: RepoFile, feed: RepoFeed | undefined, summary: CheckSummary, settled: Set<string>): Promise<void> {
  const { store, repo, log } = deps;
  const excluded = sources.exclude.find((e) => e.organization_id === file.organizationId && e.feed_id === file.feedId);
  const source = await store.upsertSource(sources.provider, file, feed, excluded?.reason ?? null);
  const name = `${file.organizationId}/${file.feedId}`;
  if (excluded) {
    summary.excluded++;
    // Left out of the next timetable build (timetables.ts).
    log.info('feed excluded', { feed: name });
    return;
  }
  try {
    const known = await store.knownVersions(source.id);
    const wanted: WantedFile[] = [
      { uid: file.fileUid, rid: 'current', url: file.fileUrl, publishedAt: file.publishedAt, lastUpdatedAt: file.lastUpdatedAt },
    ];
    const nextUid = await repo.resolveUid(file.organizationId, file.feedId, 'next');
    if (nextUid === null) {
      // Never download blindly every day: without a uid, the next timetable
      // waits until it becomes the current file (or the uid is readable again).
      log.warn('next timetable not checked: no file uid in the redirect', { feed: name });
    } else if (nextUid !== file.fileUid) {
      wanted.push({ uid: nextUid, rid: 'next', url: repo.fileAddress(file.organizationId, file.feedId, 'next'), publishedAt: null, lastUpdatedAt: null });
    }
    await fetchVersions(deps, (url) => repo.download(url), sources.provider, source, name, known, wanted, summary);
    await store.markChecked(source.id, null);
    // Offered today: the current file and, if readable, the next one.
    await settle(deps, source.id, name, nextUid === null ? null : new Set([file.fileUid, nextUid]), settled);
  } catch (err) {
    summary.failed++;
    log.warn('feed check failed', { feed: name, error: errorMessage(err) });
    await store.markChecked(source.id, errorMessage(err));
    // A next timetable due today is switched in even when the repository can't be reached.
    await settle(deps, source.id, name, null, settled);
  }
}

export async function runCheck(deps: CheckDeps, sources: SourceList, only?: { prefId?: number; feed?: string }): Promise<CheckSummary> {
  const summary: CheckSummary = { feeds: 0, excluded: 0, fetched: 0, rejected: 0, failed: 0, gone: [] };
  const settled = new Set<string>();
  let feeds: RepoFeed[] = [];
  let feedsKnown = true;
  try {
    feeds = await deps.repo.listFeeds();
  } catch (err) {
    // Without /feeds, discontinued feeds and realtime addresses are unknown today.
    feedsKnown = false;
    deps.log.warn('feed list failed', { error: errorMessage(err) });
  }
  const byKey = new Map(feeds.map((f) => [`${f.organizationId}/${f.feedId}`, f]));
  const prefs = only?.prefId !== undefined ? [only.prefId] : sources.prefectures;
  for (const pref of prefs) {
    deps.lock?.signal.throwIfAborted();
    let files: RepoFile[];
    try {
      files = await deps.repo.listFiles(pref);
    } catch (err) {
      summary.failed++;
      deps.log.warn('prefecture listing failed', { pref, error: errorMessage(err) });
      continue;
    }
    const listed: { organizationId: string; feedId: string }[] = [];
    for (const file of files) {
      const key = `${file.organizationId}/${file.feedId}`;
      const feed = byKey.get(key);
      if (feed?.discontinued) continue; // listed but discontinued: treated as gone below
      listed.push({ organizationId: file.organizationId, feedId: file.feedId });
      if (only?.feed !== undefined && only.feed !== key) continue;
      deps.lock?.signal.throwIfAborted();
      summary.feeds++;
      await checkFeed(deps, sources, file, feed, summary, settled);
    }
    if (only?.feed !== undefined || !feedsKnown) continue;
    deps.lock?.signal.throwIfAborted();
    // A feed is gone when the repository stops listing it. But an empty or
    // much shorter listing is more likely a problem of the (beta) API than
    // half the feeds of a prefecture vanishing in one day: then nothing is
    // marked, and the anomaly is logged for a person to look at.
    const before = await deps.store.countListed(sources.provider, pref);
    // A prefecture without feeds (7 of 47 in 2026-12): nothing to mark, nothing odd.
    if (before === 0 && files.length === 0) continue;
    if (files.length === 0 || listed.length < before / 2) {
      deps.log.warn('feed listing much shorter than before: nothing marked gone', { pref, listed: listed.length, before });
      continue;
    }
    const gone = await deps.store.markGone(sources.provider, [pref], listed);
    // Left out of the next timetable build (timetables.ts).
    for (const g of gone) deps.log.warn('feed no longer listed', { feed: g.key });
    summary.gone.push(...gone.map((g) => g.key));
  }
  // Feeds not reached today (a listing failed) still switch to a next
  // timetable that is due: our copy is enough.
  if (deps.importer && only?.feed === undefined) {
    for (const p of await deps.store.pendingSources(sources.provider)) {
      deps.lock?.signal.throwIfAborted();
      await settle(deps, p.id, p.key, null, settled);
    }
  }
  return summary;
}
