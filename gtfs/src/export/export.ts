/**
 * Builds one operator's GTFS-JP zip and checks it (server#44): our own checks
 * first, then both validators on the finished file. publish.ts stores it.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type postgres from 'postgres';
import { sha256Hex } from '../storage.ts';
import type { Finding, ToolConfig, ToolName, ToolResult } from '../validate.ts';
import { runGtfsJpKit, runMobilityData } from '../validate.ts';
import type { Problem, RealtimeIndex } from './build.ts';
import { buildFeed } from './build.ts';
import { readExportSource } from './source.ts';
import { writeZip } from './write-zip.ts';

export interface ExportResult {
  /** Published next to the file: GTFS has no field for it. */
  licence: string;
  /**
   * The file is good: no blocking problem or finding, and both tools ran.
   * Whether the operator wants it published is private.gtfs_publishing_on().
   */
  ok: boolean;
  zip: Buffer;
  version: string;
  /** Hash of everything but the version: the same timetable on the same day gives the same hash. */
  contentHash: string;
  problems: Problem[];
  tools: ToolResult[];
  /** What the validators found, without what is expected and mere hints. */
  findings: Finding[];
  /** It is the file with the hash the caller already has, so the validators did not run again. */
  unchanged: boolean;
  /** First and last day. */
  from: string;
  to: string;
  /** The routes in the file. */
  routeIds: string[];
  /** The ids in the file, for the engine's realtime feeds. */
  realtime: RealtimeIndex;
}

/** Both have to pass. */
const TOOLS: readonly ToolName[] = ['gtfs-jp-kit', 'mobilitydata'];

/** Errors that say nothing is wrong with this feed. */
function expected(f: Finding, withoutFares: boolean): boolean {
  // Every fare varies: GTFS-JP 4.0 (§8.2) then needs no fare file.
  return withoutFares && f.tool === 'gtfs-jp-kit' && f.code === 'missing-required-file' && f.file === 'fare_attributes.txt';
}

/**
 * A tool that failed or was skipped has checked nothing, so the feed isn't
 * published on its word.
 */
export function publishable(problems: Problem[], tools: ToolResult[], withoutFares: boolean): boolean {
  return !problems.some((p) => p.severity === 'error')
    && TOOLS.every((name) => tools.some((t) => t.tool === name))
    && tools.every((t) => t.status === 'ok' && !t.findings.some((f) => f.severity === 'error' && !expected(f, withoutFares)));
}

/** 20261224_011500: the local date first, as GTFS-JP recommends. */
export function feedVersion(now: Date, timezone: string): string {
  return now.toLocaleString('sv-SE', { timeZone: timezone }).replace(/[-:]/g, '').replace(' ', '_');
}

/** `known`: the content hash of a file that passed before, if any. */
export async function exportOperator(sql: postgres.Sql, operatorId: string, tools: ToolConfig, now = new Date(), known: string | null = null): Promise<ExportResult | null> {
  const source = await readExportSource(sql, operatorId, now);
  if (!source) return null;
  const version = feedVersion(now, source.operator.timezone);
  const built = buildFeed(source, version);
  const zip = writeZip(built.files);
  const contentHash = sha256Hex(writeZip(buildFeed(source, '').files));
  const unchanged = contentHash === known;
  const results: ToolResult[] = [];
  // Our own errors come first and in plain words; the validators would only repeat them.
  if (!unchanged && !built.problems.some((p) => p.severity === 'error')) {
    const dir = await mkdtemp(join(tmpdir(), 'gtfs-export-'));
    try {
      const path = join(dir, 'gtfs.zip');
      await writeFile(path, zip);
      results.push(await runGtfsJpKit(path, tools), await runMobilityData(path, tools));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  return {
    licence: source.publication.licence,
    ok: unchanged || publishable(built.problems, results, built.withoutFares),
    zip, version, contentHash, unchanged,
    problems: built.problems,
    tools: results,
    findings: results.flatMap((t) => t.findings).filter((f) => f.severity !== 'info' && !expected(f, built.withoutFares)),
    from: source.from,
    to: source.to,
    routeIds: built.routeIds,
    realtime: built.realtime,
  };
}
