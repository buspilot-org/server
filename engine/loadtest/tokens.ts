/**
 * Access tokens for the seeded riders, signed with the local stack's own
 * signing key (supabase/config.toml `signing_keys_path`), so neither sign-in
 * nor its rate limits are involved. PostgREST and the engine check them
 * against the stack's JWKS like any token from Supabase Auth.
 */
import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { readFileSync } from 'node:fs';

function isEs256(k: Record<string, unknown>): boolean {
  return k.alg === 'ES256' || (k.alg === undefined && k.kty === 'EC' && k.crv === 'P-256');
}

export class RiderTokens {
  readonly #key: KeyObject;
  readonly #kid: string;
  readonly #issuer: string;
  readonly #lifetimeS: number;

  constructor(jwk: Record<string, unknown>, supabaseUrl: string, lifetimeS = 3600) {
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string' || typeof jwk.kid !== 'string') {
      throw new Error('The signing key must be a private EC P-256 JWK with a kid (supabase gen signing-key --algorithm ES256).');
    }
    const { kty, crv, x, y, d } = jwk;
    if (typeof x !== 'string' || typeof y !== 'string') throw new Error('The signing key has no public part (x, y).');
    this.#key = createPrivateKey({ key: { kty, crv, x, y, d }, format: 'jwk' });
    this.#kid = jwk.kid;
    this.#issuer = `${supabaseUrl.replace(/\/+$/, '')}/auth/v1`;
    this.#lifetimeS = lifetimeS;
  }

  /** The first ES256 key of a Supabase signing_keys.json file (`alg` may be left out, as for the engine). */
  static fromFile(path: string, supabaseUrl: string): RiderTokens {
    const keys = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    const list = Array.isArray(keys) ? keys : [keys];
    const jwk = list.find((k): k is Record<string, unknown> => typeof k === 'object' && k !== null && isEs256(k as Record<string, unknown>));
    if (!jwk) throw new Error(`${path} has no ES256 key`);
    return new RiderTokens(jwk, supabaseUrl);
  }

  /** A token for an anonymous rider, as Supabase Auth would issue it. */
  token(sub: string, nowS = Math.floor(Date.now() / 1000)): { token: string; exp: number } {
    const exp = nowS + this.#lifetimeS;
    const part = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = part({ alg: 'ES256', kid: this.#kid, typ: 'JWT' });
    const body = part({
      iss: this.#issuer, aud: 'authenticated', role: 'authenticated', sub, iat: nowS, exp,
      is_anonymous: true, aal: 'aal1', app_metadata: { provider: 'anonymous', providers: ['anonymous'] },
    });
    const signature = sign('sha256', Buffer.from(`${head}.${body}`), { key: this.#key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    return { token: `${head}.${body}.${signature}`, exp };
  }
}
