// Cloudflare Turnstile check for the sign-up functions (server#259).
//
// Without a secret (TURNSTILE_SECRET_KEY unset) the check is skipped, for
// self-hosted installations without Turnstile; the sign-up setting in the
// database still decides whether sign-up is open at all.

export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A function that checks a Turnstile token, or null when no secret is set. */
export type CaptchaCheck = ((token: string, remoteIp: string | null) => Promise<boolean>) | null;

export function turnstileCheck(secret: string | undefined, fetchFn: Fetch = fetch): CaptchaCheck {
  if (!secret) return null;
  return async (token, remoteIp) => {
    if (!token || token.length > 2048) return false;
    const form = new FormData();
    form.append("secret", secret);
    form.append("response", token);
    if (remoteIp) form.append("remoteip", remoteIp);
    try {
      const res = await fetchFn(SITEVERIFY_URL, { method: "POST", body: form });
      if (!res.ok) return false;
      const body = await res.json() as { success?: unknown };
      return body.success === true;
    } catch {
      return false;
    }
  };
}

/** The caller's address as the Edge runtime's proxy passes it, if any. */
export function remoteIp(req: Request): string | null {
  const forwarded = req.headers.get("x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first || null;
}
