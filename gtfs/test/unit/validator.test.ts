/** The validators behind a socket (server#396): validator.ts and its client in validate.ts, with made-up tools. */
import assert from 'node:assert/strict';
import { createServer, get } from 'node:http';
import { createServer as createRawServer } from 'node:net';
import type { Server } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import type { ToolConfig } from '../../src/validate.ts';
import { parseAnswer, runGtfsJpKit, runMobilityData } from '../../src/validate.ts';
import { loadConfig } from '../../src/config.ts';
import { emptyFolder, listen, validatorServer } from '../../src/validator.ts';

const finding = { tool: 'gtfs-jp-kit', code: 'c', severity: 'error', count: 1 };
const answer = (over: object = {}) => JSON.stringify({ tool: 'gtfs-jp-kit', status: 'ok', ms: 5, findings: [finding], ...over });

describe('validators behind a socket', () => {
  let dir = '';
  let zip = '';
  let socket = '';
  let server: Server | null = null;
  // What the service has configured itself never runs: only the other side's tools do.
  const service = (over: Partial<ToolConfig> = {}): ToolConfig => ({ gtfsJpKit: '/nonexistent', mobilityDataJar: '/nonexistent', java: '/nonexistent', timeoutMs: 5000, memoryMb: 512, socket, ...over });

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'gv-'));
    zip = join(dir, 'in.zip');
    socket = join(dir, 's');
    await writeFile(zip, 'the feed');
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => { if (server) server.close(() => { resolve(); }).closeAllConnections(); else resolve(); });
    server = null;
  });
  after(async () => { await rm(dir, { recursive: true, force: true }); });

  async function start(script: string, maxBytes?: number): Promise<void> {
    const tool = join(dir, 'tool');
    await writeFile(tool, `#!/bin/sh\n${script}\n`);
    await chmod(tool, 0o755);
    server = validatorServer({ tools: { gtfsJpKit: tool, mobilityDataJar: 'x.jar', java: tool, timeoutMs: 5000, memoryMb: 512 }, ...(maxBytes === undefined ? {} : { maxBytes }) });
    await listen(server, socket);
  }

  it('checks the feed it is sent, there, and removes it again', async () => {
    await start(`echo "$2" > '${dir}/path'; printf '{"findings":[{"code":"%s","severity":"error","file":"stops.txt","message":"m"}]}' "$(cat "$2")"`);
    const r = await runGtfsJpKit(zip, service());
    assert.deepEqual([r.status, r.findings], ['ok', [{ tool: 'gtfs-jp-kit', code: 'the feed', severity: 'error', count: 1, file: 'stops.txt', sample: 'm' }]]);
    const path = (await readFile(join(dir, 'path'), 'utf8')).trim();
    assert.notEqual(path, zip);
    await assert.rejects(readdir(join(path, '..')), /ENOENT/);
  });

  it('a tool that crashes or runs too long is a failed check', async () => {
    await start('echo broken >&2; exit 3');
    const crashed = await runGtfsJpKit(zip, service());
    assert.deepEqual([crashed.status, crashed.findings], ['failed', []]);
    assert.match(crashed.error ?? '', /exit 3: .*broken/);
    assert.equal((await runMobilityData(zip, service())).status, 'failed');
  });

  it('uses the time limit of the service', async () => {
    await start('exec sleep 4');
    const started = Date.now();
    const r = await runGtfsJpKit(zip, service({ timeoutMs: 300 }));
    assert.deepEqual([r.status, r.error], ['failed', 'timed out']);
    assert.ok(Date.now() - started < 3000);
  });

  it('a feed that is too large is refused, and the next one is checked', async () => {
    await start(`echo '{"findings":[]}'`, 20);
    const large = join(dir, 'large.zip');
    await writeFile(large, 'x'.repeat(1000));
    assert.equal((await runGtfsJpKit(large, service())).status, 'failed');
    assert.equal((await runGtfsJpKit(zip, service())).status, 'ok');
  });

  it('without the container a check fails: the tools never run beside the credentials instead', async () => {
    const r = await runGtfsJpKit(zip, service({ gtfsJpKit: 'echo' }));
    assert.equal(r.status, 'failed');
    assert.match(r.error ?? '', /^validator container: /);
  });

  it('a validator switched off is skipped without asking', async () => {
    assert.equal((await runGtfsJpKit(zip, service({ gtfsJpKit: null }))).status, 'skipped');
  });

  it('an endless answer is cut off', async () => {
    server = createServer((_req, res) => {
      const more = (): void => { while (!res.destroyed && res.write(Buffer.alloc(256 * 1024, 0x20))); };
      res.on('drain', more).writeHead(200);
      more();
    });
    await listen(server, socket);
    const r = await runGtfsJpKit(zip, service());
    assert.deepEqual([r.status, r.error], ['failed', 'validator container: the answer is too large']);
  });

  it('an answer that is none ends the check, and the next one runs', async () => {
    for (const bytes of ['HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n', 'HTTP/1.1 200 OK\r\nContent-Length: 99\r\n\r\n{', 'nonsense\r\n\r\n', '']) {
      const raw = createRawServer((c) => {
        c.on('error', () => undefined);
        c.once('data', () => { if (bytes.includes(' 101 ')) c.write(bytes); else c.end(bytes); });
      });
      await rm(socket, { force: true });
      await new Promise<void>((resolve) => { raw.listen(socket, resolve); });
      assert.equal((await runGtfsJpKit(zip, service())).status, 'failed', bytes);
      await new Promise((resolve) => { raw.close(resolve); });
    }
  });

  it('a failed check leaves no file open: a deleted feed would keep its room', async () => {
    const open = async (): Promise<number> => (await readdir('/dev/fd')).length;
    await runGtfsJpKit(zip, service());
    const before = await open();
    for (let i = 0; i < 20; i++) assert.equal((await runGtfsJpKit(zip, service())).status, 'failed');
    assert.ok(await open() <= before + 2);
  });

  it('a process a tool leaves behind does not hold up the answer', async () => {
    await start(`sleep 20 & echo '{"findings":[]}'`);
    const started = Date.now();
    assert.equal((await runGtfsJpKit(zip, service())).status, 'ok');
    assert.ok(Date.now() - started < 12_000);
  });

  it('answers whether it is there, also while a feed is checked', async () => {
    await start('exec sleep 3');
    let done = false;
    const running = runGtfsJpKit(zip, service({ timeoutMs: 1500 })).finally(() => { done = true; });
    const status = await new Promise((resolve, reject) => { get({ socketPath: socket, path: '/healthz', agent: false }, (res) => { resolve(res.resume().statusCode); }).on('error', reject); });
    assert.deepEqual([status, done], [200, false]);
    assert.equal((await running).status, 'failed');
  });

  it('empties a folder whatever its rights, and keeps the one file', async () => {
    const top = join(dir, 'full');
    await mkdir(join(top, 'a', 'b'), { recursive: true });
    await writeFile(join(top, 'keep'), '');
    await chmod(join(top, 'a'), 0);
    // Deeper than a path may be long: built from the inside out.
    const name = 'd'.repeat(200);
    await mkdir(join(top, 'x'));
    for (let i = 0; i < 30; i++) {
      await mkdir(join(top, 'y'));
      await rename(join(top, 'x'), join(top, 'y', name));
      await rename(join(top, 'y'), join(top, 'x'));
    }
    await emptyFolder(top, join(top, 'keep'));
    assert.deepEqual(await readdir(top), ['keep']);
  });

  it('the socket is set from the environment', () => {
    const env = { DATABASE_URL: 'postgres://u:p@h/d', GTFS_STORAGE: 'fs', GTFS_STORAGE_DIR: '/x' };
    assert.equal(loadConfig(env).tools.socket, null);
    assert.equal(loadConfig({ ...env, GTFS_VALIDATOR_SOCKET: '/run/x.sock' }).tools.socket, '/run/x.sock');
  });
});

