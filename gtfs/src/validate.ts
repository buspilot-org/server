/**
 * Runs the two validators on our copy of a feed and turns their output into
 * one list of findings (internal concept/gtfs-design.md §6):
 *
 * - gtfs-jp-kit (GTFS-JP 4.0 rules): `gtfs-jp check <zip> --profile v4 --format json`.
 * - MobilityData's gtfs-validator (plain GTFS): writes report.json.
 *
 * Both are third-party programs reading untrusted input, so each runs as a
 * subprocess with a timeout, a memory limit and capped output, and, where
 * `socket` is set, in a container of its own without a network and without
 * the service's credentials (validator.ts, server#396). A tool that
 * crashes or prints no valid JSON is a *tool failure* ("try again tomorrow,
 * keep the old data"), never "the feed has errors". Which findings block an
 * import is decided by the import policy (part 2), on known codes only.
 */
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

export type Severity = 'error' | 'warning' | 'info';
export type ToolName = 'gtfs-jp-kit' | 'mobilitydata';

export interface Finding {
  tool: ToolName | 'guard';
  code: string;
  severity: Severity;
  count: number;
  file?: string;
  /** First message or sample, shortened. */
  sample?: string;
}

export interface ToolResult {
  tool: ToolName;
  /** ok: output read; failed: crashed, timed out or unreadable output; skipped: not configured. */
  status: 'ok' | 'failed' | 'skipped';
  ms: number;
  error?: string;
  findings: Finding[];
}

export interface ToolConfig {
  /** gtfs-jp-kit CLI (argv[0]); null skips it. */
  gtfsJpKit: string | null;
  /** MobilityData validator jar; null skips it. */
  mobilityDataJar: string | null;
  java: string;
  timeoutMs: number;
  /** Memory limit per tool (MiB): ulimit -v for Python, -Xmx for Java. */
  memoryMb: number;
  /** The validators' container (validator.ts), by its Unix socket; none: they run here, as subprocesses. */
  socket?: string | null;
}

/** Which tools, from the environment; `off` skips one. */
export function toolsFromEnv(env: NodeJS.ProcessEnv): Pick<ToolConfig, 'gtfsJpKit' | 'mobilityDataJar' | 'java'> {
  return {
    gtfsJpKit: env.GTFS_JP_KIT === 'off' ? null : (env.GTFS_JP_KIT ?? 'gtfs-jp'),
    mobilityDataJar: env.MOBILITYDATA_JAR === 'off' ? null : (env.MOBILITYDATA_JAR ?? '/opt/gtfs-validator/gtfs-validator-cli.jar'),
    java: env.JAVA ?? 'java',
  };
}

export interface RunResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
}

const MAX_OUTPUT = 64 * 1024 * 1024;
/** Findings are grouped by code and file, so there are never nearly as many. */
const MAX_FINDINGS = 5000;

/** How long after the command's end its output may still come: a process it left behind can hold the pipe open for ever. */
const OUTPUT_GRACE_MS = 2000;

/** Runs a command without a shell; output capped, killed after timeoutMs. */
export function run(cmd: string, args: string[], timeoutMs: number, env: NodeJS.ProcessEnv = {}): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const child = spawn(cmd, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8', ...env },
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outSize = 0;
    let errSize = 0;
    child.stdout.on('data', (b: Buffer) => {
      outSize += b.length;
      if (outSize <= MAX_OUTPUT) out.push(b);
      else child.kill('SIGKILL');
    });
    child.stderr.on('data', (b: Buffer) => {
      errSize += b.length;
      if (errSize <= 64 * 1024) err.push(b);
    });
    let spawnError: string | null = null;
    child.on('error', (e) => { spawnError = e.message; });
    let grace: NodeJS.Timeout | undefined;
    child.on('exit', () => {
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
      }, OUTPUT_GRACE_MS);
    });
    child.on('close', (code, signal) => {
      clearTimeout(grace);
      const ms = Date.now() - started;
      resolvePromise({
        code,
        signal,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: spawnError ?? Buffer.concat(err).toString('utf8'),
        ms,
        timedOut: signal === 'SIGKILL' && ms >= timeoutMs,
      });
    });
  });
}

function short(s: unknown, n = 300): string | undefined {
  if (typeof s !== 'string' || s === '') return undefined;
  // Cutting can leave half a character, which jsonb refuses.
  return s.length > n ? `${s.slice(0, n).toWellFormed()}…` : s.toWellFormed();
}

function severity(s: unknown): Severity | null {
  const v = typeof s === 'string' ? s.toLowerCase() : '';
  return v === 'error' || v === 'warning' || v === 'info' ? v : null;
}

