/**
 * The load test only ever talks to this computer, unless a host is named on
 * the command line with --allow-host. A local env file can point at a hosted
 * project; the guard keeps such a URL from being picked up by accident. Every
 * URL the tools use goes through here, and the database client's own reading
 * of its URL is checked too (assertHosts), since postgres.js parses URLs
 * differently from `new URL()`.
 */

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export class TargetError extends Error {}

/** The host of a URL (http(s) or postgres), lowercase, without brackets. */
export function hostOf(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new TargetError(`not a URL: ${redact(url)}`);
  }
  return parsed.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
}

/** The URL without user name and password, for messages. */
export function redact(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    return u.toString();
  } catch {
    return '(unparseable URL)';
  }
}

/**
 * Throws unless every URL is on a local host or on one of `allowed` (exact
 * host names). Returns the URLs unchanged.
 */
export function assertTargets(urls: Record<string, string>, allowed: readonly string[] = []): Record<string, string> {
  for (const [name, url] of Object.entries(urls)) {
    // Forms other parsers read differently: a fragment (postgres.js takes the
    // last @ before the path, past a #) and a host in the query string.
    if (url.includes('#')) throw new TargetError(`${name} must not contain '#'.`);
    const host = hostOf(url);
    const params = new URL(url.replace(/^postgres(ql)?:/, 'http:')).searchParams;
    if (params.has('host') || params.has('hostaddr')) throw new TargetError(`${name} must not name a host in its query string.`);
    assertHosts(name, [host], allowed, url);
  }
  return urls;
}

/**
 * Throws unless every host is local or allowed: for the hosts a client will
 * really connect to (postgres.js: `sql.options.host`). A socket path is
 * refused too.
 */
export function assertHosts(name: string, hosts: readonly string[], allowed: readonly string[] = [], url?: string): void {
  const allow = new Set(allowed.map((h) => h.toLowerCase()));
  if (hosts.length === 0) throw new TargetError(`${name} names no host.`);
  for (const raw of hosts) {
    const host = raw.toLowerCase().replace(/^\[(.*)\]$/, '$1');
    if (!host.includes('/') && (LOCAL_HOSTS.has(host) || allow.has(host))) continue;
    throw new TargetError(
      `${name} (${url === undefined ? host : redact(url)}) is not on this computer. The load test runs against the local stack only; ` +
      `name the host with --allow-host ${host} if this is really a test stack of its own.`,
    );
  }
}
