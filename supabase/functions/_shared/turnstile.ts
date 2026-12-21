// Cloudflare Turnstile check and client address for the sign-up functions
// (server#259, server#307).
//
// Without a secret (TURNSTILE_SECRET_KEY unset) the functions refuse with
// 503 captcha_not_configured, unless SIGNUP_CAPTCHA=off says to skip the
// check on purpose (self-hosted installations without Turnstile). The
// sign-up setting in the database still decides whether sign-up is open.
//
// TURNSTILE_HOSTNAMES (comma-separated, optional): the hostnames of the
// Office pages that show the widget. When set, a token solved on any other
// site is refused. Each function also checks the widget's action.
//
// Cloudflare's test secrets answer without an action and with hostname
// example.com, so their tokens are refused here: try sign-up locally with
// real keys, or without a secret and SIGNUP_CAPTCHA=off.

export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * A function that checks a Turnstile token for a widget action; null:
 * skipped on purpose (SIGNUP_CAPTCHA=off); "missing": no secret and no opt-out.
 */
export type CaptchaCheck =
  | ((token: string, remoteIp: string | null, action: string) => Promise<boolean>)
  | null
  | "missing";

export interface TurnstileOptions {
  /** Accepted hostnames (lower case); empty or unset: any. */
  hostnames?: readonly string[];
  fetchFn?: Fetch;
}

/** The hostnames from TURNSTILE_HOSTNAMES, lower case, without blanks. */
export function parseHostnames(value: string | undefined): string[] {
  return (value ?? "").split(",").map((h) => h.trim().toLowerCase()).filter((h) => h.length > 0);
}

export function turnstileCheck(secret: string | undefined, captchaOff = false, opts: TurnstileOptions = {}): CaptchaCheck {
  if (!secret) return captchaOff ? null : "missing";
  const fetchFn = opts.fetchFn ?? fetch;
  const hostnames = opts.hostnames ?? [];
  return async (token, remoteIp, action) => {
    if (!token || token.length > 2048) return false;
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", token);
    if (remoteIp) form.append("remoteip", remoteIp);
    try {
      const res = await fetchFn(SITEVERIFY_URL, { method: "POST", body: form });
      if (!res.ok) return false;
      const body = await res.json() as { success?: unknown; hostname?: unknown; action?: unknown };
      if (body.success !== true) return false;
      if (body.action !== action) return false;
      if (hostnames.length > 0) {
        const host = typeof body.hostname === "string" ? body.hostname.toLowerCase() : "";
        if (!hostnames.includes(host)) return false;
      }
      return true;
    } catch {
      return false;
    }
  };
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** An IPv6 address in canonical form, or null (the URL parser checks it). */
function ipv6(value: string): string | null {
  if (!value.includes(":") || !/^[0-9a-f:.]+$/i.test(value)) return null;
  try {
    const host = new URL(`http://[${value}]/`).hostname;
    return host.slice(1, -1);
  } catch {
    return null;
  }
}

/**
 * The client's address from the header that SIGNUP_CLIENT_IP_HEADER names,
 * or null when none is configured. Name a header that the proxy in front of
 * the functions sets or appends itself (a client can send any header): for
 * a list such as x-forwarded-for, the last entry is the one the nearest
 * proxy added. Anything that is not a plain address (with a port, say)
 * gives null; IPv6 comes back in canonical form. With more than one proxy
 * in front, the last entry is a proxy's own address and every client would
 * share one cap: then name a header that holds only the client's address.
 */
export function clientIp(req: Request, headerName: string | undefined): string | null {
  const name = headerName?.trim();
  if (!name) return null;
  const value = req.headers.get(name);
  if (!value) return null;
  const entries = value.split(",");
  const last = entries[entries.length - 1]?.trim() ?? "";
  if (IPV4.test(last)) return last;
  return ipv6(last);
}