describe('an answer of the validators\' container', () => {
  it('keeps only the known fields, shortened, as text the database can store', () => {
    const r = parseAnswer('gtfs-jp-kit', answer({
      extra: 1, ms: -1,
      findings: [{ tool: 'guard', code: `a\u0000b\ud800${'x'.repeat(500)}`, file: `${'x'.repeat(199)}😀`, severity: 'ERROR', count: 1e99, sample: 'y'.repeat(9999), more: {} }],
    }));
    assert.deepEqual(Object.keys(r).sort(), ['findings', 'ms', 'status', 'tool']);
    assert.equal(r.ms, 0);
    const [f] = r.findings;
    assert.deepEqual([f?.tool, f?.severity, f?.count, Object.keys(f ?? {}).sort()], ['gtfs-jp-kit', 'error', 0, ['code', 'count', 'file', 'sample', 'severity', 'tool']]);
    assert.ok(f);
    assert.ok(f.code.startsWith('ab\ufffdxxx') && f.code.length <= 201);
    assert.ok((f.sample?.length ?? 0) <= 301);
    assert.ok(f.file?.isWellFormed());
  });

  it('anything else is no answer, never a clean feed', () => {
    for (const bad of ['', 'null', '[]', answer({ tool: 'mobilitydata' }), answer({ status: 'fine' }), answer({ status: 'skipped' }), answer({ findings: null }),
      answer({ findings: [null] }), answer({ findings: [{ ...finding, severity: 'fatal' }] }), answer({ findings: [{ ...finding, code: 1 }] }),
      answer({ findings: Array.from({ length: 5001 }, () => finding) })]) {
      assert.throws(() => parseAnswer('gtfs-jp-kit', bad), Error, bad.slice(0, 80));
    }
  });
});
