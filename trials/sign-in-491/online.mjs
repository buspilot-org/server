/**
 * node online.mjs: the Node trial behind three temporary public addresses, to connect Claude on the web and
 * ChatGPT. EVERYBODY WHO KNOWS THE ADDRESSES CAN SIGN IN: invented data only, and only while somebody watches.
 *
 * Ctrl-C (or SIGTERM) closes everything and checks from here that the addresses no longer lead here. The same
 * happens by itself after MINUTES (60). SIGUSR2 ends all connections, as "End" in Office would. If this
 * program is killed, a second small process ends the tunnels within seconds.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { start } from './run.mjs';

const BASE = Number(process.env.TRIAL_BASE ?? 4910);
const MINUTES = Math.min(60, Number(process.env.MINUTES ?? 60) || 60);
const PARTS = ['sign-in', 'office', 'engine'];
const say = (...x) => console.log(new Date().toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo' }), ...x);
const sleep = (ms) => new Promise((ok) => { setTimeout(ok, ms); });
/** What outsiders send goes into the log: one line, short. */
const clean = (s) => String(s ?? '?').replace(/[^\x20-\x7e]/g, '?').slice(0, 80);

// An empty home: the tunnel program finds no account and no settings, so it can only open an address by chance name.
const home = mkdtempSync(join(tmpdir(), 'sign-in-trial-home-'));
const END = Date.now() + MINUTES * 60_000;
const mark = `/${randomUUID()}`; // asked for through the public addresses; whether it arrives here shows if they are open
const seen = new Set();
const tunnels = [];
const addresses = [];
let trial, closing;

/** What the tunnels lead to. It holds the ports from before they open until after they are closed. */
const fronts = PARTS.map((_, n) => createServer((req, res) => {
  if (req.url === mark) { seen.add(n); return res.writeHead(204).end(); }
  if (!trial || closing) return res.writeHead(503).end();
  const path = clean(req.url.split('?')[0].replace(/^\/(connect|auth)\/[^/]+/, '/$1/...')); // no codes, tickets or tokens
  res.once('finish', () => say(PARTS[n], req.method, path, res.statusCode, `[${clean(req.headers['user-agent'])}]`));
  trial.servers[n].emit('request', req, res);
}));

