// Cloudflare Turnstile check for the sign-up functions (server#259).
//
// Without a secret (TURNSTILE_SECRET_KEY unset) the functions refuse with
// 503 captcha_not_configured, unless SIGNUP_CAPTCHA=off says to skip the
// check on purpose (self-hosted installations without Turnstile). The
// sign-up setting in the database still decides whether sign-up is open.

export const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * A function that checks a Turnstile token; null: skipped on purpose
 * (SIGNUP_CAPTCHA=off); "missing": no secret and no opt-out.
 */
export type CaptchaCheck = ((token: string, remoteIp: string | null) => Promise<boolean>) | null | "missing";

export function turnstileCheck(secret: string | undefined, captchaOff = false, fetchFn: Fetch = fetch): CaptchaCheck {
  if (!secret) return captchaOff ? null : "missing";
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
