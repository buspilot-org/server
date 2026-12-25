/** Trial 1: the sign-in service with oidc-provider, as a Node process. */
import { generateKeyPairSync } from 'node:crypto';
import { createServer } from 'node:http';
import { lookup } from 'node:dns/promises';
import { BlockList } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { Provider, errors, interactionPolicy } from 'oidc-provider';
import { sha256, signTicket } from '../shared/lib.mjs';
import { SCOPES } from '../shared/engine.mjs';

/** Storage. In the real service: tables in Postgres and a login that reaches only them. */
export function createStore(file) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS t (model TEXT, hash TEXT, payload TEXT, grant_id TEXT, account TEXT, uid TEXT, exp INTEGER, consumed INTEGER, PRIMARY KEY (model, hash))`);
  const now = () => Math.floor(Date.now() / 1000);
  const get = db.prepare('SELECT rowid, * FROM t WHERE model = ? AND hash = ? AND exp > ?');
  // The id of a request is also part of an address inside its record; there it is replaced.
  const row = (r, id) => r && { ...JSON.parse(id ? r.payload.replaceAll('{own id}', id) : r.payload), ...(id ? { jti: id } : {}), ...(r.consumed ? { consumed: r.consumed } : {}) };
  /** A renewed token is lost when the answer does not arrive. For this long the old one may be used again, until the new one was used. */
  const GRACE = Number(process.env.TRIAL_GRACE ?? 30);
  /** A registration that nobody uses any more goes away; one that is used stays. */
  const CLIENT_TTL = Number(process.env.TRIAL_CLIENT_TTL ?? 90 * 86400);
  const laterUsed = db.prepare("SELECT 1 FROM t WHERE model = 'RefreshToken' AND grant_id = ? AND consumed IS NOT NULL AND rowid > ?");

  class Adapter {
    constructor(model) { this.model = model; }
    async upsert(id, { jti, ...payload }, ttl = CLIENT_TTL) { // `jti` is the token itself: never stored
      // Only one line of renewal tokens goes on: a second renewal with the old one replaces the first.
      if (this.model === 'RefreshToken') db.prepare('DELETE FROM t WHERE model = ? AND grant_id = ? AND consumed IS NULL').run(this.model, payload.grantId);
      db.prepare('INSERT OR REPLACE INTO t VALUES (?, ?, ?, ?, ?, ?, ?, NULL)').run(
        this.model, sha256(id), JSON.stringify(payload).replaceAll(id, '{own id}'), payload.grantId ?? null, payload.accountId ?? null, payload.uid ? sha256(payload.uid) : null, now() + ttl);
    }
    async find(id) {
      const r = get.get(this.model, sha256(id), now());
      if (r?.consumed && this.model === 'RefreshToken' && r.consumed + GRACE > now() && !laterUsed.get(r.grant_id, r.rowid)) r.consumed = null;
      if (r && this.model === 'Client' && r.exp - now() < CLIENT_TTL * 0.9) db.prepare('UPDATE t SET exp = ? WHERE rowid = ?').run(now() + CLIENT_TTL, r.rowid);
      return row(r, id);
    }
    // Sessions are kept under a hash too; the library compares `uid`, and never needs the cookie's value from here.
    async findByUid(uid) { return row(db.prepare('SELECT * FROM t WHERE model = ? AND uid = ? AND exp > ?').get(this.model, sha256(uid), now())); }
    async findByUserCode() { return undefined; }
    async consume(id) {
      const { changes } = db.prepare('UPDATE t SET consumed = ? WHERE model = ? AND hash = ? AND consumed IS NULL').run(now(), this.model, sha256(id));
      if (!changes && this.model !== 'RefreshToken') throw new errors.InvalidGrant('already used'); // two at the same moment
    }
    async destroy(id) { db.prepare('DELETE FROM t WHERE model = ? AND hash = ?').run(this.model, sha256(id)); }
    async revokeByGrantId(grant) { db.prepare('DELETE FROM t WHERE grant_id = ?').run(grant); }
  }
  return {
    Adapter,
    /** For the engine: which connection has this token, if it was made for this address? */
    lookUp(token, resource) {
      const p = row(get.get('AccessToken', sha256(token), now()));
      return p && p.aud === resource ? { connection: p.accountId, scopes: p.scope.split(' ') } : null;
    },
    endConnection(id) { db.prepare('DELETE FROM t WHERE account = ?').run(id); },
    dump: () => JSON.stringify(db.prepare('SELECT * FROM t').all()),
    purge: () => db.prepare('DELETE FROM t WHERE exp <= ?').run(now()),
    close: () => db.close(),
  };
}

/**
 * Anybody can name an address that the service then fetches. The library ends
 * a connection to an inner address only once it is open, so look first.
 */
const inner = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) inner.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10]]) inner.addSubnet(net, bits, 'ipv6');
export async function isOutside(clientId) {
  const { hostname, port } = new URL(clientId);
  if (port) return false;
  const found = await lookup(hostname.replace(/^\[|\]$/g, ''), { all: true }).catch(() => []);
  return found.length > 0 && found.every(({ address, family }) => !inner.check(address, family === 6 ? 'ipv6' : 'ipv4'));
}

export function createService({ issuer, office, officeInside, secret, resources, store, ttl }) {
  // The library's own two questions, "who are you" and "do you agree", become one, which is always asked.
  const policy = interactionPolicy.base();
  policy.get('login').checks.clear();
  policy.get('login').checks.add(new interactionPolicy.Check('always', 'Office has to be asked', (ctx) => !ctx.oidc.result?.login));

  const cookie = { httpOnly: true, sameSite: 'lax', secure: issuer.startsWith('https:') };
  const provider = new Provider(issuer, {
    adapter: store.Adapter,
    // By default it signs with keys that everybody can read in its package. We need no ID token, but an assistant may ask for one.
    jwks: { keys: [{ ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' }), alg: 'ES256', use: 'sig' }] },
    // Another address that a registration can name, and that would be fetched without asking `allowFetch`.
    sectorIdentifierUriValidate: () => false,
    cookies: { keys: [secret], short: cookie, long: cookie },
    scopes: ['openid', 'offline_access', ...SCOPES], // with ours too: the MCP Inspector names them when it registers
    responseTypes: ['code'],
    clientAuthMethods: ['none'], // no assistant gets a secret
    // By default another port on the person's own computer is refused.
    clientDefaults: { application_type: 'native', id_token_signed_response_alg: 'ES256', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'] },
    pkce: { required: () => true },
    // An "account" is a connection: person, assistant and operator. Gone or ended: no renewal.
    async findAccount(_ctx, id) {
      if (!await isLive(id)) return undefined;
      return { accountId: id, claims: async () => ({ sub: id }) };
    },
    interactions: { policy, url: (_ctx, interaction) => `/connect/${interaction.uid}` },
    // By default an earlier agreement in this browser counts again.
    loadExistingGrant: async (ctx) => (ctx.oidc.result?.consent ? ctx.oidc.provider.Grant.find(ctx.oidc.result.consent.grantId) : undefined),
    // By default tokens end with the library's own session in the browser.
    expiresWithSession: async () => false,
    issueRefreshToken: async (_ctx, client) => client.grantTypeAllowed('refresh_token'),
    rotateRefreshToken: true,
    ttl: {
      AccessToken: ttl.access,
      AuthorizationCode: 60,
      Interaction: 600,
      Session: 600,
      Grant: ttl.longest, // 14 days by default, also when the refresh token lives longer
      RefreshToken: (ctx) => Math.max(1, Math.min(ttl.idle, ttl.longest - (ctx?.oidc?.entities.RotatedRefreshToken?.totalLifetime() ?? 0))),
    },
    features: {
      devInteractions: { enabled: false }, // on by default: accepts any password
      userinfo: { enabled: false },
      rpInitiatedLogout: { enabled: false },
      registration: { enabled: true, issueRegistrationAccessToken: false },
      clientIdMetadataDocument: { enabled: true, ack: 'draft-03', allowFetch: async (_ctx, clientId) => isOutside(clientId) },
      revocation: { enabled: true },
      resourceIndicators: {
        enabled: true,
        defaultResource: async (_ctx, _client, oneOf) => oneOf?.[0] ?? resources[0],
        useGrantedResource: async () => true,
        getResourceServerInfo: async (_ctx, resource) => {
          if (!resources.includes(resource)) throw new errors.InvalidTarget();
          return { scope: SCOPES.join(' '), audience: resource, accessTokenTTL: ttl.access, accessTokenFormat: 'opaque' };
        },
      },
    },
  });
  provider.proxy = issuer.startsWith('https:');
  provider.on('server_error', (_ctx, e) => console.error('server_error', e));

  const internal = (path, init) => fetch(officeInside + path, { ...init, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' } });
  async function isLive(id) { return (await (await internal(`/internal/live?connection=${encodeURIComponent(id)}`)).json()).live === true; }

  const callback = provider.callback();
  const send = (res, status, text) => { res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end(text); };
  const server = createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, issuer); } catch { return send(res, 400, 'Not an address'); }
    // The library builds its addresses from these. They are known here, so whatever the request says does not count.
    if (provider.proxy) Object.assign(req.headers, { 'x-forwarded-proto': 'https', 'x-forwarded-host': new URL(issuer).host });
    // Nobody is remembered: the library's own session never comes back. With it, a second connection in
    // the same browser ends on a page for signing out, because each connection is an account of its own.
    if (req.headers.cookie) req.headers.cookie = req.headers.cookie.split('; ').filter((c) => !c.startsWith('_session')).join('; ');
    const m = /^\/connect\/([\w-]+)(\/done)?$/.exec(url.pathname);
    if (!m) return callback(req, res);
    try {
      const { uid, params } = await provider.interactionDetails(req, res); // only with the cookie of the browser that began
      if (uid !== m[1]) return send(res, 400, 'Start again in your assistant.');
      if (!m[2]) {
        const client = await provider.Client.find(params.client_id);
        const to = new URL(params.redirect_uri);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(to.hostname);
        const ticket = signTicket({ request: uid, name: client.clientName ?? '?', address: client.clientIdMetadataDocument && local ? new URL(client.clientId).hostname : to.hostname, local, permissions: SCOPES, exp: Date.now() + 600_000 }, secret);
        res.writeHead(303, { location: `${office}/connect?ticket=${ticket}`, 'cache-control': 'no-store' }).end();
        return;
      }
      if (url.searchParams.has('error')) return await provider.interactionFinished(req, res, { error: 'access_denied', error_description: 'The person did not agree' });
      const r = await internal('/internal/redeem', { method: 'POST', body: JSON.stringify({ code: url.searchParams.get('code'), request: uid }) });
      if (!r.ok) return send(res, 403, 'Start again in your assistant.');
      const { connection, permissions } = await r.json();
      const grant = new provider.Grant({ accountId: connection, clientId: params.client_id });
      grant.addOIDCScope(['openid', 'offline_access', ...permissions].join(' '));
      for (const resource of [].concat(params.resource ?? resources[0])) grant.addResourceScope(resource, permissions.join(' '));
      await provider.interactionFinished(req, res, { login: { accountId: connection, remember: false }, consent: { grantId: await grant.save() } });
    } catch (e) {
      if (!(e instanceof errors.OIDCProviderError)) console.error(e);
      send(res, 400, 'This page belongs to another browser, or took too long. Start again in your assistant.');
    }
  });
  return { server, provider };
}
