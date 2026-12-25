/** Trial 2: the sign-in service with @cloudflare/workers-oauth-provider, in the local Workers runtime. */
import { AuthorizationError, authorizationErrorRedirect, CimdFetchError, OAuthAuthorizationServer, OAuthError } from '@cloudflare/workers-oauth-provider';

const SCOPES = ['trips:read', 'notices:read'];
let server; // the issuer comes from a variable here, so it is made at the first request

const enc = new TextEncoder();
const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function signTicket(data, secret) {
  const body = b64(enc.encode(JSON.stringify(data)));
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return `${body}.${b64(await crypto.subtle.sign('HMAC', key, enc.encode(body)))}`;
}
async function sameSecret(got, want) {
  const [a, b] = await Promise.all([got, want].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  return crypto.subtle.timingSafeEqual(a, b);
}
const office = (env, path, init) => fetch(env.OFFICE + path, { ...init, headers: { authorization: `Bearer ${env.SECRET}`, 'content-type': 'application/json' } });
const text = (status, s) => new Response(s, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });

function serverFor(env) {
  const [access, idle, longest] = env.TTL.split(',').map(Number);
  return server ??= new OAuthAuthorizationServer({
    issuer: env.ISSUER,
    resources: env.RESOURCES.split(','),
    defaultResource: env.RESOURCES.split(',')[0],
    scopesSupported: [...SCOPES, 'offline_access'],
    clientIdMetadataDocumentEnabled: true,
    clientRegistrationEndpoint: '/oauth/register',
    accessTokenTTL: access,
    refreshTokenTTL: Math.min(idle, longest),
    async tokenExchangeCallback({ grantType, props, env: e }) {
      if (grantType !== 'refresh_token') return undefined;
      const { live } = await (await office(e, `/internal/live?connection=${encodeURIComponent(props.connection)}`)).json();
      const left = longest - Math.floor((Date.now() - props.since) / 1000);
      if (!live || left < 60) throw new OAuthError('invalid_grant', { description: 'The connection was ended' });
      return { refreshTokenIdleTTL: Math.min(idle, left) };
    },
  });
}

async function authorize(request, env, oauth) {
  const asked = await oauth.parseAuthRequest(request);
  const about = await oauth.describeConsent(asked);
  // Office is the "third party" here; it asks the person itself. The state works once, only in this browser.
  const { state, headers } = await oauth.beginUpstream(asked);
  const ticket = await signTicket({
    request: state, name: about.clientName, address: about.redirectIsLoopback && about.clientDomain ? about.clientDomain : about.redirectHost, local: about.redirectIsLoopback, permissions: SCOPES, exp: Date.now() + 600_000,
  }, env.SECRET);
  headers.set('Location', `${env.OFFICE}/connect?ticket=${ticket}`);
  return new Response(null, { status: 303, headers });
}

async function done(request, env, oauth) {
  const url = new URL(request.url);
  const { request: asked, headers } = await oauth.finishUpstream(request);
  if (url.searchParams.has('error')) {
    headers.set('Location', authorizationErrorRedirect(asked, 'access_denied'));
    return new Response(null, { status: 302, headers });
  }
  const r = await office(env, '/internal/redeem', { method: 'POST', body: JSON.stringify({ code: url.searchParams.get('code'), request: url.searchParams.get('state') }) });
  if (!r.ok) return text(403, 'Start again in your assistant.');
  const { connection, permissions } = await r.json();
  const { redirectTo } = await oauth.completeAuthorization({
    request: asked, userId: connection, metadata: {}, scope: permissions, props: { connection, since: Date.now() },
  });
  headers.set('Location', redirectTo);
  return new Response(null, { status: 302, headers });
}

/** For the engine only, with the secret that both know. */
async function internal(request, env, path, authorization) {
  if (request.method !== 'POST' || !await sameSecret(request.headers.get('authorization') ?? '', `Bearer ${env.SECRET}`)) return text(401, '');
  const body = await request.json();
  const oauth = authorization.getOAuthApi(env);
  if (path === '/internal/token') {
    const found = await authorization.validateToken(body.resource, body.token, env);
    return found ? Response.json({ connection: found.props.connection, scopes: found.scope }) : Response.json({ error: 'invalid_token' }, { status: 404 });
  }
  if (path === '/internal/end') {
    for (let cursor; ;) {
      const page = await oauth.listUserGrants(body.connection, { cursor });
      for (const g of page.items) await oauth.revokeGrant(g.id, body.connection);
      if (!(cursor = page.cursor)) return Response.json({});
    }
  }
  if (path === '/internal/dump') { // trial only: to look for tokens in the storage
    const { keys } = await env.OAUTH_KV.list();
    return Response.json(await Promise.all(keys.map(async (k) => ({ ...k, value: await env.OAUTH_KV.get(k.name) }))));
  }
  return text(404, '');
}

export default {
  async fetch(request, env, ctx) {
    const authorization = serverFor(env);
    const { pathname } = new URL(request.url);
    try {
      if (pathname.startsWith('/internal/')) return await internal(request, env, pathname, authorization);
      if (pathname === '/authorize') return await authorize(request, env, authorization.getOAuthApi(env));
      if (pathname === '/connect/done') return await done(request, env, authorization.getOAuthApi(env));
      return await authorization.fetch(request, env, ctx);
    } catch (e) {
      if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
      if (e instanceof AuthorizationError) return text(400, e.description);
      if (e instanceof CimdFetchError) { console.warn('client document refused', e.reason, JSON.stringify(e.detail)); return text(400, 'This assistant could not be checked.'); }
      throw e;
    }
  },
};
