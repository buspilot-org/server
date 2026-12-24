/** Downloads of publishers' live data (server#47): only public https addresses, limited in size and time. */
import assert from 'node:assert/strict';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { createServer, request as httpRequest } from 'node:http';
import type { request as httpsRequest } from 'node:https';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { checkUrl, fetchFeed, isPublicAddress, publicLookup } from '../../src/publisher-rt/fetch.ts';

describe('addresses of live data', () => {
  it('knows public addresses', () => {
    for (const a of ['8.8.8.8', '52.219.1.1', '172.15.0.1', '172.32.0.1', '2606:4700::1111', '2400:cb00::1']) assert.equal(isPublicAddress(a), true, a);
    for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
      '255.255.255.255', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '::ffff:8.8.8.8', '64:ff9b::a00:1', '2002:a00:1::', '2001:db8::1', 'x']) {
      assert.equal(isPublicAddress(a), false, a);
    }
  });

  it('takes https on the standard port only', () => {
    assert.equal(checkUrl(' https://rt.example/a.pb').toString(), 'https://rt.example/a.pb');
    for (const [url, why] of [
      ['http://rt.example/a.pb', 'not https'], ['ftp://rt.example/', 'not https'], ['https://rt.example:8443/', 'not the standard port'],
      ['https://u:p@rt.example/', 'credentials in the address'], ['https://127.0.0.1/', 'not a public address'], ['https://2130706433/', 'not a public address'],
      ['https://[::1]/', 'not a public address'], ['nonsense', 'not an address'],
    ] as const) assert.equal(checkUrl(url), why, url);
  });

  it('refuses a name with any address inside a private network', async () => {
    const look = (addresses: string[]): Promise<unknown> => new Promise((ok, fail) => {
      publicLookup(() => Promise.resolve(addresses.map((address) => ({ address, family: 4 }))))('rt.example', { all: true }, (err, list) => { if (err) fail(err); else ok(list); });
    });
    assert.deepEqual(await look(['8.8.8.8']), [{ address: '8.8.8.8', family: 4 }]);
    await assert.rejects(look(['8.8.8.8', '10.0.0.1']), /not a public address/);
    await assert.rejects(look([]), /not a public address/);
    assert.deepEqual(await fetchFeed('https://rt.example/a.pb', {}, { resolve: () => Promise.resolve([{ address: '169.254.169.254', family: 4 }]) }),
      { kind: 'failed', reason: 'not a public address' });
  });
});

describe('downloading live data', () => {
  let handler: RequestListener = (_req, res) => { res.end(); };
  const server = createServer((req, res) => { handler(req, res); });
  let port = 0;
  before(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  after(() => { server.closeAllConnections(); server.close(); });
  // The https request, sent to the local stand-in instead.
  const local = ((url: URL, options: object, cb: (res: IncomingMessage) => void) =>
    httpRequest(`http://127.0.0.1:${String(port)}${url.pathname}`, { ...options, lookup: undefined }, cb)) as unknown as typeof httpsRequest;
  const get = (h: (req: IncomingMessage, res: ServerResponse) => void, validators = {}, limits = { maxBytes: 100, timeoutMs: 5000 }) => {
    handler = h;
    return fetchFeed('https://rt.example/a.pb', validators, { request: local, limits });
  };

  it('returns the body and asks only for changes next time', async () => {
    const seen: IncomingMessage['headers'][] = [];
    const serve = (req: IncomingMessage, res: ServerResponse): void => {
      seen.push(req.headers);
      if (req.headers['if-none-match'] === '"1"') { res.statusCode = 304; res.end(); return; }
      res.setHeader('etag', '"1"');
      res.setHeader('last-modified', 'Fri, 25 Dec 2026 00:00:00 GMT');
      res.end('feed');
    };
    const first = await get(serve);
    assert.ok(first.kind === 'body');
    assert.equal(first.body.toString(), 'feed');
    assert.deepEqual(first.validators, { etag: '"1"', lastModified: 'Fri, 25 Dec 2026 00:00:00 GMT' });
    assert.deepEqual(await get(serve, first.validators), { kind: 'unchanged' });
    assert.equal(seen[0]?.['user-agent'], 'Buspilot engine (+https://buspilot.org)');
    assert.equal(seen[0]['accept-encoding'], 'identity');
    assert.equal(seen[1]?.['if-modified-since'], 'Fri, 25 Dec 2026 00:00:00 GMT');
  });

  it('does not follow redirects, and reports errors with Retry-After', async () => {
    assert.deepEqual(await get((_q, res) => { res.writeHead(302, { location: 'http://10.0.0.1/' }).end(); }), { kind: 'failed', reason: 'HTTP 302' });
    assert.deepEqual(await get((_q, res) => { res.writeHead(429, { 'retry-after': '120' }).end(); }), { kind: 'failed', reason: 'HTTP 429', retryAfterS: 120 });
    assert.deepEqual(await get((_q, res) => { res.writeHead(503, { 'retry-after': '99999999' }).end(); }), { kind: 'failed', reason: 'HTTP 503', retryAfterS: 99_999_999 });
    const date = await get((_q, res) => { res.writeHead(503, { 'retry-after': new Date(Date.now() + 600_000).toUTCString() }).end(); });
    assert.ok(date.kind === 'failed' && (date.retryAfterS ?? 0) > 590 && (date.retryAfterS ?? 0) <= 600);
  });

  it('stops at the size limit, announced or not, and refuses compression', async () => {
    assert.deepEqual(await get((_q, res) => { res.writeHead(200, { 'content-length': '101' }).end(Buffer.alloc(101)); }), { kind: 'failed', reason: 'too large' });
    assert.deepEqual(await get((_q, res) => { res.write(Buffer.alloc(60)); res.end(Buffer.alloc(60)); }), { kind: 'failed', reason: 'too large' });
    assert.deepEqual(await get((_q, res) => { res.writeHead(200, { 'content-encoding': 'gzip' }).end('x'); }), { kind: 'failed', reason: 'compressed' });
    assert.equal((await get((_q, res) => { res.writeHead(200, { 'content-encoding': 'Identity' }).end('x'); })).kind, 'body');
  });

  it('stops at the time limit, also when the answer trickles in, and when the connection breaks', async () => {
    const short = { maxBytes: 100, timeoutMs: 300 };
    assert.deepEqual(await get(() => { /* never answers */ }, {}, short), { kind: 'failed', reason: 'timeout' });
    assert.deepEqual(await get((_q, res) => {
      const t = setInterval(() => { res.write('x'); }, 20);
      res.on('close', () => { clearInterval(t); });
    }, {}, short), { kind: 'failed', reason: 'timeout' });
    const cut = await get((_q, res) => { res.writeHead(200, { 'content-length': '50' }); res.write('x'); setTimeout(() => { res.destroy(); }, 20); });
    assert.equal(cut.kind, 'failed');
  });

  it('always answers: also to "switching protocols", a closed connection and a header it can\'t send', async () => {
    const upgrade = (_q: IncomingMessage, res: ServerResponse): void => { res.socket?.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n'); };
    assert.deepEqual(await get(upgrade), { kind: 'failed', reason: 'HTTP 101' });
    assert.equal((await get((_q, res) => { res.socket?.destroy(); })).kind, 'failed');
    assert.deepEqual(await get((_q, res) => { res.end('x'); }, { etag: '日' }), { kind: 'failed', reason: 'ERR_INVALID_CHAR' });
  });
});
