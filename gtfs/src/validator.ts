/**
 * The validators' own container (server#396): `node src/validator.ts`.
 *
 * gtfs-jp-kit and MobilityData's validator are third-party programs that read
 * files others wrote. They run here, in a container without a network and
 * without the service's credentials (deploy/compose.yaml, gtfs-validator).
 * The service sends one feed at a time over a Unix socket in a folder both
 * containers mount and gets the findings back (validate.ts, `socket`):
 *
 *   POST /gtfs-jp-kit or /mobilitydata, the zip as body, the limits as
 *   headers → a ToolResult as JSON.
 *
 * Nothing stays between two feeds: when this is the container's first process
 * (PID 1), it ends whatever a tool left running and empties the folders a
 * tool can write to after each one. If it can't, it ends, and the container
 * starts again.
 */
import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, lstatSync } from 'node:fs';
import { chmod, lstat, mkdtemp, readdir, rename, rm, rmdir } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ToolConfig, ToolName, ToolResult } from './validate.ts';
import { MAX_ZIP_BYTES, oneAtATime, runToolHere, toolsFromEnv } from './validate.ts';

const TOOLS: Record<string, ToolName> = { '/gtfs-jp-kit': 'gtfs-jp-kit', '/mobilitydata': 'mobilitydata' };

class TooLarge extends Error {}

function limit(req: IncomingMessage, header: string, max: number): number {
  const n = Number(req.headers[header]);
  return Number.isInteger(n) && n > 0 && n <= max ? n : max;
}

async function receive(req: IncomingMessage, path: string, maxBytes: number): Promise<void> {
  let bytes = 0;
  await pipeline(req, new Transform({
    transform(chunk: Buffer, _enc, done) {
      bytes += chunk.length;
      if (bytes > maxBytes) done(new TooLarge());
      else done(null, chunk);
    },
  }), createWriteStream(path));
}

/** What a container engine leaves writable on a read-only file system, all of it in memory (/var/tmp: Podman). */
const ALWAYS_WRITABLE = ['/dev/shm', '/dev/mqueue', '/var/tmp'];

/**
 * Empties a folder, whatever a tool left there: folders without rights, or
 * nested so deep that their path is too long (each is moved up first). `keep` stays.
 */
export async function emptyFolder(dir: string, keep?: string): Promise<void> {
  for (;;) {
    const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => join(dir, e.name) !== keep);
    if (entries.length === 0) return;
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (!entry.isDirectory()) {
        await rm(path, { force: true });
        continue;
      }
      await chmod(path, 0o700);
      for (const child of await readdir(path, { withFileTypes: true })) {
        const inner = join(path, child.name);
        if (child.isDirectory()) {
          await chmod(inner, 0o700);
          await rename(inner, join(dir, randomUUID()));
        } else await rm(inner, { force: true });
      }
      await rmdir(path);
    }
  }
}

/** Only as the container's first process: elsewhere this would end every process of the user. */
async function cleanUp(socket: string | undefined, inode: number | undefined): Promise<void> {
  try {
    try {
      process.kill(-1, 'SIGKILL');
    } catch {
      // Nothing else is running.
    }
    if (socket) await chmod(dirname(socket), 0o700);
    for (const dir of [tmpdir(), ...ALWAYS_WRITABLE, ...(socket ? [dirname(socket)] : [])]) {
      if (existsSync(dir)) await emptyFolder(dir, socket);
    }
    if (socket && (await lstat(socket)).ino !== inode) throw new Error('the socket was replaced');
  } catch (err) {
    // The engine starts the container again, clean (`restart`); this feed's check has failed.
    process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level: 'error', msg: 'starting over: a validator left something behind', err: String(err) })}\n`);
    process.exit(1);
  }
}

export interface ValidatorOptions {
  /** The tools, with the largest limits a request may ask for. */
  tools: ToolConfig;
  maxBytes?: number;
  /** Where it listens: the one file that stays in that folder. */
  socket?: string;
}

export function validatorServer({ tools, maxBytes = MAX_ZIP_BYTES, socket }: ValidatorOptions): Server {
  const alone = oneAtATime();
  let inode: number | undefined;
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.url === '/healthz') { // not queued: a check may take minutes
      res.writeHead(200).end();
      return;
    }
    const tool = TOOLS[req.url ?? ''];
    if (!tool || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    // One at a time, from the first byte to the last file removed: two feeds are never here together.
    await alone(async () => {
      if (res.destroyed) return; // the service gave up waiting
      const dir = await mkdtemp(join(tmpdir(), 'gtfs-validator-'));
      let result: ToolResult;
      try {
        const zip = join(dir, 'feed.zip');
        await receive(req, zip, maxBytes);
        result = await runToolHere(tool, zip, {
          ...tools,
          timeoutMs: limit(req, 'x-timeout-ms', tools.timeoutMs),
          memoryMb: limit(req, 'x-memory-mb', tools.memoryMb),
        });
      } finally {
        // All of it, with the feed's folder: removing that first could fail and leave a process running.
        if (process.pid === 1) await cleanUp(socket, inode);
        else await rm(dir, { recursive: true, force: true });
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result));
    });
  }
  // No limit on receiving a request: it may wait for the one before it, and each tool has its own.
  const server = createServer({ requestTimeout: 0 }, (req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (!res.headersSent) res.writeHead(err instanceof TooLarge ? 413 : 500, { connection: 'close' });
      res.end();
    });
  });
  if (socket) server.on('listening', () => { inode = lstatSync(socket).ino; });
  return server;
}

/** Listens on the socket, replacing whatever an earlier start, or a tool, left in its place. */
export async function listen(server: Server, socket: string): Promise<void> {
  await rm(socket, { recursive: true, force: true });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, resolve);
  });
  await chmod(socket, 0o600);
}

if (import.meta.main) {
  const socket = process.env.GTFS_VALIDATOR_SOCKET;
  if (!socket) throw new Error('GTFS_VALIDATOR_SOCKET is required');
  // The largest limits the service's settings allow (config.ts); each request names its own.
  const server = validatorServer({ tools: { ...toolsFromEnv(process.env), timeoutMs: 3600_000, memoryMb: 16384 }, socket });
  if (process.pid === 1) {
    // The folder outlives this container's restart while the service runs.
    await chmod(dirname(socket), 0o700);
    await emptyFolder(dirname(socket));
  }
  await listen(server, socket);
  // As PID 1, a signal without a handler would be ignored.
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => { process.exit(0); });
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level: 'info', msg: 'validator ready' })}\n`);
}
