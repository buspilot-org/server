/**
 * `GET|POST /v1/positions`: positions straight from the crew app (Traccar
 * Client SDK, OsmAnd protocol, osmand.ts) or another OsmAnd sender. Internal
 * concept positions.md, server#41.
 *
 * Answers, chosen for a sender that retries every non-2xx forever, oldest
 * position first:
 *
 * - `200 {"result":"ok"}` for every position the engine took or dropped on
 *   purpose: processed, duplicate (same fix time), no usable fix, older than
 *   `maxPastFixS`, before the shift started, and a device that is no
 *   Buspilot vehicle now (or whose ID is shorter than MIN_DEVICE_ID_LENGTH). The same answer for known and unknown IDs, so
 *   IDs cannot be probed. Nothing about an unknown device is stored or
 *   logged, not even its ID.
 * - `400` without a device ID (not an OsmAnd sender).
 * - `429` with `Retry-After` above the rate limit per device ID or per client
 *   IP (the IP only with a trusted proxy header): the phone waits and resends.
 * - `503` while the engine starts or when the database write failed: the
 *   phone keeps the position and resends it.
 */
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Engine } from '../core/engine.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import { osmandDeviceId, parseOsmAnd } from '../osmand.ts';
import type { RateLimit } from './rate-limit.ts';
import { RateLimiter } from './rate-limit.ts';

/**
 * Shortest device ID taken on this unauthenticated route: the ID is the
 * credential. Shift phone IDs are at least this long anyway
 * (`private.is_tracking_device_id`; crew-app IDs are `bpv-` + 32 hex); a
 * shorter, guessable fixed device ID (`vehicle.traccar_device_id`, e.g. an
 * IMEI or `bus-1`) is treated as unknown here. Such devices can still send
 * through the deprecated Traccar route.
 */
export const MIN_DEVICE_ID_LENGTH = 16;

export interface PositionLimits {
  perDevice: RateLimit;
  perIp: RateLimit;
  /** Fixes older than this (s) are dropped: beyond recent_position's 48 hours. */
  maxPastFixS: number;
}

export const defaultPositionLimits: PositionLimits = {
  // A phone sends every 5–10 s; draining an offline queue is faster.
  perDevice: { perSecond: 5, burst: 300 },
  // Several phones behind one carrier NAT or depot Wi-Fi.
  perIp: { perSecond: 50, burst: 1000 },
  maxPastFixS: 48 * 3600,
};

export interface PositionDeps {
  engine: Engine;
  log: Logger;
  limits: PositionLimits;
  /** Lowercase header with the client IP from a trusted proxy (CF-Connecting-IP); null: no per-IP limit. */
  clientIpHeader: string | null;
  /** Wall clock in ms (tests). */
  nowMs?: () => number;
}

/** Query string and form body together; the body wins. */
async function readParams(c: Context): Promise<URLSearchParams> {
  const params = new URL(c.req.url).searchParams;
  if (c.req.method !== 'POST') return params;
  const type = (c.req.header('content-type') ?? '').toLowerCase();
  if (type !== '' && !type.startsWith('application/x-www-form-urlencoded') && !type.startsWith('text/plain')) return params;
  const text = await c.req.text();
  for (const [k, v] of new URLSearchParams(text)) params.set(k, v);
  return params;
}

export function registerPositionRoutes(app: Hono, deps: PositionDeps): void {
  const { engine, log, limits } = deps;
  const now = deps.nowMs ?? (() => Date.now());
  const byDevice = new RateLimiter(limits.perDevice);
  const byIp = new RateLimiter(limits.perIp);
  const ok = (c: Context): Response => c.json({ result: 'ok' }, 200);
  const tooMany = (c: Context, retryS: number): Response => {
    c.header('Retry-After', String(retryS));
    return c.json({ error: 'too many requests' }, 429);
  };

  app.on(
    ['GET', 'POST'],
    '/v1/positions',
    bodyLimit({ maxSize: 8 * 1024, onError: (c) => c.json({ error: 'payload too large' }, 413) }),
    async (c) => {
      const t = now();
      if (deps.clientIpHeader) {
        const ip = c.req.header(deps.clientIpHeader)?.split(',').at(-1)?.trim() || 'unknown';
        const wait = byIp.take(ip, t);
        if (wait > 0) return tooMany(c, wait);
      }
      if (!engine.loaded) {
        c.header('Retry-After', '10');
        return c.json({ error: 'not ready' }, 503);
      }
      const params = await readParams(c);
      const deviceId = osmandDeviceId(params);
      if (deviceId === null) return c.json({ error: 'missing id' }, 400);
      const wait = byDevice.take(deviceId, t);
      if (wait > 0) return tooMany(c, wait);
      // Unknown devices are dropped before the position is even parsed.
      if (deviceId.length < MIN_DEVICE_ID_LENGTH || !engine.vehicleForDevice(deviceId)) {
        engine.noteUnknownDevice();
        return ok(c);
      }
      const position = parseOsmAnd(deviceId, params);
      if (position === null || (t - position.fixTime.getTime()) / 1000 > limits.maxPastFixS) {
        engine.noteInvalidPosition();
        return ok(c);
      }
      try {
        const outcome = await engine.handlePosition(position);
        // IDs and outcomes only, never coordinates; no ID of a device that
        // turned out unknown (its shift ended meanwhile).
        if (outcome !== 'unknown_device') log.debug('position', { deviceId, result: outcome });
        return ok(c);
      } catch (err) {
        log.error('position processing failed', { error: errorMessage(err) });
        return c.json({ error: 'temporarily unavailable' }, 503);
      }
    },
  );
}
