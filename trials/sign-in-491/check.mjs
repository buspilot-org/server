/** node check.mjs node|worker [flow|lives]: the same checks for both trials. Prints one line per check. */
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { start } from './run.mjs';
import { random, signTicket } from './shared/lib.mjs';

const kind = process.argv[2];
const part = process.argv[3] ?? 'flow';
const base = { node: 4930, worker: 4950 }[kind] + (part === 'lives' ? 10 : 0) + (process.env.TRIAL_PUBLIC ? 40 : 0);
const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata';
const CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const CHATGPT = 'https://chatgpt.com/oauth/client.json';
// With TRIAL_PUBLIC: stands for the proxy with https in front, so that this shape can be checked without being online.
const outside = (process.env.TRIAL_PUBLIC ?? '').split(',').filter(Boolean);
const fetch = (url, init = {}) => {
  const u = new URL(url); const n = outside.indexOf(u.origin);
  return n < 0 ? globalThis.fetch(url, init) : globalThis.fetch(`http://localhost:${base + n}${u.pathname}${u.search}`, { ...init, headers: { ...init.headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': u.host } });
};
const sleep = (ms) => new Promise((ok) => { setTimeout(ok, ms); });

/** A browser: cookies by host (not by port, as in real ones) and path. */
class Browser {
  jar = [];
  async go(url, init = {}) {
    const u = new URL(url);
    const cookie = this.jar.filter((c) => c.host === u.hostname && (u.pathname === c.path || u.pathname.startsWith(c.path.endsWith('/') ? c.path : `${c.path}/`))).map((c) => `${c.name}=${c.value}`).join('; ');
    const r = await fetch(url, { redirect: 'manual', ...init, headers: { ...init.headers, ...(cookie ? { cookie } : {}) } });
    for (const line of r.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(/;\s*/);
      const name = pair.slice(0, pair.indexOf('='));
      const a = Object.fromEntries(attrs.map((x) => { const [k, v = ''] = x.split('='); return [k.toLowerCase(), v]; }));
      const path = a.path || '/';
      this.jar = this.jar.filter((c) => !(c.name === name && c.host === u.hostname && c.path === path));
      const gone = a['max-age'] !== undefined ? Number(a['max-age']) <= 0 : a.expires && Date.parse(a.expires) <= Date.now();
      if (!gone) this.jar.push({ name, value: pair.slice(pair.indexOf('=') + 1), host: u.hostname, path });
    }
    return r;
  }
}

const results = [];
function helpers(t, meta) {
  const check = async (name, fn) => {
    try { const note = await fn(); results.push(true); console.log(`${kind}  ok    ${name}${note ? ` (${note})` : ''}`); } catch (e) { results.push(false); console.log(`${kind}  FAIL  ${name}: ${e.message}`); }
  };
  const is = (got, want, what = '') => { if (got !== want) throw new Error(`${what} expected ${want}, got ${got}`); };
  const [mcpUrl, otherUrl] = t.resources;

  const begin = (o = {}) => {
    const verifier = random();
    const redirect = o.redirect ?? 'http://localhost:51234/callback';
    const p = { response_type: 'code', client_id: o.client ?? CLAUDE_CODE, redirect_uri: redirect, state: random(), scope: 'trips:read notices:read', resource: o.resource ?? mcpUrl, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', ...o.params };
    for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k];
    return { url: `${meta.authorization_endpoint}?${new URLSearchParams(p)}`, verifier, redirect, client: p.client_id, state: p.state, resource: p.resource };
  };
  /** Follows the browser from `url` until Office asks, or until it leaves for the assistant. */
  const follow = async (b, url, redirect) => {
    for (let i = 0; i < 12; i += 1) {
      const r = await b.go(url);
      const to = r.headers.get('location');
      if (!to) return { page: await r.text(), status: r.status, url };
      url = new URL(to, url).href;
      if (redirect && url.startsWith(redirect)) return { back: new URL(url).searchParams };
    }
    throw new Error('too many redirects');
  };
  const signIn = (b, as) => b.go(`${t.officeUrl}/login?as=${as}`);
  const answer = async (b, officePage, { operator = 'A', answer: a = 'yes' } = {}) => {
    const ticket = new URL(officePage.url).searchParams.get('ticket');
    const r = await b.go(`${t.officeUrl}/connect`, { method: 'POST', headers: { origin: t.officeUrl, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ticket, operator, answer: a }) });
    return { status: r.status, to: r.headers.get('location'), page: r.headers.get('location') ? '' : await r.text() };
  };
  const token = async (params) => {
    const r = await fetch(meta.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
    return { status: r.status, ...(await r.json()) };
  };
  const swap = (a, code, more = {}) => token({ grant_type: 'authorization_code', code, redirect_uri: a.redirect, client_id: a.client, code_verifier: a.verifier, resource: a.resource, ...more });
  const renew = (a, refresh, more = {}) => token({ grant_type: 'refresh_token', refresh_token: refresh, client_id: a.client, resource: a.resource, ...more });
  const connect = async (o = {}) => {
    const b = o.browser ?? new Browser();
    await signIn(b, o.as ?? 'tanaka');
    const a = begin(o);
    const asked = await follow(b, a.url, a.redirect);
    if (!asked.url?.startsWith(t.officeUrl)) throw new Error(`did not reach Office: ${asked.status} ${asked.page?.slice(0, 200) ?? asked.back}`);
    const yes = await answer(b, asked, o);
    if (!yes.to) throw new Error(`not agreed: ${yes.status}`);
    const end = await follow(b, yes.to, a.redirect);
    if (!end.back?.get('code')) throw new Error(`no code: ${end.status ?? ''} ${end.page?.slice(0, 200) ?? end.back}`);
    is(end.back.get('state'), a.state, 'state'); is(end.back.get('iss'), t.issuer, 'iss');
    const tokens = o.noSwap ? {} : await swap(a, end.back.get('code'));
    if (!o.noSwap && !tokens.access_token) throw new Error(`no token: ${JSON.stringify(tokens)}`);
    return { ...a, b, asked, code: end.back.get('code'), tokens };
  };
  const call = async (access, url = mcpUrl) => {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(access ? { authorization: `Bearer ${access}` } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_operator', arguments: {} } }) });
    return { status: r.status, header: r.headers.get('www-authenticate') ?? '', body: await r.text() };
  };
  const register = async (body) => { const r = await fetch(meta.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };

  return { meta, check, is, mcpUrl, otherUrl, begin, follow, signIn, answer, swap, renew, connect, call, register };
}

async function flow(t, { meta, check, is, mcpUrl, otherUrl, begin, follow, signIn, answer, swap, renew, connect, call, register }) {
  let first;
  await check('newest registration: Claude Code connects, port 51234', async () => {
    first = await connect(); const r = await call(first.tokens.access_token);
    is(r.status, 200, 'MCP'); if (!r.body.includes('tanaka')) throw new Error(r.body);
    if (!first.asked.page.includes('claude.ai')) throw new Error('Office does not show the address');
    return `token valid for ${first.tokens.expires_in} s`;
  });
  await check('newest registration: another port, and 127.0.0.1', async () => {
    is((await call((await connect({ redirect: 'http://localhost:60999/callback' })).tokens.access_token)).status, 200);
    is((await call((await connect({ redirect: 'http://127.0.0.1:43210/callback' })).tokens.access_token)).status, 200);
  });
  for (const [who, client, redirect] of [['Claude', CLAUDE, 'https://claude.ai/api/mcp/auth_callback'], ['ChatGPT', CHATGPT, 'https://chatgpt.com/connector_platform_oauth_redirect']]) {
    await check(`the document that ${who} on the web publishes is accepted`, async () => { is((await call((await connect({ client, redirect })).tokens.access_token)).status, 200); });
  }
  await check('an address that is not in the document is refused', async () => {
    for (const redirect of ['http://localhost:51234/other', 'https://evil.example/callback', 'http://localhost.evil.example/callback']) {
      const r = await follow(new Browser(), begin({ redirect }).url, redirect);
      if (r.back || r.url.startsWith(t.officeUrl)) throw new Error(`accepted: ${redirect}`);
    }
  });
  if (kind === 'worker') console.log('worker  --    a registration address inside our own network: cannot be checked here, Cloudflare\'s network stops it');
  else {
    await check('addresses inside our own network are recognised, also behind a name', async () => {
      const { isOutside } = await import('./node/service.mjs');
      for (const h of ['localhost', '127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '[::1]', '[fd00::1]', '[::ffff:10.1.2.3]', 'does-not-exist.invalid', 'claude.ai:8443']) if (await isOutside(`https://${h}/client.json`)) throw new Error(`taken as outside: ${h}`);
      is(await isOutside(CLAUDE_CODE), true, 'claude.ai');
    });
    await check('no address that a registration names is fetched inside', async () => {
      let hits = 0; const s = createServer((c) => { hits += 1; c.destroy(); }); await new Promise((ok) => { s.listen(0, 'localhost', ok); });
      const inside = `https://localhost:${s.address().port}/x.json`;
      const r = await follow(new Browser(), begin({ client: inside }).url); if (r.url.startsWith(t.officeUrl)) throw new Error('accepted');
      for (const more of [{ sector_identifier_uri: inside, subject_type: 'pairwise' }, { sector_identifier_uri: inside }, { jwks_uri: inside }, { logo_uri: inside }]) await register({ redirect_uris: ['http://localhost:51234/callback'], token_endpoint_auth_method: 'none', ...more });
      s.close(); if (hits) throw new Error(`${hits} connections were made`);
    });
  }
  if (kind === 'node') await check('an ID token, if asked for, is signed with our own key and names only the connection', async () => {
    const x = await connect({ params: { scope: 'openid trips:read notices:read' } }); const [head, body] = x.tokens.id_token.split('.').map((p) => { try { return JSON.parse(Buffer.from(p, 'base64url')); } catch { return null; } });
    if (/CHANGE-ME/.test(head.kid ?? '')) throw new Error('signed with the key from the package');
    is(body.sub, [...t.office.connections.keys()].at(-1), 'sub'); if (JSON.stringify(body).includes('tanaka')) throw new Error('names the person'); is((await call(x.tokens.id_token)).status, 401, 'as access token');
  });
  await check('older registration: works, with the port that was registered', async () => {
    const c = await register({ client_name: 'Claude', redirect_uris: ['http://localhost:51234/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' });
    is(c.status, 201); if (c.client_secret) throw new Error('got a secret');
    const x = await connect({ client: c.client_id }); is((await call(x.tokens.access_token)).status, 200);
    if (x.asked.page.includes('claude.ai') || !x.asked.page.includes('localhost')) throw new Error('Office does not show where the access goes');
  });
  for (const type of [undefined, 'native']) {
    await check(`older registration, application_type ${type ?? 'not given'}: another port later`, async () => {
      const c = await register({ client_name: 'x', redirect_uris: ['http://localhost:51234/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...(type ? { application_type: type } : {}) });
      is((await call((await connect({ client: c.client_id, redirect: 'http://localhost:60999/callback' })).tokens.access_token)).status, 200);
    });
  }
  await check('older registration that names the permissions (MCP Inspector)', async () => {
    const c = await register({ client_name: 'x', redirect_uris: ['http://localhost:51234/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'trips:read notices:read' });
    is((await call((await connect({ client: c.client_id })).tokens.access_token)).status, 200);
  });
  await check('PKCE: without it, or with a wrong verifier, no token', async () => {
    const a = begin({ params: { code_challenge: undefined, code_challenge_method: undefined } });
    const r = await follow(new Browser(), a.url, a.redirect); if (r.url?.startsWith(t.officeUrl)) throw new Error('went on without PKCE');
    const x = await connect({ noSwap: true }); is((await swap(x, x.code, { code_verifier: random() })).error, 'invalid_grant');
  });
  await check('a code works once', async () => { const x = await connect(); is((await swap(x, x.code)).error, 'invalid_grant'); });

  await check('MCP address: no token, rubbish and a wrong token are refused and say where to sign in', async () => {
    for (const x of [undefined, 'x', random()]) { const r = await call(x); is(r.status, 401); if (!r.header.includes('/.well-known/oauth-protected-resource/mcp')) throw new Error(r.header); }
  });
  await check('a token for another address of ours is refused at the MCP address', async () => {
    const x = await connect({ resource: otherUrl });
    is((await call(x.tokens.access_token, otherUrl)).status, 200, 'there'); is((await call(x.tokens.access_token)).status, 401, 'at MCP');
    is((await call(first.tokens.access_token, otherUrl)).status, 401, 'the other way');
    is((await renew(x, x.tokens.refresh_token, { resource: mcpUrl })).error, 'invalid_target', 'renewed for MCP');
  });
  await check('a token for an address that is not ours cannot be asked for', async () => {
    const a = begin({ resource: 'https://other.example/mcp' }); const r = await follow(new Browser(), a.url, a.redirect);
    is(r.back?.get('error'), 'invalid_target');
  });
  await check('a renewal token is no access token', async () => { is((await call(first.tokens.refresh_token)).status, 401); });
  await check('the storage holds no token, code or cookie in clear text', async () => {
    const x = await connect(); const pending = begin(); const pb = new Browser(); const asked = await follow(pb, pending.url); const d = await t.dump();
    if (!d.includes(kind === 'node' ? 'AccessToken' : 'token:')) throw new Error('nothing stored?');
    const officeCookie = (c) => c.name === 'office';
    const ticket = JSON.parse(Buffer.from(new URL(asked.url).searchParams.get('ticket').split('.')[0], 'base64url').toString()).request;
    const secrets = { access: x.tokens.access_token, refresh: x.tokens.refresh_token, code: x.code, request: ticket, ...Object.fromEntries([...x.b.jar, ...pb.jar].filter((c) => !officeCookie(c)).map((c) => [`cookie ${c.name}`, c.value])) };
    for (const [k, v] of Object.entries(secrets)) for (const part of [v, ...v.split(':').slice(2)]) if (part && d.includes(part)) throw new Error(`found: ${k}`);
    return `looked for: ${Object.keys(secrets).join(', ')}`;
  });

  await check('begun in one browser, agreed in another: no token', async () => {
    const mine = new Browser(); const a = begin(); const asked = await follow(mine, a.url);
    const victim = new Browser(); await signIn(victim, 'tanaka');
    const yes = await answer(victim, { url: asked.url }); if (!yes.to) throw new Error('setup');
    const r = await follow(victim, yes.to, a.redirect); if (r.back?.get('code')) throw new Error('the other browser got a code');
    const again = await follow(mine, yes.to.replace(/code=[^&]+/, `code=${random()}`), a.redirect); if (again.back?.get('code')) throw new Error('a made-up code was accepted');
    is([...t.office.connections.values()].at(-1).state, 'agreed', 'the connection'); // never became active
    return `status ${r.status}`;
  });
  await check('a code from Office counts only for its own request', async () => {
    const b = new Browser(); await signIn(b, 'tanaka'); const [a1, a2] = [begin(), begin()];
    const p1 = await follow(b, a1.url); const p2 = await follow(b, a2.url);
    const y1 = await answer(b, p1); const y2 = await answer(b, p2);
    const code1 = new URL(y1.to).searchParams.get('code'); const mixed = new URL(y2.to); mixed.searchParams.set('code', code1);
    if ((await follow(b, mixed.href, a2.redirect)).back?.get('code')) throw new Error('accepted');
  });
  await check('two tabs at the same time both work', async () => {
    const b = new Browser(); await signIn(b, 'tanaka'); const [a1, a2] = [begin(), begin()];
    const p1 = await follow(b, a1.url); const p2 = await follow(b, a2.url);
    for (const [a, p] of [[a2, p2], [a1, p1]]) { const r = await follow(b, (await answer(b, p)).to, a.redirect); if (!r.back?.get('code')) throw new Error(`${r.status} ${r.page?.slice(0, 120)}`); }
  });
  await check('a changed ticket, or one written by somebody else, is refused by Office', async () => {
    const b = new Browser(); await signIn(b, 'tanaka');
    const fake = signTicket({ request: 'x', name: 'Claude', address: 'claude.ai', permissions: [], exp: Date.now() + 9e5 }, 'guess');
    is((await b.go(`${t.officeUrl}/connect?ticket=${fake}`)).status, 400);
    const [body, mac] = new URL((await follow(b, begin().url)).url).searchParams.get('ticket').split('.');
    const changed = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), address: 'evil.example' })).toString('base64url');
    is((await b.go(`${t.officeUrl}/connect?ticket=${body}.${mac}`)).status, 200, 'unchanged'); is((await b.go(`${t.officeUrl}/connect?ticket=${changed}.${mac}`)).status, 400, 'changed');
  });
  await check('cancel in Office: the assistant is told, no token', async () => {
    const b = new Browser(); await signIn(b, 'tanaka'); const a = begin(); const p = await follow(b, a.url);
    const r = await follow(b, (await answer(b, p, { answer: 'no' })).to, a.redirect); is(r.back?.get('error'), 'access_denied'); is(r.back.get('state'), a.state);
  });
  await check('a driver, a card session, and an owner of A for B cannot agree', async () => {
    for (const [as, operator] of [['sato', 'A'], ['card', 'A'], ['yamada', 'B'], ['tanaka', 'B']]) {
      const b = new Browser(); await signIn(b, as); const p = await follow(b, begin().url); is((await answer(b, p, { operator })).status, 403, as);
    }
  });
  await check('nobody is remembered: the same browser is asked again, also as another person', async () => {
    const b = new Browser(); const x = await connect({ browser: b });
    const p = await follow(b, begin().url, x.redirect); if (!p.url?.startsWith(t.officeUrl)) throw new Error('not asked');
    const y = await connect({ browser: b, as: 'suzuki' }); if (!(await call(y.tokens.access_token)).body.includes('suzuki')) throw new Error('wrong person');
    const s = begin({ params: { prompt: 'none' } }); if ((await follow(b, s.url, s.redirect)).back?.get('code')) throw new Error('prompt=none gave a code');
    is((await call(x.tokens.access_token)).status, 200, 'the first connection still');
  });

  const lastConnection = () => [...t.office.connections.keys()].at(-1);
  await check('ending a connection stops access and renewal at once; others go on', async () => {
    const other = await connect(); const x = await connect(); is((await call(x.tokens.access_token)).status, 200);
    const t0 = performance.now(); await t.office.end(lastConnection()); const status = (await call(x.tokens.access_token)).status; const ms = Math.round(performance.now() - t0);
    is(status, 401); is((await renew(x, x.tokens.refresh_token)).error, 'invalid_grant'); is((await call(other.tokens.access_token)).status, 200, 'the other');
    const d = await t.dump(); if (d.includes(lastConnection())) throw new Error('something of it is still stored');
    return `${ms} ms, also counting the call`;
  });
  await check('a connection that was ended before the browser came back stays ended', async () => {
    const b = new Browser(); await signIn(b, 'tanaka'); const a = begin(); const yes = await answer(b, await follow(b, a.url));
    await t.office.end(lastConnection()); if ((await follow(b, yes.to, a.redirect)).back?.get('code')) throw new Error('it came back');
    is(t.office.connections.get(lastConnection()).state, 'ended');
  });
  await check('a person who becomes a driver: access and renewal stop', async () => {
    const { PEOPLE } = await import('./shared/office.mjs'); const x = await connect({ as: 'suzuki' });
    PEOPLE.suzuki.roles.A = 'driver';
    try { is((await call(x.tokens.access_token)).status, 401); is((await renew(x, x.tokens.refresh_token)).error, 'invalid_grant'); } finally { PEOPLE.suzuki.roles.A = 'editor'; }
  });
  await check('the assistant can sign out itself (revocation)', async () => {
    const x = await connect(); const r = await fetch(meta.revocation_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: x.tokens.refresh_token, client_id: x.client }) });
    is(r.status, 200); if (!(await renew(x, x.tokens.refresh_token)).error) throw new Error('renewal still works'); return `access token afterwards: ${(await call(x.tokens.access_token)).status}`;
  });
  await check('renewal gives a new token, and a lost answer can be asked for again', async () => {
    const x = await connect(); const r1 = await renew(x, x.tokens.refresh_token); is(r1.status, 200); if (r1.refresh_token === x.tokens.refresh_token) throw new Error('same token');
    const r2 = await renew(x, x.tokens.refresh_token); is(r2.status, 200, 'second time'); is((await call(r2.access_token)).status, 200);
    const line1 = await renew(x, r1.refresh_token); const line2 = await renew(x, r2.refresh_token);
    if (!line1.error === !line2.error) throw new Error(`lines that go on: ${line1.error ? 0 : 2}`);
  });
  await check('a used renewal token, tried again after the new one was used', async () => {
    const x = await connect(); const r1 = await renew(x, x.tokens.refresh_token);
    const r2 = await renew(x, r1.refresh_token); is(r2.status, 200, 'the new one'); is((await renew(x, x.tokens.refresh_token)).error, 'invalid_grant', 'the used one');
    return `the connection afterwards: ${(await renew(x, r2.refresh_token)).error ? 'ended' : 'goes on'}`;
  });
  await check('the sign-in pages for developers and paths for the engine are closed', async () => {
    const a = begin(); const r = await follow(new Browser(), a.url); if (/password/i.test(r.page)) throw new Error('a password page');
    for (const p of ['/internal/token', '/internal/dump', '/internal/end']) { const s = (await fetch(t.issuer + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status; if (s < 400) throw new Error(`${p}: ${s}`); }
    is((await fetch(`${t.officeUrl}/internal/redeem`, { method: 'POST', body: '{}' })).status, 401);
  });
}

/** Access token, idle time, and the longest life of a connection. */
async function lives(h) {
  const t0 = Date.now(); const at = (s) => sleep(Math.max(0, t0 + s * 1000 - Date.now()));
  // In the Node trial a registration lives 5 s here unless it is used: the connection must keep it.
  const client = kind === 'node' ? (await h.register({ client_name: 'x', redirect_uris: ['http://localhost:51234/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' })).client_id : undefined;
  const [idle, used] = await Promise.all([h.connect(), h.connect({ client })]);
  await Promise.all([
    (async () => { await at(short.access + 1.5); await h.check(`an access token ends after its time (${short.access} s here)`, async () => { h.is((await h.call(used.tokens.access_token)).status, 401); }); })(),
    (async () => { await at(short.idle + 1.5); await h.check(`not used for longer than the idle time (${short.idle} s here): refused`, async () => { h.is((await h.renew(idle, idle.tokens.refresh_token)).error, 'invalid_grant'); }); })(),
    h.check('used regularly, a connection outlives the idle time, but not the longest life', async () => {
      let last = used.tokens.refresh_token;
      for (const s of short.renewAt) { await at(s); const r = await h.renew(used, last); if (r.error) throw new Error(`refused at ${s} s: ${r.error}`); last = r.refresh_token; }
      await at(short.refusedAt); h.is((await h.renew(used, last)).error, 'invalid_grant');
      return `idle ${short.idle} s: renewed at ${short.renewAt.join(', ')} s, refused at ${short.refusedAt} s`;
    }),
  ]);
}

const metaOf = async (t) => (await fetch(`${t.issuer}/.well-known/oauth-authorization-server`)).json();
// 60 s is the shortest that the Worker's storage allows, and it renews nothing that has less than 60 s left: a connection ends that much earlier.
const short = kind === 'node'
  ? { access: 3, idle: 5, longest: 9, renewAt: [2, 4, 6, 8], refusedAt: 10 }
  : { access: 60, idle: 66, longest: 130, renewAt: Array.from({ length: 17 }, (_, i) => 4 * (i + 1)), refusedAt: 72 };
if (part === 'lives') process.env.TRIAL_CLIENT_TTL = '5';
const t = await start(kind, base, part === 'lives' ? short : undefined);
try { const h = helpers(t, await metaOf(t)); await (part === 'lives' ? lives(h) : flow(t, h)); } finally { await t.stop(); }
console.log(`${kind} ${part}: ${results.filter(Boolean).length} of ${results.length} checks hold`);
process.exit(results.every(Boolean) ? 0 : 1);
