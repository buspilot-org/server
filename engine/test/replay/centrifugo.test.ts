/**
 * Route channels on Centrifugo (server#312) on a replayed trip, against a
 * fake Centrifugo server API: the token endpoint, shared channels, what is
 * published and when, revocation (a membership removed, an audience left, a
 * route made private, a client that subscribes again with its old token),
 * restarts and failures, and the expiry of holders.
 */
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, it } from 'node:test';
import { createApp } from '../../src/http/app.ts';
import { CENTRIFUGO_MAX_ROUTES } from '../../src/http/live.ts';
import { CentrifugoPublisher, RESUBSCRIBE, routeChannel, type CentrifugoTokens } from '../../src/live/centrifugo.ts';
import { LiveHub } from '../../src/live/hub.ts';
import { SharedViews } from '../../src/live/shared-views.ts';
import { defaultStreamLimits, StreamRegistry } from '../../src/live/streams.ts';
import type { RouteView } from '../../src/live/views.ts';
import { silentLogger } from '../../src/log.ts';
import { OPERATOR, ROUTE, Scenario } from './harness.ts';
import { AUDIENCE, MemoryLiveStore, TokenSigner, type LiveExtras } from './live.ts';
import { germanSchool } from './routes.ts';

const DATE = '2026-11-27';
const TRIP = '00000000-0000-4000-8000-0000000007a1';
const MEMBER = '0f000000-0000-4000-8000-00000000000a';
const OTHER = '0f000000-0000-4000-8000-00000000000b';
const UNKNOWN_ROUTE = '00000000-0000-4000-8000-00000000dead';
const SECRET = 'a-test-secret-that-is-long-enough-1234';
const AUDIENCE_2 = 'audience-2';
const SALT = 'test-salt';

type Command = { publish: { channel: string; data: RouteView; delta?: boolean } } | { unsubscribe: { channel: string; user: string } };

/** Centrifugo's server API, in memory: records batches, answers info with a node id. */
class FakeCentrifugo {
  batches: Command[][] = [];
  node = 'node-1';
  down = false;
  /** Refuse commands of this kind in the batch reply. */
  refuse: 'publish' | 'unsubscribe' | null = null;
  /** Channels with subscribers, for /api/channels. */
  channels: string[] = [];
  channelLists = 0;

  readonly fetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('X-API-Key'), 'test-api-key-0123456789');
    if (this.down) return Promise.reject(new Error('connect ECONNREFUSED'));
    if (url.endsWith('/api/info')) return Promise.resolve(Response.json({ result: { nodes: [{ uid: this.node }] } }));
    if (url.endsWith('/api/channels')) {
      this.channelLists++;
      assert.deepEqual(JSON.parse(init?.body as string), { pattern: 'route:*' });
      return Promise.resolve(Response.json({ result: { channels: Object.fromEntries(this.channels.map((c) => [c, { num_clients: 1 }])) } }));
    }
    assert.ok(url.endsWith('/api/batch'), url);
    assert.equal(typeof init?.body, 'string');
    const body = JSON.parse(init?.body as string) as { commands: Command[] };
    this.batches.push(body.commands);
    const replies = body.commands.map((c) => {
      const kind = 'publish' in c ? 'publish' : 'unsubscribe';
      return this.refuse === kind ? { error: { code: 100, message: 'internal' } } : { [kind]: {} };
    });
    return Promise.resolve(Response.json({ replies }));
  };

  /** All commands since the last call. */
  take(): Command[] {
    const all = this.batches.flat();
    this.batches = [];
    return all;
  }
}

const publishes = (cs: Command[]) => cs.flatMap((c) => 'publish' in c ? [c.publish] : []);
const unsubscribes = (cs: Command[]) => cs.flatMap((c) => 'unsubscribe' in c ? [c.unsubscribe] : []);

function payloadOf(jwt: string): Record<string, unknown> {
  const [head, body, sig] = jwt.split('.');
  assert.ok(head && body && sig);
  assert.equal(createHmac('sha256', SECRET).update(`${head}.${body}`).digest('base64url'), sig, 'signed with the secret');
  return JSON.parse(Buffer.from(body, 'base64url').toString()) as Record<string, unknown>;
}

