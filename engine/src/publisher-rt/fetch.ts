/**
 * Downloads a publisher's live data file (server#47). The addresses come
 * from an open catalogue anyone with an account there can write to, so a
 * request must not be usable against us:
 *
 * - https on the standard port only, no credentials in the address;
 * - redirects are not followed;
 * - only public addresses: the name is resolved here and the connection goes
 *   to the address that was checked, so a name can't point into our network
 *   (or do so on a second lookup);
 * - at most `maxBytes`, no compression (nothing to inflate), and at most
 *   `timeoutMs` for the whole request, however slowly it trickles in.
 *
 * Polite to the publisher: `ETag` and `Last-Modified` are sent back, so an
 * unchanged file costs a `304` without a body, and `Retry-After` is
 * reported.
 */
import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns';
import { request } from 'node:https';
import type { LookupFunction } from 'node:net';
import { BlockList, isIP } from 'node:net';

export const USER_AGENT = 'Buspilot engine (+https://buspilot.org)';

export interface FetchLimits { maxBytes: number; timeoutMs: number }
/** The largest feed of the survey (2026-12) is far below. */
export const LIMITS: FetchLimits = { maxBytes: 5 * 1024 * 1024, timeoutMs: 10_000 };

/** What a server said about the file it sent, to ask "changed since?" next time. */
export interface Validators { etag?: string; lastModified?: string }

export type Fetched =
  | { kind: 'body'; body: Buffer; validators: Validators }
  | { kind: 'unchanged' }
  | { kind: 'failed'; reason: string; retryAfterS?: number };

const blocked = new BlockList();
// Everything not global unicast (IANA special-purpose registries), and IPv4 inside IPv6.
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked.addSubnet(net, bits, 'ipv6');
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');

/** Whether an address is on the public internet. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && !address.includes('%') && global6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

/** A feed address that may be fetched, or the reason why not. */
export function checkUrl(raw: string): URL | string {
  const url = URL.parse(raw.trim());
  if (!url) return 'not an address';
  if (url.protocol !== 'https:') return 'not https';
  if (url.port !== '') return 'not the standard port';
  if (url.username !== '' || url.password !== '') return 'credentials in the address';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0 && !isPublicAddress(host)) return 'not a public address';
  return url;
}

export type Resolve = (host: string) => Promise<LookupAddress[]>;
const systemResolve: Resolve = (host) => new Promise((ok, fail) => {
  dnsLookup(host, { all: true }, (err, list) => { if (err) fail(err); else ok(list); });
});

/** A `lookup` for the connection that refuses names with any address that isn't public. */
export function publicLookup(resolve: Resolve = systemResolve): LookupFunction {
  return (host, options, callback) => {
    resolve(host).then((list) => {
      const first = list[0];
      if (!first || list.some((a) => !isPublicAddress(a.address))) callback(new Error('not a public address'), []);
      else if (options.all) callback(null, list);
      else callback(null, first.address, first.family);
    }, (err: unknown) => { callback(err instanceof Error ? err : new Error(String(err)), []); });
  };
}

export interface FetchDeps {
  request?: typeof request;
  resolve?: Resolve;
  limits?: FetchLimits;
}

function retryAfter(h: string | undefined): { retryAfterS?: number } {
  if (h === undefined) return {};
  // Seconds, or a date. How long is respected is the caller's business (poller.ts).
  const s = /^\d+$/.test(h) ? Number(h) : Math.ceil((Date.parse(h) - Date.now()) / 1000);
  return Number.isNaN(s) || s <= 0 ? {} : { retryAfterS: s };
}

/** One GET. Never throws, and always answers: what went wrong is in the result (short, without the address). */
export async function fetchFeed(raw: string, validators: Validators = {}, deps: FetchDeps = {}): Promise<Fetched> {
  const url = checkUrl(raw);
  if (typeof url === 'string') return { kind: 'failed', reason: url };
  try {
    return await get(url, validators, deps);
  } catch (err) {
    // `request` itself refuses what it can't send, such as a header with odd characters.
    return { kind: 'failed', reason: reasonOf(err instanceof Error ? err : new Error(String(err))) };
  }
}

function get(url: URL, validators: Validators, deps: FetchDeps): Promise<Fetched> {
  const { maxBytes, timeoutMs } = deps.limits ?? LIMITS;
  return new Promise((done) => {
    const failed = (reason: string, more: { retryAfterS?: number } = {}): void => { done({ kind: 'failed', reason, ...more }); };
    let answered = false;
    const req = (deps.request ?? request)(url, {
      method: 'GET',
      // No connection is kept: polls are far apart, and each gets a checked address.
      agent: false,
      lookup: publicLookup(deps.resolve),
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'user-agent': USER_AGENT, accept: 'application/x-protobuf, application/octet-stream;q=0.9, */*;q=0.1', 'accept-encoding': 'identity',
        ...(validators.etag === undefined ? {} : { 'if-none-match': validators.etag }),
        ...(validators.lastModified === undefined ? {} : { 'if-modified-since': validators.lastModified }),
      },
    }, (res) => {
      answered = true;
      const stop = (reason: string, more: { retryAfterS?: number } = {}): void => {
        failed(reason, more);
        res.destroy();
      };
      const status = res.statusCode ?? 0;
      if (status === 304) {
        res.resume();
        done({ kind: 'unchanged' });
        return;
      }
      if (status !== 200) { stop(`HTTP ${String(status)}`, retryAfter(res.headers['retry-after'])); return; }
      const encoding = (res.headers['content-encoding'] ?? '').trim().toLowerCase();
      if (encoding !== '' && encoding !== 'identity') { stop('compressed'); return; }
      if (Number(res.headers['content-length'] ?? 0) > maxBytes) { stop('too large'); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) stop('too large');
        else chunks.push(c);
      });
      res.on('error', (err) => { failed(reasonOf(err)); });
      res.on('aborted', () => { failed('cut off'); });
      res.on('end', () => {
        const { etag, 'last-modified': lastModified } = res.headers;
        done({ kind: 'body', body: Buffer.concat(chunks), validators: { ...(etag === undefined ? {} : { etag }), ...(lastModified === undefined ? {} : { lastModified }) } });
      });
    });
    req.on('error', (err) => { failed(reasonOf(err)); });
    // Without this an answer "switching protocols" would never end the wait: no response, no error, and no time limit.
    req.on('upgrade', (_res, socket) => {
      failed('HTTP 101');
      socket.destroy();
    });
    // Whatever else ends the connection without a response (a response has its own events, and may still hold data now).
    req.on('close', () => { if (!answered) failed('connection closed'); });
    req.end();
  });
}

function reasonOf(err: Error & { code?: string }): string {
  if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ABORT_ERR') return 'timeout';
  return err.message === 'not a public address' ? err.message : err.code ?? 'connection failed';
}
