import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { COSIGN_TITLE, ENGINE_TITLE, main, newer } from './host-tools.mjs';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const NOW = Date.parse('2026-12-23T12:00:00Z');
const env = { GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', ENGINE_URL: 'https://engine.example', ENGINE_IMAGE: 'o/engine' };
const cosignEnv = 'COSIGN_VERSION=v3.1.7\n';

/** Runs both checks against stand-ins; returns the issue calls, the log and the result. */
async function run({ latest = 'v3.1.7', running = NEW, created = '2026-12-23T01:00:00Z', open = [], health, startedAt = '2026-12-23T01:10:00Z' } = {}) {
  const calls = [];
  const lines = [];
  const fetchFn = async (input, init = {}) => {
    const url = String(input);
    const reply = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    if (init.method) {
      calls.push([init.method, url, JSON.parse(init.body)]);
      return reply({});
    }
    if (url.endsWith('/releases/latest')) return latest ? reply({ tag_name: latest }) : reply({}, 500);
    if (url.endsWith('cosign_checksums.txt')) return reply(`${'1'.repeat(64)}  cosign-linux-amd64\n${'2'.repeat(64)}  cosign-linux-arm64\n${'3'.repeat(64)}  cosign-linux-arm64.sbom\n`);
    if (url === 'https://engine.example/healthz') return health ? health() : reply({ status: 'degraded', process: { startedAt, revision: running } }, 503);
    if (url.startsWith('https://ghcr.io/token')) return reply({ token: 'x' });
    if (url.endsWith('/manifests/main')) return reply({ manifests: [{ digest: 'sha256:att', platform: { os: 'unknown' } }, { digest: 'sha256:amd', platform: { os: 'linux' } }] });
    if (url.endsWith('/manifests/sha256:amd')) return reply({ config: { digest: 'sha256:cfg' } });
    if (url.endsWith('/blobs/sha256:cfg')) return reply({ created, config: { Labels: { 'org.opencontainers.image.revision': NEW } } });
    if (url.includes('/issues?')) return reply(open);
    throw new Error(`unexpected ${url}`);
  };
  const log = { log: (l) => lines.push(l), error: (l) => lines.push(l) };
  const ok = await main({ env, fetchFn, now: NOW, cosignEnv, log });
  return { calls, lines, ok };
}

test('versions compare by number', () => {
  assert.equal(newer('v3.10.0', 'v3.9.9'), true);
  assert.equal(newer('v3.1.7', 'v3.1.7'), false);
  assert.equal(newer('v3.1.7', 'v4.0.0'), false);
  assert.throws(() => newer('latest', 'v3.1.7'));
});

test('all current: no issue', async () => {
  assert.deepEqual(await run(), { calls: [], lines: ['cosign: ok', 'engine: ok'], ok: true });
});

test('a newer cosign opens one issue with the lines to change', async () => {
  const { calls } = await run({ latest: 'v3.2.0' });
  assert.equal(calls.length, 1);
  const [method, url, { title, body }] = calls[0];
  assert.deepEqual([method, url, title], ['POST', 'https://api.github.com/repos/o/r/issues', COSIGN_TITLE]);
  assert.match(body, new RegExp(`COSIGN_VERSION=v3.2.0\nCOSIGN_SHA256_AMD64=${'1'.repeat(64)}\nCOSIGN_SHA256_ARM64=${'2'.repeat(64)}\n`));
});

test('an engine behind the newest image opens an issue, after an hour', async () => {
  const { calls } = await run({ running: OLD });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2].title, ENGINE_TITLE);
  assert.match(calls[0][2].body, /runs `sha-aaaaaaa`, started 2026-12-23T01:10:00Z; the newest published image is `sha-bbbbbbb`/);
  assert.deepEqual((await run({ running: OLD, created: '2026-12-23T11:30:00Z' })).lines, ['cosign: ok', 'engine: unknown']);
});

test('an engine from before the check, or from before a rebuild of its commit, is behind too', async () => {
  const old = await run({ health: () => new Response('{"process":{"startedAt":"2026-12-01T00:00:00Z"}}') });
  assert.match(old.calls[0][2].body, /^The engine runs a build from before server#375; /);
  assert.equal((await run({ startedAt: '2026-12-22T00:00:00Z' })).lines[1], 'engine: opened');
});

test('an open issue is not opened twice, and is closed once it is over', async () => {
  const open = [{ number: 7, title: ENGINE_TITLE }, { number: 8, title: COSIGN_TITLE }];
  const bad = { running: OLD, latest: 'v3.2.0' };
  const bodies = Object.fromEntries((await run(bad)).calls.map(([, , i]) => [i.title, i.body]));
  const current = open.map((i) => ({ ...i, body: bodies[i.title].replaceAll('\n', '\r\n') }));
  assert.deepEqual((await run({ ...bad, open: current })).calls, []);
  // Its text follows the newest release and image.
  const { calls } = await run({ ...bad, latest: 'v3.3.0', open: current });
  assert.equal(calls.length, 1);
  assert.deepEqual([calls[0][0], calls[0][1].split('/').at(-1)], ['PATCH', '8']);
  assert.match(calls[0][2].body, /v3\.3\.0/);
  assert.deepEqual((await run({ open })).calls.map(([m, u]) => [m, u.split('/').at(-1)]), [['PATCH', '8'], ['PATCH', '7']]);
});

test('an engine that does not answer or does not say its commit changes no issue', async () => {
  const open = [{ number: 7, title: ENGINE_TITLE }];
  for (const health of [() => { throw new TypeError('down'); }, () => new Response('<html>'), () => new Response('{"process":{"revision":null}}')]) {
    assert.deepEqual(await run({ health, open }), { calls: [], lines: ['cosign: ok', 'engine: unknown'], ok: true });
  }
});

test('one failing check fails the run but not the other check', async () => {
  const { calls, ok, lines } = await run({ latest: null, running: OLD });
  assert.equal(ok, false);
  assert.equal(calls.length, 1);
  assert.match(lines[0], /^::error::cosign: api.github.com: HTTP 500/);
});

test('deploy/cosign.env has a version and two checksums', () => {
  const file = readFileSync(new URL('../../deploy/cosign.env', import.meta.url), 'utf8');
  assert.match(file, /^COSIGN_VERSION=v\d+\.\d+\.\d+$/m);
  assert.equal(file.match(/^COSIGN_SHA256_(AMD64|ARM64)=[0-9a-f]{64}$/gm)?.length, 2);
});
