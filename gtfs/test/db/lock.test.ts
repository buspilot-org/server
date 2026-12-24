/**
 * One import at a time (server#400), against a local database: a second run
 * finds the lock taken and does nothing, a run that crashed or went silent
 * does not block the next one, and a run that lost its lock stops and says so.
 *
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:55322/postgres npm run test:db
 *
 * LOCK_TEST_URL: another address of the same database for the runs under test,
 * e.g. a pooler in session or transaction mode.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { after, afterEach, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { ImportLock, ImportLockLost } from '../../src/lock.ts';
import type { ImportLockOptions } from '../../src/lock.ts';
import { silentLogger } from '../../src/log.ts';
import { asOnlyImport } from '../../src/main.ts';

const databaseUrl = process.env.DATABASE_URL;
const runUrl = process.env.LOCK_TEST_URL ?? databaseUrl ?? '';
const NAME = 'test_gtfs_import';

describe('import lock (database)', { skip: databaseUrl ? false : 'DATABASE_URL not set' }, () => {
  let admin: postgres.Sql;
  const open: ImportLock[] = [];

  async function take(options: ImportLockOptions = {}): Promise<ImportLock | null> {
    const lock = await ImportLock.take(runUrl, silentLogger, { name: NAME, ...options });
    if (lock) open.push(lock);
    return lock;
  }

  /** The database connections that have the test's lock. */
  const holders = async () => (await admin<{ pid: number }[]>`
    select pid from pg_locks where locktype = 'advisory' and granted and objsubid = 1
       and ((classid::bigint << 32) | objid::bigint) = hashtextextended(${NAME}, 0)`).map((r) => r.pid);

  async function untilFree(ms: number): Promise<number> {
    const start = Date.now();
    while ((await holders()).length > 0) {
      assert.ok(Date.now() - start < ms, `still locked after ${String(ms)} ms`);
      await sleep(50);
    }
    return Date.now() - start;
  }

  before(() => { admin = postgres(databaseUrl ?? '', { max: 1, onnotice: () => undefined }); });
  afterEach(async () => {
    for (const lock of open.splice(0)) await lock.release();
    await untilFree(5000);
  });
  after(async () => { await admin.end(); });

  it('a second run finds it taken; after the first it is free', async () => {
    const first = await take();
    assert.ok(first);
    assert.equal(await take(), null);
    await first.confirm();
    await first.release();
    assert.ok(await take());
  });

  it('a second import does nothing and says so, and its outcome is not success', async () => {
    const first = await take();
    assert.ok(first);
    const warnings: string[] = [];
    let ran = false;
    const log = { ...silentLogger, warn: (m: string) => { warnings.push(m); } };
    const work = () => { ran = true; return Promise.resolve(true); };
    assert.equal(await asOnlyImport(runUrl, log, work, NAME), 'busy');
    assert.equal(ran, false);
    assert.deepEqual(warnings, ['another import is running: nothing done, nothing changed']);
    await first.release();
    assert.equal(await asOnlyImport(runUrl, log, work, NAME), 'ok');
    assert.equal(ran, true);
  });

  it('an import that fails gives it back', async () => {
    assert.equal(await asOnlyImport(runUrl, silentLogger, () => Promise.reject(new Error('no')), NAME), 'failed');
    assert.deepEqual(await holders(), []);
  });

  it('a run in another process that is killed does not block the next one', async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../hold-lock.ts', import.meta.url)), NAME], {
      env: { PATH: process.env.PATH, DATABASE_URL: runUrl }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    const [line] = await once(child.stdout, 'data') as [Buffer];
    assert.equal(line.toString().trim(), 'held');
    assert.equal(await take(), null);
    child.kill('SIGKILL');
    await untilFree(5000);
    assert.ok(await take());
  });

  it('a run that went silent without closing its connection loses it after a while, and notices', async () => {
    const silent = await take({ beatMs: 60_000, silentMs: 1000 });
    assert.ok(silent);
    assert.equal(await take(), null);
    const ms = await untilFree(5000);
    assert.ok(ms > 500, `free after ${String(ms)} ms`);
    assert.ok(await take());
    await assert.rejects(silent.confirm(), ImportLockLost);
    assert.equal(silent.signal.aborted, true);
  });

  it('a long run keeps it by asking', async () => {
    const lock = await take({ beatMs: 200, silentMs: 1000 });
    assert.ok(lock);
    await sleep(2500);
    await lock.confirm();
    assert.equal(await take(), null);
  });

  it('a run whose connection breaks is told, also if it does not ask, and does not get it back', async () => {
    const lock = await take({ beatMs: 200 });
    assert.ok(lock);
    for (const pid of await holders()) await admin`select pg_terminate_backend(${pid})`;
    await untilFree(5000);
    const deadline = Date.now() + 5000;
    while (!lock.signal.aborted && Date.now() < deadline) await sleep(50);
    assert.ok(lock.signal.reason instanceof ImportLockLost);
    await assert.rejects(lock.confirm(), ImportLockLost);
    assert.deepEqual(await holders(), []);
  });
});