async function setup(opts: { extras?: Partial<LiveExtras>; off?: boolean; maxAgeS?: number } = {}) {
  const s = await Scenario.create(germanSchool([{ id: TRIP, serviceDate: DATE, start: '07:30' }]));
  const live = new MemoryLiveStore(s, { memberships: [{ deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR }], ...opts.extras });
  const hub = new LiveHub({
    store: live, clock: s.clock, log: silentLogger, trips: () => s.engine.trips, staleAfterS: s.thresholds.staleAfterS,
    debounceMs: 0, minReloadIntervalMs: 0, maxAgeS: opts.maxAgeS ?? 7 * 24 * 3600,
  });
  s.observers.push(hub);
  await s.restart();
  await hub.reload();
  await hub.listen();
  const fake = new FakeCentrifugo();
  const shared = new SharedViews((l) => hub.onChange(l));
  const pub = new CentrifugoPublisher(hub, shared, {
    apiUrl: 'http://centrifugo:8000', apiKey: 'test-api-key-0123456789', tokenSecret: SECRET, clientUrl: 'wss://live.example/connection/websocket',
    intervalMs: 0, salt: SALT, fetch: fake.fetch,
  }, silentLogger);
  const signer = new TokenSigner();
  const streams = new StreamRegistry({ ...defaultStreamLimits, minIntervalMs: 0 });
  const app = createApp({
    engine: s.engine, log: silentLogger,
    live: { hub, verifier: signer.verifier(), streams, log: silentLogger, clientIpHeader: null, sharedViews: shared, ...(opts.off ? {} : { centrifugo: pub }) },
  });
  const get = (path: string, uid: string = MEMBER): Promise<Response> =>
    Promise.resolve(app.request(path, { headers: { Authorization: `Bearer ${signer.token(uid)}` } }));
  const tokens = async (routes: string, uid: string = MEMBER): Promise<CentrifugoTokens> => {
    const res = await get(`/v1/live/centrifugo/token?routes=${encodeURIComponent(routes)}`, uid);
    assert.equal(res.status, 200, await (res.status === 200 ? Promise.resolve('') : res.text()));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    return await res.json() as CentrifugoTokens;
  };
  const changed = async (table = 'membership'): Promise<void> => {
    live.notify(table);
    await new Promise((r) => setTimeout(r, 5));
    await hub.reload([]);
    await new Promise((r) => setTimeout(r, 10));
  };
  return { s, live, hub, pub, fake, get, tokens, changed };
}

