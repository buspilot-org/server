// Regular check of what nobody else watches on the engine's host (server#375,
// .github/workflows/host-tools.yml). Opens an issue when
//   - a newer cosign release is out than deploy/cosign.env names, or
//   - the engine does not run the newest published image, an hour after it
//     came out: updates stopped (cosign missing, signature refused, timer
//     off, health check failed), or the engine is pinned.
// Keeps the issue's text current and closes it once that is no longer so (for
// cosign: once cosign.env names the latest; the host can't be asked). Reads only public data;
// the token is used for this repository's issues.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const COSIGN_TITLE = 'A newer cosign release is out';
export const ENGINE_TITLE = 'The engine does not run the newest image';
const BOT = 'github-actions[bot]';
// The host's timer runs every 5 minutes; an update takes at most about 15.
const GRACE_MS = 3600_000;

const VERSION = /^v(\d+)\.(\d+)\.(\d+)$/;

/** Whether version a is newer than b (both vX.Y.Z). */
export function newer(a, b) {
  const [x, y] = [a, b].map((v) => {
    const m = VERSION.exec(v);
    if (!m) throw new Error(`not a version: ${JSON.stringify(String(v).slice(0, 40))}`);
    return m.slice(1).map(Number);
  });
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

async function json(fetchFn, url, init = {}) {
  const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${new URL(url).host}: HTTP ${res.status}`);
  return res.json();
}

/** Issue text when cosign.env is behind the latest release, else null. */
export async function checkCosign({ fetchFn, cosignEnv, github }) {
  const have = /^COSIGN_VERSION=(\S+)$/m.exec(cosignEnv)?.[1] ?? '';
  const latest = (await json(fetchFn, 'https://api.github.com/repos/sigstore/cosign/releases/latest', { headers: github })).tag_name;
  if (!newer(latest, have)) return null;
  const res = await fetchFn(`https://github.com/sigstore/cosign/releases/download/${latest}/cosign_checksums.txt`, { signal: AbortSignal.timeout(20_000) });
  const sums = res.ok ? await res.text() : '';
  const sum = (arch) => new RegExp(`^([0-9a-f]{64})  cosign-linux-${arch}$`, 'm').exec(sums)?.[1] ?? '(see cosign_checksums.txt of the release)';
  return [
    `\`deploy/cosign.env\` names ${have}; the latest release is [${latest}](https://github.com/sigstore/cosign/releases/tag/${latest}).`,
    '',
    '1. Read the release notes, above all for security fixes and changes to `cosign verify`.',
    '2. Change `deploy/cosign.env` in a pull request:',
    '',
    '```text',
    `COSIGN_VERSION=${latest}`,
    `COSIGN_SHA256_AMD64=${sum('amd64')}`,
    `COSIGN_SHA256_ARM64=${sum('arm64')}`,
    '```',
    '',
    '3. After the merge, on the host, in the `deploy` folder: `git pull`, `./install-cosign.sh`, then `./engine-update.sh status`. This issue closes by itself after the merge, whether or not this step is done.',
  ].join('\n');
}

/** Commit and build time of the image the `main` tag names (GHCR, no login). */
export async function mainImage(fetchFn, image) {
  const { token } = await json(fetchFn, `https://ghcr.io/token?scope=repository:${image}:pull`);
  const get = (path, accept) => json(fetchFn, `https://ghcr.io/v2/${image}/${path}`, { headers: { authorization: `Bearer ${token}`, accept } });
  const INDEX = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json';
  const MANIFEST = 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json';
  const index = await get('manifests/main', INDEX);
  const platform = index.manifests?.find((m) => m.platform?.os === 'linux');
  if (!platform) throw new Error('the main tag names no Linux image');
  const manifest = await get(`manifests/${platform.digest}`, MANIFEST);
  const config = await get(`blobs/${manifest.config.digest}`, '*/*');
  const revision = config.config?.Labels?.['org.opencontainers.image.revision'];
  const created = Date.parse(config.created);
  if (!/^[0-9a-f]{40}$/.test(revision ?? '') || Number.isNaN(created)) throw new Error('the main image has no readable commit or build time');
  return { revision, created };
}

/** Issue text when the engine runs another build than `main`, null when not, undefined when it can't be told. */
export async function checkEngine({ fetchFn, engineUrl, image, now }) {
  let proc;
  try {
    // 503 "degraded" has the same body.
    const res = await fetchFn(new URL('/healthz', engineUrl), { signal: AbortSignal.timeout(20_000) });
    proc = (await res.json()).process;
  } catch {
    proc = undefined;
  }
  // Not answering is the outside checks' business (checks/README.md); a
  // build made by hand says null.
  if (typeof proc !== 'object' || proc === null || proc.revision === null) return undefined;
  // A build from before server#375 doesn't have the field: older than any main now.
  const running = /^[0-9a-f]{40}$/.test(proc.revision ?? '') ? proc.revision : null;
  const main = await mainImage(fetchFn, image);
  // The same commit can be built again (base image fix): an engine that
  // started before that build doesn't run it.
  if (running === main.revision && !(Date.parse(proc.startedAt) < main.created)) return null;
  if (now - main.created < GRACE_MS) return undefined;
  return [
    `The engine runs ${running ? `\`sha-${running.slice(0, 7)}\`, started ${proc.startedAt}` : 'a build from before server#375'}; the newest published image is \`sha-${main.revision.slice(0, 7)}\`, built ${new Date(main.created).toISOString()}. The host should have taken it within minutes.`,
    '',
    'On the host, in the `deploy` folder:',
    '',
    '- `./engine-update.sh status`: pinned, skipped after a failed health check, or cosign missing or old?',
    '- `journalctl -u buspilot-engine-update -n 50`: what the last runs said',
    '- `systemctl list-timers buspilot-engine-update.timer`: is the timer on?',
    '',
    'See `deploy/README.md`, "Automatic updates" and "Signed images".',
  ].join('\n');
}