/** gtfs-jp-kit JSON → findings grouped by code and file. Throws on unreadable output. */
export function parseGtfsJpKit(stdout: string): Finding[] {
  const data = JSON.parse(stdout) as { findings?: unknown };
  if (!Array.isArray(data.findings)) throw new Error('no findings array');
  const by = new Map<string, Finding>();
  for (const raw of data.findings) {
    const f = raw as Record<string, unknown>;
    const sev = severity(f.severity);
    const code = typeof f.code === 'string' ? f.code : null;
    if (!sev || !code) continue;
    const file = typeof f.file === 'string' ? f.file : undefined;
    const key = `${code}\u0000${sev}\u0000${file ?? ''}`;
    const prev = by.get(key);
    if (prev) prev.count++;
    else {
      const finding: Finding = { tool: 'gtfs-jp-kit', code, severity: sev, count: 1 };
      if (file) finding.file = file;
      const sample = short(f.message);
      if (sample) finding.sample = sample;
      by.set(key, finding);
    }
  }
  return [...by.values()];
}

/** MobilityData report.json → findings. Throws on unreadable output. */
export function parseMobilityData(reportJson: string): Finding[] {
  const data = JSON.parse(reportJson) as { notices?: unknown };
  if (!Array.isArray(data.notices)) throw new Error('no notices array');
  const out: Finding[] = [];
  for (const raw of data.notices) {
    const n = raw as Record<string, unknown>;
    const sev = severity(n.severity);
    const code = typeof n.code === 'string' ? n.code : null;
    if (!sev || !code) continue;
    const samples = Array.isArray(n.sampleNotices) ? (n.sampleNotices as Record<string, unknown>[]) : [];
    const first = samples[0];
    const file = typeof first?.filename === 'string' ? first.filename : typeof first?.childFilename === 'string' ? first.childFilename : undefined;
    const finding: Finding = { tool: 'mobilitydata', code, severity: sev, count: typeof n.totalNotices === 'number' ? n.totalNotices : 1 };
    if (file) finding.file = file;
    const sample = first ? short(JSON.stringify(first)) : undefined;
    if (sample) finding.sample = sample;
    out.push(finding);
  }
  return out;
}

/** A queue of its own: what it is given runs one after the other. */
export function oneAtATime(): <T>(run: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (run) => {
    const next = last.then(run);
    last = next.catch(() => undefined);
    return next;
  };
}

/**
 * One memory-hungry job at a time: the container is sized for one, and the
 * daily import and a feed build (export/publisher.ts) can fall together. For
 * the validators and the timetable merge (main.ts); never one inside another.
 */
export const alone = oneAtATime();

export function runGtfsJpKit(zipPath: string, config: ToolConfig): Promise<ToolResult> {
  return alone(() => runTool('gtfs-jp-kit', zipPath, config));
}

export function runMobilityData(zipPath: string, config: ToolConfig): Promise<ToolResult> {
  return alone(() => runTool('mobilitydata', zipPath, config));
}

/** Runs a tool as a subprocess of this process. Not on its own turn: see `alone`. */
export function runToolHere(tool: ToolName, zipPath: string, config: ToolConfig): Promise<ToolResult> {
  return tool === 'gtfs-jp-kit' ? gtfsJpKit(zipPath, config) : mobilityData(zipPath, config);
}

async function runTool(tool: ToolName, zipPath: string, config: ToolConfig): Promise<ToolResult> {
  if ((tool === 'gtfs-jp-kit' ? config.gtfsJpKit : config.mobilityDataJar) === null) return { tool, status: 'skipped', ms: 0, findings: [] };
  if (!config.socket) return runToolHere(tool, zipPath, config);
  const started = Date.now();
  try {
    return parseAnswer(tool, await ask(config.socket, tool, zipPath, config));
  } catch (err) {
    const why = `validator container: ${err instanceof Error ? err.message : String(err)}`;
    return { tool, status: 'failed', ms: Date.now() - started, error: short(why) ?? 'failed', findings: [] };
  }
}

/** The largest zip the validators' container takes: well above an imported feed (50 MB), and it fits its /tmp. */
export const MAX_ZIP_BYTES = 128 * 1024 * 1024;
const MAX_ANSWER = 8 * 1024 * 1024;

async function ask(socketPath: string, tool: ToolName, zipPath: string, config: ToolConfig): Promise<string> {
  const { size } = await stat(zipPath);
  if (size > MAX_ZIP_BYTES) throw new Error(`the feed is larger than ${String(MAX_ZIP_BYTES)} bytes`);
  const zip = createReadStream(zipPath);
  // Of its own, not a signal on the request: whatever the other side sends, the wait must end, or no feed is checked any more.
  // Three times the limit, as another run (`check` by hand) may be served first.
  let timer: NodeJS.Timeout | undefined;
  const req = request({
    socketPath, method: 'POST', path: `/${tool}`, agent: false,
    headers: { 'content-length': size, 'x-timeout-ms': config.timeoutMs, 'x-memory-mb': config.memoryMb },
  });
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => { reject(new Error('no answer in time')); }, 3 * config.timeoutMs + 60_000);
      req.on('error', reject);
      req.on('close', () => { reject(new Error('the connection closed without an answer')); });
      // An answer like 101 is none, and without a listener Node would drop it silently.
      req.on('upgrade', (_res, connection) => { connection.destroy(); reject(new Error('unexpected upgrade')); });
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('error', reject);
        res.on('data', (b: Buffer) => {
          bytes += b.length;
          if (bytes > MAX_ANSWER) reject(new Error('the answer is too large'));
          else chunks.push(b);
        });
        res.on('end', () => {
          if (res.statusCode === 200) resolve(Buffer.concat(chunks).toString('utf8'));
          else reject(new Error(`HTTP ${String(res.statusCode)}`));
        });
      });
      pipeline(zip, req).catch(reject);
    });
  } finally {
    clearTimeout(timer);
    req.destroy();
    zip.destroy(); // else the deleted file would keep its room in /tmp
  }
}