describe('Centrifugo route channels (server#312)', () => {
  it('token endpoint: 404 when off, 400 for a bad list', async () => {
    const off = await setup({ off: true });
    assert.equal((await off.get(`/v1/live/centrifugo/token?routes=${ROUTE}`)).status, 404);
    const t = await setup();
    for (const q of ['', '?routes=', `?routes=${ROUTE}&routes=${ROUTE}`, '?routes=not-an-id', `?routes=${ROUTE},`]) {
      const res = await t.get(`/v1/live/centrifugo/token${q}`);
      assert.equal(res.status, 400, q);
      assert.equal(res.headers.get('cache-control'), 'no-store');
    }
    const many = Array.from({ length: CENTRIFUGO_MAX_ROUTES + 1 }, () => ROUTE).join(',');
    assert.equal((await t.get(`/v1/live/centrifugo/token?routes=${many}`)).status, 400);
    t.pub.close();
  });

  it('tokens only for routes the viewer may see, signed, for 10 minutes', async () => {
    const t = await setup();
    const now = Math.floor(t.s.clock.now().getTime() / 1000);
    const a = await t.tokens(`${ROUTE},${UNKNOWN_ROUTE}`);
    assert.equal(a.url, 'wss://live.example/connection/websocket');
    assert.deepEqual(Object.keys(a.routes), [ROUTE]);
    const r = a.routes[ROUTE];
    assert.ok(r);
    assert.equal(r.channel, routeChannel(ROUTE, `member:${JSON.stringify([AUDIENCE])}`, SALT));
    assert.match(r.channel, new RegExp(`^route:${ROUTE}_[0-9a-f]{16}$`));
    assert.deepEqual(payloadOf(r.token), { sub: MEMBER, channel: r.channel, iat: now, exp: now + 600 });
    assert.deepEqual(payloadOf(a.connection), { sub: MEMBER, iat: now, exp: now + 600 });
    assert.equal(a.expiresAt, new Date((now + 600) * 1000).toISOString());
    // Not a member of a route by invitation: nothing.
    assert.deepEqual((await t.tokens(ROUTE, OTHER)).routes, {});
    assert.deepEqual(t.pub.state, { channels: 1, holders: 1, reachable: false });
    t.pub.close();
  });

  it('members with the same audiences share a channel; other audiences get another', async () => {
    const t = await setup({
      extras: {
        memberships: [
          { deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR },
          { deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR },
        ],
      },
    });
    const a = (await t.tokens(ROUTE, MEMBER)).routes[ROUTE]?.channel;
    const b = (await t.tokens(ROUTE, OTHER)).routes[ROUTE]?.channel;
    assert.ok(a);
    assert.equal(a, b);
    t.live.extras.memberships.push({ deviceId: OTHER, audienceId: AUDIENCE_2, operatorId: OPERATOR });
    await t.changed();
    const c = (await t.tokens(ROUTE, OTHER)).routes[ROUTE]?.channel;
    assert.ok(c && c !== a);
    t.pub.close();
  });

  it('publishes the live part once, with delta, and again only when it changed', async () => {
    const t = await setup();
    const { channel } = (await t.tokens(ROUTE)).routes[ROUTE] ?? assert.fail('no token');
    await t.pub.flush();
    const first = publishes(t.fake.take());
    assert.equal(first.length, 1);
    const p = first[0];
    assert.ok(p);
    assert.equal(p.channel, channel);
    assert.equal(p.delta, true);
    const viaHttp = await (await t.get(`/v1/live/routes/${ROUTE}?part=live`)).json() as RouteView;
    const strip = (v: RouteView) => ({ ...v, generatedAt: null });
    assert.deepEqual(strip(p.data), strip(viaHttp));
    // Nothing changed: nothing sent, also after a reload.
    await t.pub.flush();
    await t.changed('trip');
    await t.pub.flush();
    assert.deepEqual(t.fake.take(), []);
    // The route becomes map-level for the audience: the view changes, the channel stays.
    t.live.extras.visibility = 'invited_map';
    t.live.extras.audienceRoutes = [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: true }];
    await t.changed('audience_route');
    assert.equal((await t.tokens(ROUTE)).routes[ROUTE]?.channel, channel);
    await t.pub.flush();
    const next = t.fake.take();
    assert.deepEqual(unsubscribes(next), []);
    assert.equal(publishes(next).length, 1);
    t.pub.close();
  });

  it('a membership removed: unsubscribed before anything else is sent, and again on each later wake', async () => {
    const t = await setup({
      extras: {
        memberships: [
          { deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR },
          { deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR },
        ],
      },
    });
    const { channel } = (await t.tokens(ROUTE, MEMBER)).routes[ROUTE] ?? assert.fail('no token');
    await t.tokens(ROUTE, OTHER);
    await t.pub.flush();
    t.fake.take();
    t.live.extras.memberships = [{ deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR }];
    await t.changed();
    await t.pub.flush();
    const cs = t.fake.take();
    assert.deepEqual(cs[0], { unsubscribe: { channel, user: MEMBER } });
    assert.equal(t.pub.metrics.revoked, 1);
    // Its old token is still valid: every wake of the channel unsubscribes it again.
    await t.changed('trip');
    await t.pub.flush();
    assert.deepEqual(unsubscribes(t.fake.take()), [{ channel, user: MEMBER }]);
    // Without a wake, nothing is sent.
    await t.pub.flush();
    assert.deepEqual(t.fake.take(), []);
    // A fresh token after access came back: a holder again.
    t.live.extras.memberships.push({ deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR });
    await t.changed();
    assert.equal((await t.tokens(ROUTE, MEMBER)).routes[ROUTE]?.channel, channel);
    await t.pub.flush();
    assert.deepEqual(unsubscribes(t.fake.take()), []);
    t.pub.close();
  });

  it('an audience left: unsubscribed from the channel of its old audiences', async () => {
    const t = await setup({
      extras: {
        memberships: [
          { deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR },
          { deviceId: MEMBER, audienceId: AUDIENCE_2, operatorId: OPERATOR },
        ],
      },
    });
    const { channel } = (await t.tokens(ROUTE)).routes[ROUTE] ?? assert.fail('no token');
    await t.pub.flush();
    t.fake.take();
    t.live.extras.memberships = [{ deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR }];
    await t.changed();
    await t.pub.flush();
    assert.deepEqual(unsubscribes(t.fake.take()), [{ channel, user: MEMBER }]);
    // The client asks again and gets the channel of its audiences now.
    const again = (await t.tokens(ROUTE)).routes[ROUTE]?.channel;
    assert.ok(again && again !== channel);
    t.pub.close();
  });

  it('a route made private: viewers without a membership are unsubscribed', async () => {
    const t = await setup({ extras: { visibility: 'public' } });
    const { channel } = (await t.tokens(ROUTE, OTHER)).routes[ROUTE] ?? assert.fail('no token');
    assert.equal(channel, routeChannel(ROUTE, 'plain', SALT));
    await t.tokens(ROUTE, MEMBER);
    await t.pub.flush();
    t.fake.take();
    t.live.extras.visibility = 'invited_eta';
    await t.changed('route');
    await t.pub.flush();
    const cs = t.fake.take();
    assert.deepEqual(unsubscribes(cs), [{ channel, user: OTHER }]);
    // The member's channel is published; the public one has nobody left to build it for.
    assert.ok(publishes(cs).every((p) => p.channel !== channel));
    t.pub.close();
  });

  it('restarts and failures: everything published again; refused commands tried again', async () => {
    const t = await setup();
    await t.tokens(ROUTE);
    await t.pub.check();
    await t.pub.flush();
    assert.equal(publishes(t.fake.take()).length, 1);
    // Same node: nothing.
    await t.pub.check();
    assert.deepEqual(t.fake.take(), []);
    // A new node id: published again at once.
    t.fake.node = 'node-2';
    await t.pub.check();
    assert.equal(publishes(t.fake.take()).length, 1);
    assert.equal(t.pub.metrics.republishes, 1);
    // Unreachable, then back: published again.
    t.fake.down = true;
    await t.pub.check();
    assert.equal(t.pub.state.reachable, false);
    t.fake.down = false;
    await t.pub.check();
    assert.equal(publishes(t.fake.take()).length, 1);
    assert.equal(t.pub.state.reachable, true);
    // A refused publish is sent again on the next flush.
    t.live.extras.visibility = 'invited_map';
    t.live.extras.audienceRoutes = [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: true }];
    await t.changed('audience_route');
    t.fake.refuse = 'publish';
    await t.pub.flush();
    assert.equal(publishes(t.fake.take()).length, 1);
    t.fake.refuse = null;
    await t.pub.flush();
    assert.equal(publishes(t.fake.take()).length, 1);
    await t.pub.flush();
    assert.deepEqual(t.fake.take(), []);
    t.pub.close();
  });

  it('a refused unsubscribe is sent again without a wake', async () => {
    const t = await setup();
    const { channel } = (await t.tokens(ROUTE)).routes[ROUTE] ?? assert.fail('no token');
    await t.pub.flush();
    t.fake.take();
    t.live.extras.memberships = [];
    await t.changed();
    t.fake.refuse = 'unsubscribe';
    await t.pub.flush();
    assert.deepEqual(unsubscribes(t.fake.take()), [{ channel, user: MEMBER }]);
    t.fake.refuse = null;
    await t.pub.flush();
    assert.deepEqual(unsubscribes(t.fake.take()), [{ channel, user: MEMBER }]);
    await t.pub.flush();
    assert.deepEqual(t.fake.take(), []);
    t.pub.close();
  });

  it('holders end with their tokens; a channel without holders is not published', async () => {
    const t = await setup();
    await t.tokens(ROUTE);
    await t.pub.flush();
    t.fake.take();
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 601_000));
    await t.changed();
    await t.pub.flush();
    assert.deepEqual(t.fake.take(), []);
    assert.deepEqual({ ...t.pub.state, reachable: undefined }, { channels: 0, holders: 0, reachable: undefined });
    t.pub.close();
  });

  it('unsubscribes go out first, in a batch of their own; a failed one holds back that channel\'s publication', async () => {
    const t = await setup({
      extras: {
        memberships: [
          { deviceId: MEMBER, audienceId: AUDIENCE, operatorId: OPERATOR },
          { deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR },
        ],
      },
    });
    const { channel } = (await t.tokens(ROUTE, MEMBER)).routes[ROUTE] ?? assert.fail('no token');
    await t.tokens(ROUTE, OTHER);
    await t.pub.flush();
    t.fake.take();
    // MEMBER leaves while the view changes for the audience (map level).
    t.live.extras.memberships = [{ deviceId: OTHER, audienceId: AUDIENCE, operatorId: OPERATOR }];
    t.live.extras.visibility = 'invited_map';
    t.live.extras.audienceRoutes = [{ audienceId: AUDIENCE, routeId: ROUTE, canSeeMap: true }];
    await t.changed();
    t.fake.refuse = 'unsubscribe';
    await t.pub.flush();
    assert.equal(t.fake.batches.length, 1, 'no publication after a failed unsubscribe');
    assert.deepEqual(t.fake.take(), [{ unsubscribe: { channel, user: MEMBER } }]);
    t.fake.refuse = null;
    await t.pub.flush();
    const [first, second] = t.fake.batches;
    assert.deepEqual(first, [{ unsubscribe: { channel, user: MEMBER } }]);
    assert.equal(second?.length, 1);
    assert.equal(second[0] && 'publish' in second[0] ? second[0].publish.channel : null, channel);
    t.fake.take();
    t.pub.close();
  });

  it('a revoked holder is unsubscribed again at the periodic check, even without a change', async () => {
    const t = await setup();
    const { channel } = (await t.tokens(ROUTE)).routes[ROUTE] ?? assert.fail('no token');
    await t.pub.flush();
    t.live.extras.memberships = [];
    await t.changed();
    await t.pub.flush();
    t.fake.take();
    await t.pub.flush();
    assert.deepEqual(t.fake.take(), []);
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 31_000));
    await t.pub.flush();
    assert.deepEqual(t.fake.take(), [{ unsubscribe: { channel, user: MEMBER } }]);
    t.pub.close();
  });

  it('an unchanged view is published again after 5 minutes, so Centrifugo\'s copy never runs out', async () => {
    const t = await setup();
    await t.tokens(ROUTE);
    await t.pub.flush();
    t.fake.take();
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 120_000));
    await t.pub.flush();
    assert.deepEqual(t.fake.take(), []);
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 181_000));
    await t.pub.flush();
    assert.equal(publishes(t.fake.take()).length, 1);
    t.pub.close();
  });

  it('an earlier engine\'s channels are told to resubscribe, once, without data', async () => {
    const t = await setup();
    const { channel } = (await t.tokens(ROUTE)).routes[ROUTE] ?? assert.fail('no token');
    const old = routeChannel(ROUTE, `member:${JSON.stringify([AUDIENCE])}`, 'old-salt');
    t.fake.channels = [old, channel, 'other:x'];
    await t.pub.check();
    assert.deepEqual(t.fake.take(), [{ publish: { channel: old, data: RESUBSCRIBE } }]);
    assert.equal(t.pub.metrics.retired, 1);
    await t.pub.check();
    assert.equal(t.fake.channelLists, 1);
    assert.deepEqual(t.fake.take(), []);
    t.pub.close();
  });

  it('stale access data: no tokens, nothing published', async () => {
    const t = await setup({ maxAgeS: 60 });
    await t.tokens(ROUTE);
    t.live.failAlways = true;
    t.s.clock.set(new Date(t.s.clock.now().getTime() + 61_000));
    await t.hub.reload().catch(() => undefined);
    assert.equal(t.hub.fresh, false);
    await t.pub.flush();
    assert.deepEqual(t.fake.take(), []);
    assert.equal((await t.get(`/v1/live/centrifugo/token?routes=${ROUTE}`)).status, 503);
    t.pub.close();
  });
});