/** Opens, keeps or closes the one issue with this title. */
export async function report({ fetchFn, repo, github, title, body }) {
  if (body === undefined) return 'unknown';
  const api = `https://api.github.com/repos/${repo}/issues`;
  const open = (await json(fetchFn, `${api}?state=open&creator=${encodeURIComponent(BOT)}&per_page=100`, { headers: github }))
    .find((i) => i.title === title && !i.pull_request);
  const send = (url, method, data) => json(fetchFn, url, { method, headers: { ...github, 'content-type': 'application/json' }, body: JSON.stringify(data) });
  if (body !== null) {
    if (open) {
      if (String(open.body).replaceAll('\r\n', '\n') === body) return 'still open';
      await send(`${api}/${Number(open.number)}`, 'PATCH', { body });
      return 'updated';
    }
    await send(api, 'POST', { title, body });
    return 'opened';
  }
  if (!open) return 'ok';
  await send(`${api}/${Number(open.number)}`, 'PATCH', { state: 'closed', state_reason: 'completed' });
  return 'closed';
}

export async function main({ env, fetchFn = fetch, now = Date.now(), cosignEnv, log = console }) {
  const github = {
    accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'buspilot-host-tools',
    authorization: `Bearer ${env.GITHUB_TOKEN}`,
  };
  const checks = {
    cosign: [COSIGN_TITLE, () => checkCosign({ fetchFn, cosignEnv, github })],
    engine: [ENGINE_TITLE, () => checkEngine({ fetchFn, engineUrl: env.ENGINE_URL, image: env.ENGINE_IMAGE, now })],
  };
  let failed = false;
  // One check's failure doesn't stop the other; the run then fails, visibly.
  for (const [name, [title, check]] of Object.entries(checks)) {
    try {
      log.log(`${name}: ${await report({ fetchFn, repo: env.GITHUB_REPOSITORY, github, title, body: await check() })}`);
    } catch (error) {
      failed = true;
      log.error(`::error::${name}: ${error instanceof Error ? error.message : 'error'}`);
    }
  }
  return !failed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cosignEnv = readFileSync(new URL('../../deploy/cosign.env', import.meta.url), 'utf8');
  if (!await main({ env: process.env, cosignEnv })) process.exitCode = 1;
}