function openTunnel(n) {
  const p = spawn(process.env.CLOUDFLARED ?? 'cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${BASE + n}`], { env: { PATH: process.env.PATH, HOME: home }, stdio: ['ignore', 'ignore', 'pipe'] });
  tunnels.push(p);
  return new Promise((ok, no) => {
    let out = '';
    const late = setTimeout(() => no(new Error(`no address for ${PARTS[n]} after 40 seconds\n${out}`)), 40_000);
    p.stderr.on('data', (d) => {
      if (out.length < 20_000) out += d;
      const address = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/.exec(out)?.[0];
      if (address && /Registered tunnel connection/.test(out)) { clearTimeout(late); addresses[n] = address; ok(); }
    });
    p.once('error', no);
    p.once('exit', (c) => { clearTimeout(late); no(new Error(`the tunnel for ${PARTS[n]} ended (${c})\n${out}`)); if (!closing) { say(`the tunnel for ${PARTS[n]} ended`); void close(1); } });
  });
}

/** true: the address leads here. false: Cloudflare says that there is nothing. null: could not be asked. */
const leadsHere = async (n) => {
  seen.delete(n);
  let status = null;
  try { status = (await fetch(addresses[n] + mark, { signal: AbortSignal.timeout(8000), redirect: 'manual' })).status; } catch { /* no connection */ }
  return seen.has(n) || (status === null ? null : false);
};

function close(code = 0) {
  closing ??= (async () => {
    say('closing');
    await Promise.all(tunnels.map((p) => p.exitCode !== null || p.signalCode !== null || !p.pid ? null : new Promise((ok) => {
      const hard = setTimeout(() => p.kill('SIGKILL'), 5000);
      p.once('exit', () => { clearTimeout(hard); ok(); }); p.kill('SIGTERM');
    })));
    say(`tunnel programs ended: ${tunnels.length}`);
    await trial?.stop();
    rmSync(home, { recursive: true, force: true });
    let open = false;
    for (const n of PARTS.keys()) {
      if (!addresses[n]) { say(`${PARTS[n]}: no address was reported`); continue; }
      let here = true;
      for (let i = 0; i < 12 && here; i += 1) { here = await leadsHere(n); if (here) await sleep(5000); }
      open ||= here;
      say(`${PARTS[n]}: ${addresses[n]} ${here ? 'STILL LEADS HERE' : here === false ? 'closed (Cloudflare answers that nothing is there)' : 'closed here, but it could not be asked from outside: no connection'}`);
    }
    process.exit(open ? 2 : code);
  })();
  return closing;
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT']) process.on(s, () => { void close(); });
for (const s of ['uncaughtException', 'unhandledRejection']) process.on(s, (e) => { say('FAILED', e?.stack ?? e); void close(1); });
process.on('exit', () => { for (const p of tunnels) p.kill('SIGKILL'); });
process.on('SIGUSR2', async () => {
  const all = [...trial?.office.connections ?? []].filter(([, c]) => c.state !== 'ended');
  for (const [id, c] of all) { await trial.office.end(id); say('EVENT connection ended:', clean(c.assistant), c.person, c.operator); }
  if (!all.length) say('EVENT no connection to end');
});

try {
  for (const [n, s] of fronts.entries()) await new Promise((ok, no) => { s.once('error', no).listen(BASE + n, '127.0.0.1', ok); });
  // By the clock, not by a timer: a computer that sleeps stops timers.
  setInterval(() => { if (Date.now() > END && !closing) { say('the time is over'); void close(); } }, 1000);
  const opening = PARTS.map((_, n) => openTunnel(n));
  // Ends the tunnels when this program is gone, however it ended, or half a minute after the time.
  spawn('sh', ['-c', 'while kill -0 "$1" 2>/dev/null && [ "$(date +%s)" -lt "$2" ]; do sleep 2; done; shift 2; kill "$@" 2>/dev/null', 'watch', process.pid, Math.ceil(END / 1000) + 30, ...tunnels.map((p) => p.pid).filter(Boolean)].map(String), { detached: true, stdio: 'ignore' }).unref();
  await Promise.all(opening);
  if (closing) await closing;
  process.env.TRIAL_PUBLIC = addresses.join(',');
  // A token lasts only 5 minutes here, so that a renewal can be seen.
  trial = await start('node', BASE + 5, { access: 300, idle: 30 * 86400, longest: 365 * 86400 });
  const who = (ctx) => clean(ctx.oidc?.client?.clientName ?? ctx.oidc?.client?.clientId);
  trial.provider
    .on('registration_create.success', (_ctx, client) => say('EVENT older registration:', clean(client.clientName), client.redirectUris.map(clean).join(' ')))
    .on('grant.success', (ctx) => say('EVENT tokens given:', clean(ctx.oidc.params.grant_type), who(ctx), ctx.oidc.client.clientIdMetadataDocument ? '(newest registration)' : '(older registration)'));
  for (const name of ['registration_create.error', 'authorization.error', 'grant.error']) trial.provider.on(name, (ctx, e) => say('EVENT', name, who(ctx), clean(e.message), clean(e.error_description)));
  // A name that this computer looks up too early stays unknown to it for minutes. So first ask elsewhere if it exists.
  const dns = new Resolver({ timeout: 3000, tries: 1 });
  dns.setServers(['1.1.1.1']);
  for (const a of process.env.TRIAL_DNS === 'off' ? [] : addresses) {
    for (let i = 0; i < 30 && !(await dns.resolve4(new URL(a).hostname).catch(() => [])).length; i += 1) await sleep(2000);
  }
  await sleep(10_000);
  for (const n of PARTS.keys()) {
    let here = null;
    for (let i = 0; i < 40 && !here; i += 1) { here = await leadsHere(n); if (!here) await sleep(3000); }
    if (!here) throw new Error(`${addresses[n]} (${PARTS[n]}) does not lead here`);
  }
  say(`READY until ${new Date(END).toLocaleTimeString('ja-JP', { timeZone: 'Asia/Tokyo' })} JST. MCP address: ${trial.resources[0]}  Office (stand-in): ${trial.officeUrl}  pid ${process.pid}`);
} catch (e) {
  if (!closing) { say('FAILED', e.message); await close(1); }
}
