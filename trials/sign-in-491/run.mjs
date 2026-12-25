/** node run.mjs node|worker [first port]: everything of one trial on this computer. */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine } from './shared/engine.mjs';
import { random } from './shared/lib.mjs';
import { createOffice } from './shared/office.mjs';

const DAY = 86400;
export async function start(kind, base, ttl = { access: 3600, idle: 30 * DAY, longest: 365 * DAY }) {
  const inside = [0, 1, 2].map((n) => `http://localhost:${base + n}`);
  /** The Node trial can run behind https addresses that lead here: TRIAL_PUBLIC=https://sign-in…,https://office…,https://engine… */
  const [issuer, officeUrl, engineUrl] = kind === 'node' && process.env.TRIAL_PUBLIC ? process.env.TRIAL_PUBLIC.split(',') : inside;
  const resources = [`${engineUrl}/mcp`, `${engineUrl}/other`];
  const secret = random();
  const listen = (handler, port) => new Promise((ok, no) => { const s = createServer(handler).once('error', no).listen(port, '127.0.0.1', () => ok(s)); });
  const dir = mkdtempSync(join(tmpdir(), 'sign-in-trial-'));
  const servers = [];
  let lookUp, onEnd, dump, stopService, child, provider;

  if (kind === 'node') {
    const { createStore, createService } = await import('./node/service.mjs');
    const store = createStore(join(dir, 'store.sqlite'));
    const { server, provider: p } = createService({ issuer, office: officeUrl, officeInside: `http://127.0.0.1:${base + 1}`, secret, resources, store, ttl });
    await new Promise((ok, no) => { server.once('error', no).listen(base, '127.0.0.1', ok); });
    servers.push(server);
    provider = p;
    lookUp = async (token, resource) => store.lookUp(token, resource);
    onEnd = async (id) => store.endConnection(id);
    dump = async () => store.dump();
    stopService = () => store.close();
  } else {
    const vars = { ISSUER: issuer, OFFICE: officeUrl, RESOURCES: resources.join(','), SECRET: secret, TTL: [ttl.access, ttl.idle, ttl.longest].join(',') };
    child = spawn('node_modules/.bin/wrangler', ['dev', '--config', 'worker/wrangler.jsonc', '--port', String(base), '--ip', 'localhost', '--inspector-port', String(base + 5), '--persist-to', dir, '--show-interactive-dev-session=false', ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])],
      { cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } });
    let out = '';
    await new Promise((ok, no) => {
      const see = (d) => { out += d; if (process.env.VERBOSE) process.stderr.write(d); if (/Ready on/.test(out)) ok(); };
      child.stdout.on('data', see); child.stderr.on('data', see);
      child.once('exit', (c) => no(new Error(`wrangler ended (${c})\n${out}`)));
    });
    const ask = (path, body) => fetch(issuer + path, { method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    // The engine asks the Worker about a token. The answer is only a connection; the engine checks that itself.
    lookUp = async (token, resource) => { const r = await ask('/internal/token', { token, resource }); return r.ok ? r.json() : null; };
    onEnd = async (id) => { await ask('/internal/end', { connection: id }); };
    dump = async () => (await ask('/internal/dump', {})).text();
  }
  const office = createOffice({ origin: officeUrl, secret, serviceReturn: (request) => (kind === 'node' ? `${issuer}/connect/${request}/done` : `${issuer}/connect/done?state=${request}`), onEnd });
  servers.push(await listen(office.handler, base + 1));
  servers.push(await listen(createEngine({ issuer, origin: engineUrl, lookUp, live: office.live }), base + 2));
  const stop = async () => {
    for (const s of servers) { s.close(); s.closeAllConnections(); }
    if (child) { const gone = new Promise((ok) => { child.once('exit', ok); }); child.kill('SIGTERM'); await gone; }
    stopService?.();
    rmSync(dir, { recursive: true, force: true });
  };
  return { kind, issuer, officeUrl, engineUrl, resources, secret, office, provider, servers, dump, stop };
}

if (import.meta.main) {
  const t = await start(process.argv[2] ?? 'node', Number(process.argv[3] ?? (process.argv[2] === 'worker' ? 4920 : 4910)));
  console.log(`MCP address: ${t.resources[0]}\nsign-in service: ${t.issuer}\nOffice (stand-in): ${t.officeUrl}\nCtrl-C ends everything and deletes the data.`);
  const quit = async () => { await t.stop(); process.exit(0); };
  process.once('SIGINT', quit).once('SIGTERM', quit);
}
