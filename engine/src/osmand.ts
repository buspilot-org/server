/**
 * OsmAnd position protocol, as the Traccar Client SDK sends it (checked
 * against traccar-client-sdk v1.1.4, `core/.../HttpUploader.kt`, 2026-11-30):
 *
 *   POST <serverUrl>, application/x-www-form-urlencoded:
 *   id=<deviceId>&lat=34.69&lon=135.19&timestamp=1764800000&accuracy=8.0
 *   &altitude=12.0&speed=5.4&bearing=90.0&batt=80&charge=false[&alarm=…]
 *
 * - `timestamp`: fix time in Unix seconds; `speed` in knots; `bearing` in
 *   degrees; `lat`/`lon` are left out when the phone has no fix.
 * - Extra headers from the SDK config (e.g. `Authorization`) come along.
 * - With `buffer: true` (the crew app) the SDK stores every position in a
 *   local queue and uploads them one at a time, oldest first, until it gets
 *   a 2xx; any other answer is retried with backoff. So late positions arrive
 *   in order, a lost answer resends the same position, and an error answer
 *   blocks the phone's queue until the engine accepts it.
 *
 * Other OsmAnd senders (the OsmAnd app, older Traccar clients, GET) put the
 * same fields in the query string, sometimes as `deviceid`, `heading`,
 * `hdop` or with an ISO / millisecond timestamp; those are accepted too.
 * Unknown fields (batt, charge, alarm, altitude) are ignored: nothing but the
 * position is used.
 */
import type { PositionInput } from './core/types.ts';

const KNOTS_TO_KMH = 1.852;

/**
 * Shortest device ID taken on this unauthenticated route: the ID is the
 * credential. Shift phone IDs are at least this long anyway
 * (`private.is_tracking_device_id`; crew-app IDs are `bpv-` + 32 hex); a
 * shorter, guessable fixed device ID (`vehicle.traccar_device_id`, e.g. an
 * IMEI or `bus-1`) is treated as unknown here. Such devices can still send
 * through the deprecated Traccar route.
 */
export const MIN_DEVICE_ID_LENGTH = 16;

/** The device ID only, so unknown devices are dropped before anything else is read. */
export function osmandDeviceId(params: URLSearchParams): string | null {
  const id = (params.get('id') ?? params.get('deviceid') ?? '').trim();
  return id === '' || id.length > 128 ? null : id;
}

function num(params: URLSearchParams, ...names: string[]): number | null {
  for (const n of names) {
    const raw = params.get(n);
    if (raw === null || raw.trim() === '') continue;
    const v = Number(raw);
    return Number.isFinite(v) ? v : null;
  }
  return null;
}

/** Unix seconds (the SDK), Unix milliseconds, or an ISO 8601 date. */
function fixTime(raw: string | null): Date | null {
  if (raw === null || raw.trim() === '') return null;
  const s = raw.trim();
  if (/^\d+(\.\d+)?$/.test(s)) {
    const v = Number(s);
    // Seconds until the year 2286; larger values are milliseconds.
    const d = new Date(v < 1e10 ? v * 1000 : v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * The position, or null if it has no usable fix (no coordinates, coordinates
 * out of range, no time). Never throws, never echoes values: a phone must
 * not get stuck retrying a position the engine will never take.
 */
export function parseOsmAnd(deviceId: string, params: URLSearchParams): PositionInput | null {
  const lat = num(params, 'lat');
  const lon = num(params, 'lon');
  if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  const at = fixTime(params.get('timestamp'));
  if (at === null) return null;
  const speedKnots = num(params, 'speed');
  const course = num(params, 'bearing', 'heading');
  const accuracy = num(params, 'accuracy');
  const valid = params.get('valid');
  return {
    deviceId,
    positionId: null,
    fixTime: at,
    lat,
    lon,
    speedKmh: speedKnots === null ? 0 : Math.max(0, speedKnots * KNOTS_TO_KMH),
    course: course === null || course < 0 ? null : course % 360,
    accuracyM: accuracy !== null && accuracy > 0 ? accuracy : null,
    valid: valid === null || !/^(false|0)$/i.test(valid.trim()),
  };
}
