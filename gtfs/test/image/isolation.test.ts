/**
 * What a validator can reach in its own container (server#396). Runs in the
 * gtfs container of deploy/compose.yaml, with test/image/probe/probe.py in
 * place of gtfs-jp-kit on both sides: isolation.sh sets that up.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { lookup } from 'node:dns/promises';
import { loadConfig } from '../../src/config.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import { runGtfsJpKit } from '../../src/validate.ts';

const { tools } = loadConfig(process.env);
const secret = process.env.GTFS_S3_SECRET_ACCESS_KEY ?? '';
const file = join(process.env.GTFS_WORK_DIR ?? '', 'of-the-service');
const listener = createServer((c) => { c.destroy(); });
let dir = '';
let feed = '';

async function write(over: object = {}): Promise<void> {
  const { address } = await lookup(hostname(), 4);
  await writeFile(feed, JSON.stringify({ host: address, port: (listener.address() as AddressInfo).port, secret, file, break: null, ...over }));
}

async function seen(socket: string | null | undefined): Promise<string[]> {
  const r = await runGtfsJpKit(feed, { ...tools, gtfsJpKit: '/app/test/image/probe/probe.py', socket });
  assert.deepEqual([r.status, r.error], ['ok', undefined]);
  return r.findings.map((f) => f.code);
}

describe('a validator', () => {
  before(async () => {
    await new Promise<void>((resolve) => { listener.listen(0, '0.0.0.0', resolve); });
    dir = await mkdtemp(join(tmpdir(), 'isolation-'));
    feed = join(dir, 'feed.zip');
    await write();
    await writeFile(file, 'x');
  });
  after(async () => {
    listener.close();
    await rm(dir, { recursive: true, force: true });
    await rm(file, { force: true });
  });

  it('beside the service would reach all of it (so the probe does see what is there)', async () => {
    assert.match(secret, /^made-up-/);
    const here = await seen(null);
    for (const what of ['secret', 'connected', 'file of the service']) assert.ok(here.includes(what), `${what}: ${here.join(', ')}`);
    assert.ok(here.some((s) => s.startsWith('interface ') && s !== 'interface lo'));
  });

  it('in its container has no network, no credentials, no files of the service, and nothing of the feed before', async () => {
    assert.ok(tools.socket);
    const first = await seen(tools.socket);
    process.stdout.write(`${first.join('\n')}\n`);
    assert.deepEqual(first.filter((s) => !s.startsWith('writable ')), ['interface lo']);
    // Only memory, and the socket's folder (64 KB): the image is read-only.
    const writable = first.filter((s) => s.startsWith('writable ')).map((s) => s.slice('writable '.length));
    assert.ok(writable.includes('/tmp'));
    assert.deepEqual(writable.filter((d) => !['/tmp', '/dev/shm', '/dev/mqueue', '/var/tmp', '/run/validator'].includes(d)), []);
    // The first one left a file in each of them and a running process.
    assert.deepEqual(await seen(tools.socket), first);

    // One that locks a folder beside the feed: everything goes all the same.
    await write({ break: 'own' });
    await seen(tools.socket);
    await write();
    assert.deepEqual(await seen(tools.socket), first);

    // One that replaces the socket and takes away rights: its own check fails, the container starts again, clean.
    await write({ break: 'all' });
    const broken = { ...tools, gtfsJpKit: '/app/test/image/probe/probe.py' };
    assert.equal((await runGtfsJpKit(feed, broken)).status, 'failed');
    await write();
    for (let i = 0; i < 60 && (await runGtfsJpKit(feed, broken)).status !== 'ok'; i++) await sleep(500);
    assert.deepEqual(await seen(tools.socket), first);
  });
});
