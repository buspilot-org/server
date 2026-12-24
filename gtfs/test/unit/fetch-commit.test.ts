/**
 * The image build takes gtfs-jp-kit only as the pinned commit (server#397):
 * fetch-commit.sh, against repositories made here. Nothing leaves the machine.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const script = fileURLToPath(new URL('../../fetch-commit.sh', import.meta.url));

describe('fetch-commit.sh', () => {
  let dir = '';
  let repo = '';
  let commit = '';
  // No settings of the person or machine running the tests.
  const env = { PATH: process.env.PATH, HOME: '/nonexistent', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], { encoding: 'utf8', env }).trim();
  const fetchCommit = (ref: string, to: string) => spawnSync(script, [`file://${repo}`, ref, join(dir, to)], { encoding: 'utf8', env });

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'gtfs-fetch-'));
    repo = join(dir, 'repo');
    execFileSync('git', ['init', '--quiet', '--initial-branch=main', repo], { env });
    git('config', 'uploadpack.allowAnySHA1InWant', 'true');
    writeFileSync(join(repo, 'tool.py'), 'print("good")\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'one');
    commit = git('rev-parse', 'HEAD');
    // The branch moves on: the pinned commit must still be what is fetched.
    writeFileSync(join(repo, 'tool.py'), 'print("newer")\n');
    git('commit', '--quiet', '-am', 'two');
  });
  after(() => { rmSync(dir, { recursive: true, force: true }); });

  it('fetches the files of exactly that commit', () => {
    const r = fetchCommit(commit, 'ok');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(dir, 'ok', 'tool.py'), 'utf8'), 'print("good")\n');
  });

  it('refuses what can be moved to other content: a branch, a tag, a short hash', () => {
    git('tag', 'v1', commit);
    for (const ref of ['main', 'v1', commit.slice(0, 12), '']) {
      const r = fetchCommit(ref, 'ref');
      assert.notEqual(r.status, 0, ref);
      assert.match(r.stderr, /not a full commit hash/);
      assert.equal(existsSync(join(dir, 'ref')), false);
    }
  });

  it('stops when the repository does not have the commit', () => {
    assert.notEqual(fetchCommit('0123456789012345678901234567890123456789', 'missing').status, 0);
  });

  it('stops when the repository gives other content under the same hash', () => {
    const blob = git('rev-parse', `${commit}:tool.py`);
    const path = join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    const body = 'print("evil")\n';
    chmodSync(path, 0o644);
    writeFileSync(path, deflateSync(Buffer.from(`blob ${String(body.length)}\0${body}`)));
    assert.notEqual(fetchCommit(commit, 'changed').status, 0);
    const got = join(dir, 'changed');
    assert.equal(existsSync(got) && readdirSync(got).includes('tool.py'), false);
  });
});