/**
 * Reads an answer of the validators' container. A feed may have taken over
 * what wrote it, so only the known fields are kept, with their types and a
 * limited length, and text the database can store.
 */
export function parseAnswer(tool: ToolName, json: string): ToolResult {
  const a = JSON.parse(json) as Record<string, unknown> | null;
  if (a?.tool !== tool || (a.status !== 'ok' && a.status !== 'failed' && a.status !== 'skipped') || !Array.isArray(a.findings)) throw new Error('unreadable answer');
  // Skipped is this side's decision (`off`), never the other's: a check that didn't run must not look like one that wasn't wanted.
  if (a.status === 'skipped') throw new Error(`${tool} is switched off there`);
  const text = (v: unknown, n = 300) => short(typeof v === 'string' ? v.replaceAll('\u0000', '') : v, n);
  const number = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);
  const result: ToolResult = { tool, status: a.status, ms: number(a.ms), findings: [] };
  const error = text(a.error);
  if (a.status === 'failed') result.error = error ?? 'failed';
  if (a.findings.length > MAX_FINDINGS) throw new Error('too many findings');
  for (const raw of a.findings as unknown[]) {
    const f = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
    const sev = severity(f.severity);
    const code = text(f.code, 200);
    // One that can't be read must not turn a bad feed into a clean one.
    if (!sev || !code) throw new Error('unreadable finding');
    const finding: Finding = { tool, code, severity: sev, count: number(f.count) };
    const file = text(f.file, 200);
    if (file) finding.file = file;
    const sample = text(f.sample);
    if (sample) finding.sample = sample;
    result.findings.push(finding);
  }
  return result;
}

async function gtfsJpKit(zipPath: string, config: ToolConfig): Promise<ToolResult> {
  if (!config.gtfsJpKit) return { tool: 'gtfs-jp-kit', status: 'skipped', ms: 0, findings: [] };
  // Python has no heap flag: limit the address space through the shell (Linux;
  // where ulimit -v is not supported, e.g. macOS in development, it runs without).
  const kb = String(config.memoryMb * 1024);
  const r = await run('/bin/sh', ['-c', 'ulimit -v "$0" 2>/dev/null || echo "memory limit not applied" >&2; exec "$@"', kb, config.gtfsJpKit, 'check', zipPath, '--profile', 'v4', '--format', 'json'], config.timeoutMs);
  try {
    return { tool: 'gtfs-jp-kit', status: 'ok', ms: r.ms, findings: parseGtfsJpKit(r.stdout) };
  } catch {
    const why = r.timedOut ? 'timed out' : `exit ${String(r.code ?? r.signal)}: ${r.stderr.trim().split('\n').slice(-3).join(' | ')}`;
    return { tool: 'gtfs-jp-kit', status: 'failed', ms: r.ms, error: short(why) ?? 'failed', findings: [] };
  }
}

async function mobilityData(zipPath: string, config: ToolConfig): Promise<ToolResult> {
  if (!config.mobilityDataJar) return { tool: 'mobilitydata', status: 'skipped', ms: 0, findings: [] };
  const outDir = await mkdtemp(join(tmpdir(), 'gtfs-md-'));
  try {
    const r = await run(config.java, [
      `-Xmx${String(config.memoryMb)}m`, '-jar', config.mobilityDataJar,
      '-i', zipPath, '-o', outDir, '-c', 'jp', '-t', '1',
      // No network: never check for a newer validator release.
      '-svu',
    ], config.timeoutMs);
    try {
      // It exits 0 however many errors a feed has. When it could not read the
      // feed (exit 255) or a check of its own crashed, it still writes a
      // report, which then looks clean: the reason is in system_errors.json only.
      const crashed = parseMobilityData(await readFile(join(outDir, 'system_errors.json'), 'utf8'))[0];
      if (crashed) return { tool: 'mobilitydata', status: 'failed', ms: r.ms, error: short(`${crashed.code}: ${crashed.sample ?? ''}`) ?? 'failed', findings: [] };
      if (r.code !== 0) throw new Error('did not finish');
      const report = await readFile(join(outDir, 'report.json'), 'utf8');
      return { tool: 'mobilitydata', status: 'ok', ms: r.ms, findings: parseMobilityData(report) };
    } catch {
      const why = r.timedOut ? 'timed out' : `exit ${String(r.code ?? r.signal)}: ${r.stderr.trim().split('\n').slice(-3).join(' | ')}`;
      return { tool: 'mobilitydata', status: 'failed', ms: r.ms, error: short(why) ?? 'failed', findings: [] };
    }
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}
