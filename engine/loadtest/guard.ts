/**
 * The load test only ever talks to this computer, unless a host is named on
 * the command line with --allow-host. A local env file can point at a hosted
 * project (for example engine/.env.demo); the guard keeps such a URL from
 * being picked up by accident. Every URL the tools use goes through here.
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
  const allow = new Set(allowed.map((h) => h.toLowerCase()));
  for (const [name, url] of Object.entries(urls)) {
    const host = hostOf(url);
    if (LOCAL_HOSTS.has(host) || allow.has(host)) continue;
    throw new TargetError(
      `${name} (${redact(url)}) is not on this computer. The load test runs against the local stack only; ` +
      `name the host with --allow-host ${host} if this is really a test stack of its own.`,
    );
  }
  return urls;
}
