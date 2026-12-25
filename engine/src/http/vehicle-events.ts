/**
 * `POST /v1/vehicle-events`: the health of the driver's phone during a shift
 * (battery level, charging, temperature, warnings; server#35).
 *
 * Body `{ "deviceId": "…", "events": [ … ] }` with a Supabase access token of
 * a staff account in `Authorization: Bearer …`. The device ID alone is not
 * enough: the store takes an event only if the caller drove the shift that
 * tracked with this device at the event's time, and files it under the bus
 * the shift was on then.
 *
 * Only `device_health` is taken. Tag events (`tag_seen`, `tag_gone`,
 * `tags_on_board`) are about passengers: they are ignored, not stored and
 * not logged. Of a health event only the known fields are kept.
 *
 * Answers, chosen for a phone that resends a whole batch after every answer
 * that is not 2xx:
 *
 * - `200 {"result":"ok","received":n}` for every batch the engine is done
 *   with, whatever it ignored. The answer does not say what was stored, so
 *   shifts and devices cannot be probed.
 * - `400` for a body that is no batch, `401` without a valid token, `404` for
 *   an anonymous account, `413` for a body that is too large.
 * - `429` with `Retry-After` above the rate limit per user, `503` when the
 *   database write failed: the phone keeps the events and resends them.
 */
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { Claims, TokenVerifier } from '../live/auth.ts';
import { AuthError } from '../live/auth.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { PhoneHealthEvent, PhoneHealthStore } from '../store/store.ts';
import type { RateLimit } from './rate-limit.ts';
import { RateLimiter } from './rate-limit.ts';

export interface VehicleEventDeps {
  store: PhoneHealthStore;
  /** null: SUPABASE_URL is not set; the endpoint answers 503. */
  verifier: TokenVerifier | null;
  log: Logger;
  /** Requests per user (default 1 every 5 s, burst 20: a day without signal is 3 batches). */
  limit?: RateLimit;
  nowMs?: () => number;
}

/** Events in one request (Crew sends up to 100). */
export const MAX_EVENTS = 100;

/** Older events (ms) belong to no shift that still counts; it also keeps out times the database cannot hold. */
const MAX_AGE_MS = 3 * 24 * 3600_000;
const MAX_AHEAD_MS = 5 * 60_000;

// The device ID as the database takes it (private.is_tracking_device_id).
const batch = z.object({ deviceId: z.string().regex(/^[A-Za-z0-9._:-]{16,64}$/), events: z.array(z.unknown()).max(MAX_EVENTS) });

/** A health event as Crew sends it (vehicle_event.dart). Unknown fields are dropped. */
const healthEvent = z.object({
  id: z.uuid(),
  type: z.literal('device_health'),
  time: z.iso.datetime({ offset: true }),
  battery: z.object({
    level: z.int().min(0).max(100).optional(),
    charging: z.boolean(),
    source: z.enum(['none', 'ac', 'usb', 'wireless', 'dock', 'unknown']).catch('unknown'),
    temperatureC: z.number().min(-60).max(150).optional(),
    health: z.enum(['good', 'overheat', 'dead', 'overVoltage', 'failure', 'cold', 'unknown']).catch('unknown'),
  }),
  // Codes, never text: a newer Crew may know more of them.
  warnings: z.array(z.string().regex(/^[A-Za-z]{1,40}$/)).max(10).default([]),
});

/** The health events of a batch; everything else in it is left out, so that nothing in it can block the phone's queue. */
export function healthEvents(events: readonly unknown[], nowMs: number): PhoneHealthEvent[] {
  const out: PhoneHealthEvent[] = [];
  for (const e of events) {
    const r = healthEvent.safeParse(e);
    if (!r.success) continue;
    const at = new Date(r.data.time);
    // Also false for NaN.
    if (!(at.getTime() > nowMs - MAX_AGE_MS && at.getTime() <= nowMs + MAX_AHEAD_MS)) continue;
    out.push({ id: r.data.id.toLowerCase(), at, payload: { battery: r.data.battery, warnings: r.data.warnings } });
  }
  return out;
}

export function registerVehicleEventRoutes(app: Hono, deps: VehicleEventDeps): void {
  const { store, verifier, log } = deps;
  const limiter = new RateLimiter(deps.limit ?? { perSecond: 0.2, burst: 20 });
  const now = deps.nowMs ?? (() => Date.now());

  app.post(
    '/v1/vehicle-events',
    bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'payload too large' }, 413) }),
    async (c) => {
      c.header('Cache-Control', 'no-store');
      if (!verifier) return c.json({ error: 'not configured' }, 503);
      const token = /^Bearer ([^\s]+)$/i.exec(c.req.header('Authorization') ?? '')?.[1];
      if (!token) {
        c.header('WWW-Authenticate', 'Bearer');
        return c.json({ error: 'unauthorized' }, 401);
      }
      let claims: Claims;
      try {
        claims = await verifier.verify(token);
      } catch (err) {
        if (!(err instanceof AuthError)) log.error('token verification failed', { error: errorMessage(err) });
        c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
        return c.json({ error: 'unauthorized' }, 401);
      }
      // Rider devices are anonymous accounts: never crew.
      if (claims.isAnonymous) return c.json({ error: 'not found' }, 404);
      const wait = limiter.take(claims.sub, now());
      if (wait > 0) {
        c.header('Retry-After', String(Math.ceil(wait)));
        return c.json({ error: 'too many requests' }, 429);
      }
      const body = batch.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: 'invalid request' }, 400);
      const events = healthEvents(body.data.events, now());
      if (events.length > 0) {
        try {
          await store.keepPhoneHealth(claims.sub, body.data.deviceId, events);
        } catch (err) {
          // Never the device ID: it is the credential of /v1/positions.
          log.error('phone health not stored', { error: errorMessage(err) });
          return c.json({ error: 'temporarily unavailable' }, 503);
        }
      }
      return c.json({ result: 'ok', received: body.data.events.length }, 200);
    },
  );
}
