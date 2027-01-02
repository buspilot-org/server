import { existsSync } from 'node:fs';
import { BlockList, isIP } from 'node:net';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { SmtpConfig } from './mail/smtp.ts';
import type { AlertConfig } from './alerts/dispatcher.ts';
import { defaultAlertConfig } from './alerts/dispatcher.ts';
import type { ServiceAccount } from './alerts/fcm.ts';
import { loadServiceAccount } from './alerts/fcm.ts';
import type { StreamLimits } from './live/streams.ts';
import { defaultStreamLimits } from './live/streams.ts';
import type { PositionLimits } from './http/positions.ts';
import { defaultPositionLimits } from './http/positions.ts';
import { addSecrets } from './log.ts';
import type { S3SourceConfig } from './timetables/source.ts';

/**
 * Engine configuration. Thresholds come from internal/concept/engine.md and
 * arrival-alerts.md; every value marked "assumption" there still needs
 * checking against real tracks from the pilot.
 *
 * All thresholds are global for now. Per-operator overrides (kindergarten vs.
 * hotel shuttle) are an open question in engine.md.
 */
export interface Thresholds {
  /** Trip window opens this long before the scheduled start (s). */
  tripWindowBeforeS: number;
  /** Trip window closes this long after the scheduled end (s). */
  tripWindowAfterS: number;

  /** Search window behind the current progress, for GPS jitter (m). */
  windowBehindM: number;
  /** Search window ahead of the current progress (m), at least. */
  windowAheadM: number;
  /** The window ahead also grows with time since the last accepted fix × this speed (m/s). */
  windowMaxSpeedMps: number;

  /** Distance to the route line that counts as on route (m). */
  onRouteM: number;
  /** Distance to the route line that counts as away from the route (m). */
  offRouteM: number;
  /** Away from the route for longer than this → off route (s). */
  offRouteAfterS: number;
  /** Consecutive on-route fixes needed to leave the off-route state. */
  backOnRouteFixes: number;

  /**
   * A forward move further than onRouteM plus the time since the previous
   * fix at this speed is a jump (km/h). Covers trackers reporting every
   * minute at normal speeds.
   */
  jumpSpeedKmh: number;
  /** An earlier pass of the route this far behind the progress still makes a position ambiguous (m). */
  ambiguityBehindM: number;
  /** Consistent fixes needed before a jump or an ambiguous position is accepted; all but one must be moving. */
  jumpConfirmFixes: number;
  /** A confirmation must cover at least this distance along the route (m): a standing bus confirms nothing. */
  jumpConfirmMinAdvanceM: number;
  /** Above this speed the GPS course must match the direction of the route (km/h)… */
  headingCheckMinSpeedKmh: number;
  /** …within this angle (degrees). Tells apart the two directions of a street served twice. */
  headingToleranceDeg: number;
  /** Two candidates whose distance ahead differs by less than this are a tie, broken by the schedule (m). */
  tieMarginM: number;

  /** Automatic trip start: the bus must be within this progress from the start of the route (m). */
  autoStartMaxProgressM: number;
  /** Automatic trip start: within this distance of the first stop counts as "at the first stop" (m). */
  autoStartFirstStopM: number;
  /** Automatic trip start: consecutive fixes moving in route direction… */
  autoStartConfirmFixes: number;
  /** …covering at least this distance along the route (m). A parked bus never starts a trip. */
  autoStartMinAdvanceM: number;

  /** Arrived: within this distance of the stop, measured along the route (m). */
  arrivedRadiusM: number;
  /** Arrived: slower than this (km/h). */
  arrivedMaxSpeedKmh: number;
  /** Departed: progress beyond the stop by more than this (m). */
  departedMarginM: number;
  /** Passed without stopping: progress beyond the stop by more than this (m). */
  passedMarginM: number;
  /** Final stop at the end of the shape: the bus has left it when it is this far from the stop (m)… */
  finalLeaveM: number;
  /** …for this many consecutive fixes (GPS multipath while parked). */
  finalLeaveFixes: number;

  /** Live trip along planned stops (no shape): near a stop within this distance (m). */
  itineraryArrivedRadiusM: number;
  /** …left the stop the bus was at: farther than this (m)… */
  itineraryLeaveM: number;
  /** …for this many consecutive fixes. */
  itineraryLeaveFixes: number;
  /** A stop at most this many places after the next open stop can be arrived at by skipping the ones between… */
  itinerarySkipStops: number;
  /** …once the bus has stood near it this long (s)… */
  itinerarySkipDwellS: number;
  /** …and not earlier than this before its planned time (s). */
  itinerarySkipEarlyS: number;
  /** Stops in any order: one of several still open is arrived at once the bus has been near it this long (s): driving past, or a short red light, is no stop. */
  itineraryAnyOrderDwellS: number;
  /** Stops in any order: the bus is on its way to the nearest open one when it is this much nearer to it than to the others, and than it was at the last stop (ratio of straight-line distances). */
  itineraryAnyOrderLeadRatio: number;
  /** ETA without planned times: straight-line distance × this factor (roads are not straight)… */
  itineraryDetourFactor: number;
  /** …at this speed (km/h). */
  itinerarySpeedKmh: number;

  /** No position for longer than this during a trip → stale (s). */
  staleAfterS: number;
  /**
   * vehicle_state (for the admin console) is written at most this often per
   * vehicle (s); at once when the trip, the off-route state or staleness
   * changes. Riders get positions from the live API, not from Supabase.
   */
  vehicleStateIntervalS: number;
  /**
   * recent_position (48 hours: restarts, trip tracks) keeps a fix at most
   * this often per vehicle (s); at once when the phase or the trip changes or
   * the fix reached a stop. 0: every fix (server#246).
   */
  recentPositionIntervalS: number;
  /**
   * Off duty (no trip window open), vehicle_state only records when the
   * vehicle was last seen (no coordinates): at most this often (s).
   */
  offDutyStateIntervalS: number;
  /**
   * Before departure, inside the trip window: the bus counts as "at the
   * first stop" within this straight-line distance of it (m). A bit more
   * than autoStartFirstStopM, as buses wait in a bay or a lay-by near the
   * pole; stated in the live API and vehicle_state without coordinates.
   */
  atStartStopM: number;
  /**
   * A bus that stood at the first stop (atStartStopStayS) and whose phone
   * then goes silent still counts as waiting there for this long after its
   * last position (s): the phone's stop detection pauses positions on
   * purpose. The crew app's heartbeat while paused (a position about every
   * 15 min) + staleAfterS; also covers the default 15 min between the
   * window opening and the planned start, should the heartbeat come late.
   */
  atStartStopPausedS: number;
  /**
   * …if it had stood this long (s). The crew app's phone pauses after 5 min
   * without movement; a bit less, as the fixes do not start on the second.
   */
  atStartStopStayS: number;

  /**
   * At its last stop, a trip ends after this long (s) when the bus's next
   * trip starts there (nextTripFromFinalStop): time to let everybody off.
   */
  finalStopNextTripS: number;
  /** …and after this long (s) when that trip leaves within finalStopNextTripS, or should have left. Longer than the push about the arrival is retried. */
  finalStopNextTripSoonS: number;
  /**
   * Where its trip before ended, a bus may still move up to a bay or drive
   * off to the depot: more than earlyStartS before the planned start (s), it
   * starts the next trip only after this way along the route (m).
   */
  earlyStartS: number;
  earlyStartMinAdvanceM: number;

  /** ETA lower bound: the remaining distance at this speed (km/h). */
  etaMaxSpeedKmh: number;
  /** Only write an ETA when it moved by at least this much (s). */
  etaWriteThresholdS: number;

  /** Fixes more than this far in the future are dropped (s). */
  maxFutureFixS: number;
}

export const defaultThresholds: Thresholds = {
  tripWindowBeforeS: 15 * 60,
  tripWindowAfterS: 30 * 60,
  windowBehindM: 30,
  windowAheadM: 1500,
  windowMaxSpeedMps: 25,
  onRouteM: 50,
  offRouteM: 100,
  offRouteAfterS: 60,
  backOnRouteFixes: 3,
  jumpSpeedKmh: 80,
  ambiguityBehindM: 130,
  jumpConfirmFixes: 3,
  jumpConfirmMinAdvanceM: 20,
  headingCheckMinSpeedKmh: 10,
  headingToleranceDeg: 90,
  tieMarginM: 100,
  autoStartMaxProgressM: 1000,
  autoStartFirstStopM: 50,
  autoStartConfirmFixes: 2,
  autoStartMinAdvanceM: 30,
  arrivedRadiusM: 30,
  arrivedMaxSpeedKmh: 5,
  departedMarginM: 20,
  passedMarginM: 50,
  finalLeaveM: 50,
  finalLeaveFixes: 2,
  itineraryArrivedRadiusM: 75, // Also in the database: private.trip_served (20270321100000_end_trip_open_stops.sql).
  itineraryLeaveM: 150,
  itineraryLeaveFixes: 3,
  itinerarySkipStops: 2,
  itinerarySkipDwellS: 180,
  itinerarySkipEarlyS: 3600,
  itineraryAnyOrderDwellS: 20,
  itineraryAnyOrderLeadRatio: 0.5,
  itineraryDetourFactor: 1.3,
  itinerarySpeedKmh: 30,
  staleAfterS: 120,
  vehicleStateIntervalS: 30,
  recentPositionIntervalS: 10,
  offDutyStateIntervalS: 300,
  atStartStopM: 75,
  atStartStopPausedS: 17 * 60,
  atStartStopStayS: 4 * 60,
  finalStopNextTripS: 120,
  finalStopNextTripSoonS: 60,
  earlyStartS: 3 * 60,
  earlyStartMinAdvanceM: 150,
  etaMaxSpeedKmh: 60,
  etaWriteThresholdS: 30,
  maxFutureFixS: 300,
};

/** Where imported timetables come from (server#173, src/timetables/). */
export interface TimetablesConfig {
  /** The gtfs service's bucket (read-only access), a folder with the same layout, or none. */
  source: { kind: 's3'; s3: S3SourceConfig } | { kind: 'fs'; dir: string } | null;
  /** Where the current file is kept across restarts. */
  dataDir: string;
  /** How often the manifest is checked (s). */
  syncS: number;
}

function timetablesConfig(env: NodeJS.ProcessEnv): TimetablesConfig {
  const kind = env.TIMETABLES_SOURCE ?? 'off';
  const dataDir = env.TIMETABLES_DATA_DIR || join(tmpdir(), 'buspilot-timetables');
  const syncS = int(env, 'TIMETABLES_SYNC_SECONDS', 300);
  if (kind === 'off') return { source: null, dataDir, syncS };
  if (kind === 'fs') {
    const dir = env.TIMETABLES_DIR ?? '';
    if (dir === '') throw new Error('TIMETABLES_SOURCE=fs needs TIMETABLES_DIR');
    return { source: { kind: 'fs', dir }, dataDir, syncS };
  }
  if (kind !== 's3') throw new Error('TIMETABLES_SOURCE must be s3, fs or off');
  const endpoint = env.TIMETABLES_S3_ENDPOINT ?? '';
  const bucket = env.TIMETABLES_S3_BUCKET ?? '';
  const accessKeyId = env.TIMETABLES_S3_ACCESS_KEY_ID ?? '';
  const secretAccessKey = env.TIMETABLES_S3_SECRET_ACCESS_KEY ?? '';
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error('TIMETABLES_SOURCE=s3 needs TIMETABLES_S3_ENDPOINT, TIMETABLES_S3_BUCKET, TIMETABLES_S3_ACCESS_KEY_ID and TIMETABLES_S3_SECRET_ACCESS_KEY');
  }
  addSecrets(accessKeyId, secretAccessKey);
  return { source: { kind: 's3', s3: { endpoint, bucket, accessKeyId, secretAccessKey, region: env.TIMETABLES_S3_REGION ?? 'auto' } }, dataDir, syncS };
}

export interface AppConfig {
  databaseUrl: string;
  timetables: TimetablesConfig;
  /** The OsmAnd endpoint /v1/positions. */
  positions: PositionLimits;
  port: number;
  host: string;
  cacheReloadS: number;
  /** While the change log is live, the cache is read whole only this often, and when the date changes (server#283). */
  cacheFallbackReloadS: number;
  /** Safety-net reload of open shifts (s); shift changes are also picked up by LISTEN. */
  shiftReloadS: number;
  schedulerIntervalS: number;
  tickS: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  thresholds: Thresholds;
  /** Push (FCM HTTP v1); null when no service account is configured: alerts are off. */
  push: { serviceAccount: ServiceAccount; projectId: string; targetField: 'fid' | 'token' } | null;
  /**
   * ALERTS_DRY_RUN (server#15): arrival alerts are claimed and logged, never
   * sent, even with FCM configured; news pushes and retention warnings are
   * off. Off by default, also without FCM: a dry run uses up alerts in the
   * database, so it is only switched on on purpose.
   */
  alertsDryRun: boolean;
  /** GTFS-Realtime feeds of the operators that publish their timetable (server#45). Off: their addresses answer 404. */
  gtfsRt: boolean;
  /** The public API (server#452). `host`: the host name that shows only the API; null: it is only under /api of the engine's own address. */
  publicApi: { on: boolean; host: string | null; mcp: boolean };
  /** Imported feeds whose publishers' live data is read (server#47): their feed keys, `all`, or null: off. */
  publisherRealtime: 'all' | ReadonlySet<string> | null;
  /** The operator's own Valhalla (server#124), for legs of live trips without planned times; null: off, the straight line. */
  routingUrl: string | null;
  /** Why routing is off although ROUTING_URL is set, for the start log; null otherwise. */
  routingOff: string | null;
  alerts: AlertConfig;
  /** Emails to owners about support access (server#198); null: off (nothing set, or see `mailOff`). */
  mail: SmtpConfig | null;
  /** Why mail is off although some of its settings are there, for the start log; null otherwise. Never contains a value. */
  mailOff: string | null;
  /** Buspilot Office's address, shown in those emails; null: not shown. */
  officeUrl: string | null;
  subscriptionReloadS: number;
  /** While the change log is live: subscriptions are read whole only this often (server#243). */
  subscriptionFallbackReloadS: number;
  /**
   * The change log (server#283): the engine follows the publication by
   * logical replication on its own connection. null: off (ENGINE_REPLICATION=0,
   * or REPLICATION_DATABASE_URL missing or refused: see `replicationOff`).
   */
  replication: ReplicationConfig | null;
  /** Why the change log is off although ENGINE_REPLICATION is on, for the start log; null otherwise. Never contains the URL. */
  replicationOff: string | null;
  live: {
    /** Supabase project URL for the signing keys (JWKS); null: member endpoints are off (503). */
    supabaseUrl: string | null;
    /** Expected `iss` of access tokens; default `<supabaseUrl>/auth/v1`. */
    jwtIssuer: string | null;
    /** Safety-net reload of the live directory's access and follows (s); changes are also picked up by LISTEN. */
    reloadS: number;
    /** Safety-net reload of the live directory's schedule and trips (s), which are notified on change (server#239). */
    slowReloadS: number;
    /** Route views list trips starting or ended within this time of now (server#298). */
    routeWindowMinutes: number;
    /** Members get 503 when access data could not be reloaded for this long (s). */
    maxAgeS: number;
    /** Header with the client IP set by a trusted proxy (e.g. CF-Connecting-IP); null: no per-IP stream limit. */
    clientIpHeader: string | null;
    streams: StreamLimits;
    /** Route channels on Centrifugo (server#312); null: off, route views only on the Engine's own streams. */
    centrifugo: CentrifugoConfig | null;
  };
}

const MAIL_VARS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASSWORD', 'MAIL_FROM'] as const;

/**
 * The mail server, with the names the Edge Functions use. All five or none;
 * a wrong setting switches mail off with a reason instead of stopping the
 * engine: buses matter more.
 */
export function mailConfig(env: NodeJS.ProcessEnv): { mail: SmtpConfig | null; mailOff: string | null; officeUrl: string | null } {
  const get = (n: string): string => (env[n] ?? '').trim();
  const officeUrl = get('OFFICE_URL').replace(/\/+$/, '') || null;
  const off = (mailOff: string | null): ReturnType<typeof mailConfig> => ({ mail: null, mailOff, officeUrl });
  // As written too: the password goes out untrimmed.
  const password = env.SMTP_PASSWORD ?? '';
  addSecrets(password, password.trim());
  const missing = MAIL_VARS.filter((n) => get(n) === '');
  if (missing.length === MAIL_VARS.length) return off(null);
  if (missing.length > 0) return off(`missing: ${missing.join(', ')}`);
  const port = Number(get('SMTP_PORT'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) return off('SMTP_PORT is not a port number');
  if (!/^(?:(?:"[^"]*"\s*|[^<>@,"]*)<[^\s<>@,]+@[^\s<>@,]+>|[^\s<>@,]+@[^\s<>@,]+)$/.test(get('MAIL_FROM'))) return off('MAIL_FROM must be one address, e.g. Buspilot <noreply@example.org>');
  if (officeUrl !== null && !/^https?:\/\/[^\s]+$/.test(officeUrl)) return off('OFFICE_URL must start with https:// (or http://)');
  return { mail: { host: get('SMTP_HOST'), port, user: get('SMTP_USER'), password, from: get('MAIL_FROM') }, mailOff: null, officeUrl };
}

export interface CentrifugoConfig {
  /** Centrifugo's HTTP server API (reachable only from the Engine). */
  apiUrl: string;
  apiKey: string;
  /** HMAC key of connection and subscription tokens, shared with Centrifugo. */
  tokenSecret: string;
  /** Where clients connect (ws:// or wss://), handed out with the tokens. */
  clientUrl: string;
  /** Token lifetime (s): how long a client that resubscribes on purpose can keep a channel after losing access. */
  tokenTtlS: number;
}

const CENTRIFUGO_VARS = ['CENTRIFUGO_API_URL', 'CENTRIFUGO_API_KEY', 'CENTRIFUGO_TOKEN_SECRET', 'CENTRIFUGO_CLIENT_URL'] as const;

/** All four variables, or none (off). Never puts a value in an error. */
function centrifugoConfig(env: NodeJS.ProcessEnv): CentrifugoConfig | null {
  const missing = CENTRIFUGO_VARS.filter((n) => (env[n] ?? '').trim() === '');
  if (missing.length === CENTRIFUGO_VARS.length) return null;
  if (missing.length > 0) throw new Error(`Centrifugo needs ${CENTRIFUGO_VARS.join(', ')} (or none of them); missing: ${missing.join(', ')}`);
  const get = (n: typeof CENTRIFUGO_VARS[number]): string => (env[n] ?? '').trim();
  const url = (n: typeof CENTRIFUGO_VARS[number], schemes: readonly string[]): string => {
    let u: URL;
    try {
      u = new URL(get(n));
    } catch {
      throw new Error(`${n} must be a URL`);
    }
    if (!schemes.includes(u.protocol)) throw new Error(`${n} must start with ${schemes.map((x) => `${x}//`).join(' or ')}`);
    return get(n).replace(/\/+$/, '');
  };
  if (get('CENTRIFUGO_TOKEN_SECRET').length < 32) throw new Error('CENTRIFUGO_TOKEN_SECRET must be at least 32 characters');
  if (get('CENTRIFUGO_API_KEY').length < 16) throw new Error('CENTRIFUGO_API_KEY must be at least 16 characters');
  const tokenTtlS = int(env, 'CENTRIFUGO_TOKEN_TTL_SECONDS', 600);
  if (tokenTtlS < 60 || tokenTtlS > 3600) throw new Error('CENTRIFUGO_TOKEN_TTL_SECONDS must be between 60 and 3600');
  return {
    apiUrl: url('CENTRIFUGO_API_URL', ['http:', 'https:']),
    apiKey: get('CENTRIFUGO_API_KEY'),
    tokenSecret: get('CENTRIFUGO_TOKEN_SECRET'),
    clientUrl: url('CENTRIFUGO_CLIENT_URL', ['ws:', 'wss:']),
    tokenTtlS,
  };
}

/** `PUBLIC_API_HOST`: a host name alone. A wrong one stops the engine: the internal addresses would answer there. */
function publicApiHost(env: NodeJS.ProcessEnv): string | null {
  const host = (env.PUBLIC_API_HOST ?? '').trim().toLowerCase();
  if (host === '') return null;
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(host)) throw new Error('PUBLIC_API_HOST must be a host name without https://, port or path, e.g. api.example.org');
  return host;
}

/** `PUBLISHER_REALTIME`: feed keys separated by commas, or `all`; empty or `off`: none. */
function publisherRealtime(env: NodeJS.ProcessEnv): 'all' | ReadonlySet<string> | null {
  const raw = (env.PUBLISHER_REALTIME ?? '').trim();
  if (raw === '' || raw === 'off' || raw === '0') return null;
  if (raw === 'all') return 'all';
  const keys = raw.split(',').map((k) => k.trim()).filter((k) => k !== '');
  // A typing error would otherwise be a feed that silently stays without live data.
  const bad = keys.find((k) => !/^[a-z0-9][a-z0-9._-]*-[a-z0-9._-]+$/i.test(k));
  if (keys.length === 0 || bad !== undefined) throw new Error(`PUBLISHER_REALTIME must be off, all or feed keys separated by commas, not ${bad ?? raw}`);
  return new Set(keys);
}

/** This machine and private networks, nothing else. */
const PRIVATE_ADDRESSES = new BlockList();
for (const [net, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10]] as const) PRIVATE_ADDRESSES.addSubnet(net, bits, 'ipv4');
PRIVATE_ADDRESSES.addAddress('::1', 'ipv6');
PRIVATE_ADDRESSES.addSubnet('fc00::', 7, 'ipv6');

/** Names that lead nowhere outside: a Compose service (one word), or a private zone. */
const PRIVATE_NAME = /^(?:[a-z0-9_](?:[a-z0-9_-]*[a-z0-9])?|(?:[a-z0-9_-]+\.)+(?:internal|local|localhost|lan|home\.arpa))$/i;

/**
 * `ROUTING_URL`: the address of the operator's own Valhalla. The engine sends
 * it stops and, when a bus is on its way to the first stop or has left the
 * routed line, where the bus is, so an address on the public internet is refused. A wrong value switches routing
 * off with a reason instead of stopping the engine.
 */
export function routingConfig(env: NodeJS.ProcessEnv): { routingUrl: string | null; routingOff: string | null } {
  const raw = (env.ROUTING_URL ?? '').trim();
  if (raw === '' || raw === 'off' || raw === '0') return { routingUrl: null, routingOff: null };
  const off = (routingOff: string): ReturnType<typeof routingConfig> => ({ routingUrl: null, routingOff });
  const url = URL.parse(raw);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return off('ROUTING_URL must start with http:// or https://');
  if (url.username !== '' || url.password !== '' || url.pathname !== '/' || url.search !== '' || url.hash !== '') return off('ROUTING_URL must be only a host and port, e.g. http://valhalla:8002');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0 ? !PRIVATE_ADDRESSES.check(host, isIP(host) === 6 ? 'ipv6' : 'ipv4') : !PRIVATE_NAME.test(host) || host.startsWith('xn--')) return off('ROUTING_URL must be your own routing service on a private network: buses\' positions go there');
  return { routingUrl: url.origin, routingOff: null };
}

/** A whole number ≥ 0 (e.g. no trip window before the start). */
function nonNegativeInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a whole number ≥ 0`);
  return Number(raw);
}

/** 1/true/yes/on or 0/false/no/off (any case); unset or empty: the fallback. */
function flag(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = (env[name] ?? '').trim().toLowerCase();
  if (raw === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  throw new Error(`${name} must be 1 or 0 (true or false)`);
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function clientIpHeader(env: NodeJS.ProcessEnv): string | null {
  const h = (env.LIVE_CLIENT_IP_HEADER ?? '').trim();
  if (h === '') return null;
  if (!/^[A-Za-z0-9-]+$/.test(h)) throw new Error('LIVE_CLIENT_IP_HEADER must be a header name, e.g. CF-Connecting-IP');
  return h.toLowerCase();
}

/**
 * Checks DATABASE_URL the way the Postgres driver (postgres.js) reads it and
 * returns the password (decoded and as written), so it can be hidden in logs.
 * The driver ends the host part at the first `/` or `?`. A `/` or `?` in the
 * password that isn't percent-encoded therefore cuts it: the user and the
 * start of the password become the host name and port, and appear in
 * connection errors (server#107). Such a URL is refused here, with a message
 * that never contains the value. A URL that works with the driver passes.
 */
export function checkDatabaseUrl(value: string): string[] {
  const hint = 'DATABASE_URL must be a postgres:// URL; percent-encode special characters in the user and password (for example / as %2F, ? as %3F, @ as %40, # as %23, % as %25)';
  const m = /^(postgres|postgresql):\/\//.exec(value);
  if (!m) throw new Error(hint);
  const rest = value.slice(m[0].length);
  const end = rest.search(/[/?]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const at = authority.lastIndexOf('@');
  // An "@" only after the host part: the user info was cut off.
  if (at === -1 && rest.includes('@')) throw new Error(hint);
  const userinfo = at === -1 ? '' : authority.slice(0, at);
  const colon = userinfo.indexOf(':');
  const password = colon === -1 ? '' : userinfo.slice(colon + 1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(password);
  } catch {
    throw new Error(hint);
  }
  return [password, decoded].filter((p) => p !== '');
}

export interface ReplicationConfig {
  /** postgres:// URL of the replication role (buspilot_engine_replication); a direct connection, not a pooler. */
  databaseUrl: string;
  publication: string;
}

/** Hosts reached without leaving the machine (a local Supabase): plain connections are allowed there. */
function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);
}

/**
 * The change log's connection (server#283). It crosses the internet, so
 * certificate verification is required (`sslmode=verify-full`, with
 * `sslrootcert` for a private CA), except on the local machine. A missing or
 * refused URL turns the change log off (the engine falls back to reloads)
 * instead of stopping the engine.
 */
export function replicationConfig(env: NodeJS.ProcessEnv): { replication: ReplicationConfig | null; replicationOff: string | null } {
  if (!flag(env, 'ENGINE_REPLICATION', true)) return { replication: null, replicationOff: null };
  const databaseUrl = env.REPLICATION_DATABASE_URL ?? '';
  if (databaseUrl === '') return { replication: null, replicationOff: 'REPLICATION_DATABASE_URL is not set' };
  try {
    addSecrets(...checkDatabaseUrl(databaseUrl));
  } catch {
    return { replication: null, replicationOff: 'REPLICATION_DATABASE_URL is not a valid postgres:// URL (percent-encode special characters)' };
  }
  let url: URL;
  try {
    url = new URL(databaseUrl.replace(/^postgres(ql)?:/, 'http:'));
  } catch {
    return { replication: null, replicationOff: 'REPLICATION_DATABASE_URL is not a valid postgres:// URL' };
  }
  // The client takes the last of repeated parameters, these checks the first: refuse repeats.
  if (['sslmode', 'ssl', 'sslrootcert', 'host', 'hostaddr'].some((k) => url.searchParams.getAll(k).length > 1)) {
    return { replication: null, replicationOff: 'REPLICATION_DATABASE_URL repeats a connection parameter (sslmode, sslrootcert, host)' };
  }
  // The client would take a host from these over the URL's (and skip the TLS rule below for "localhost").
  if (url.searchParams.has('host') || url.searchParams.has('hostaddr')) {
    return { replication: null, replicationOff: 'REPLICATION_DATABASE_URL must name its host in the URL, not in host= or hostaddr=' };
  }
  const ca = url.searchParams.get('sslrootcert');
  if (ca !== null && ca !== 'system' && !existsSync(ca)) {
    return { replication: null, replicationOff: 'the CA file in REPLICATION_DATABASE_URL (sslrootcert) does not exist' };
  }
  if (!isLocalHost(url.hostname) && url.searchParams.get('sslmode') !== 'verify-full') {
    return { replication: null, replicationOff: 'REPLICATION_DATABASE_URL must use sslmode=verify-full (and sslrootcert=<CA file> for a private CA)' };
  }
  return { replication: { databaseUrl, publication: env.REPLICATION_PUBLICATION || 'buspilot_engine' }, replicationOff: null };
}

/** Reads the configuration from the environment. Throws on missing or invalid values. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env.DATABASE_URL ?? '';
  if (databaseUrl === '') throw new Error('DATABASE_URL is required');
  addSecrets(...checkDatabaseUrl(databaseUrl));
  const positions: PositionLimits = {
    perDevice: {
      perSecond: int(env, 'POSITIONS_RATE_PER_DEVICE', defaultPositionLimits.perDevice.perSecond),
      burst: int(env, 'POSITIONS_BURST_PER_DEVICE', defaultPositionLimits.perDevice.burst),
    },
    perIp: {
      perSecond: int(env, 'POSITIONS_RATE_PER_IP', defaultPositionLimits.perIp.perSecond),
      burst: int(env, 'POSITIONS_BURST_PER_IP', defaultPositionLimits.perIp.burst),
    },
    maxPastFixS: int(env, 'POSITIONS_MAX_AGE_HOURS', defaultPositionLimits.maxPastFixS / 3600) * 3600,
  };
  const logLevel = env.LOG_LEVEL ?? 'info';
  if (logLevel !== 'debug' && logLevel !== 'info' && logLevel !== 'warn' && logLevel !== 'error') {
    throw new Error('LOG_LEVEL must be debug, info, warn or error');
  }
  const thresholds: Thresholds = {
    ...defaultThresholds,
    vehicleStateIntervalS: int(env, 'VEHICLE_STATE_INTERVAL_SECONDS', defaultThresholds.vehicleStateIntervalS),
    recentPositionIntervalS: nonNegativeInt(env, 'RECENT_POSITION_INTERVAL_SECONDS', defaultThresholds.recentPositionIntervalS),
    // Trip windows are also the privacy windows (engine/README.md).
    tripWindowBeforeS: nonNegativeInt(env, 'TRIP_WINDOW_BEFORE_MINUTES', defaultThresholds.tripWindowBeforeS / 60) * 60,
    tripWindowAfterS: nonNegativeInt(env, 'TRIP_WINDOW_AFTER_MINUTES', defaultThresholds.tripWindowAfterS / 60) * 60,
    atStartStopM: int(env, 'AT_START_STOP_RADIUS_METERS', defaultThresholds.atStartStopM),
  };
  const supabaseUrl = (env.SUPABASE_URL ?? '').replace(/\/+$/, '') || null;
  if (supabaseUrl !== null && !/^https?:\/\/[^/\s]+$/.test(supabaseUrl)) throw new Error('SUPABASE_URL must be the project URL, e.g. https://<ref>.supabase.co');
  const serviceAccount = loadServiceAccount(env);
  const target = env.FCM_TARGET ?? 'fid';
  if (target !== 'fid' && target !== 'token') throw new Error('FCM_TARGET must be fid or token');
  const delayRaw = env.ALERT_DELAY_MINUTES;
  const delayMinutes = delayRaw === undefined || delayRaw === '' ? defaultAlertConfig.delayThresholdS / 60 : Number(delayRaw);
  if ((delayRaw !== undefined && delayRaw !== '' && !/^\d+$/.test(delayRaw)) || !Number.isInteger(delayMinutes) || delayMinutes < 0) throw new Error('ALERT_DELAY_MINUTES must be a whole number ≥ 0 (0 = no delay alerts)');
  const config: AppConfig = {
    databaseUrl,
    timetables: timetablesConfig(env),
    positions,
    port: int(env, 'PORT', 8080),
    host: env.HOST ?? '0.0.0.0',
    cacheReloadS: int(env, 'CACHE_RELOAD_SECONDS', 300),
    cacheFallbackReloadS: int(env, 'CACHE_FALLBACK_RELOAD_SECONDS', 6 * 3600),
    shiftReloadS: int(env, 'SHIFT_RELOAD_SECONDS', 300),
    schedulerIntervalS: int(env, 'SCHEDULER_INTERVAL_SECONDS', 3600),
    tickS: int(env, 'TICK_SECONDS', 30),
    logLevel,
    thresholds,
    push: serviceAccount === null ? null : {
      serviceAccount,
      projectId: env.FCM_PROJECT_ID || serviceAccount.projectId,
      targetField: target,
    },
    alertsDryRun: flag(env, 'ALERTS_DRY_RUN', false),
    gtfsRt: flag(env, 'GTFS_RT', false),
    publicApi: { on: flag(env, 'PUBLIC_API', false), host: publicApiHost(env), mcp: flag(env, 'PUBLIC_API_MCP', false) },
    publisherRealtime: publisherRealtime(env),
    ...routingConfig(env),
    alerts: { ...defaultAlertConfig, staleAfterS: thresholds.staleAfterS, delayThresholdS: delayMinutes * 60 },
    ...mailConfig(env),
    subscriptionReloadS: int(env, 'SUBSCRIPTION_RELOAD_SECONDS', 60),
    subscriptionFallbackReloadS: int(env, 'SUBSCRIPTION_FALLBACK_RELOAD_SECONDS', 1800),
    ...replicationConfig(env),
    live: {
      supabaseUrl,
      jwtIssuer: env.SUPABASE_JWT_ISSUER || null,
      reloadS: int(env, 'LIVE_RELOAD_SECONDS', 60),
      slowReloadS: int(env, 'LIVE_SLOW_RELOAD_SECONDS', 900),
      routeWindowMinutes: int(env, 'LIVE_ROUTE_WINDOW_MINUTES', 60),
      maxAgeS: int(env, 'LIVE_MAX_AGE_SECONDS', 300),
      clientIpHeader: clientIpHeader(env),
      streams: {
        ...defaultStreamLimits,
        maxTotal: int(env, 'LIVE_STREAMS_MAX', defaultStreamLimits.maxTotal),
        maxPerUser: int(env, 'LIVE_STREAMS_PER_USER', defaultStreamLimits.maxPerUser),
        warnPerUser: int(env, 'LIVE_STREAMS_WARN_PER_USER', defaultStreamLimits.warnPerUser),
        maxPerIp: int(env, 'LIVE_STREAMS_PER_IP', defaultStreamLimits.maxPerIp),
        heartbeatS: int(env, 'LIVE_HEARTBEAT_SECONDS', defaultStreamLimits.heartbeatS),
      },
      centrifugo: centrifugoConfig(env),
    },
  };
  const s = config.live.streams;
  if (s.warnPerUser >= s.maxPerUser) {
    throw new Error('LIVE_STREAMS_WARN_PER_USER must be below LIVE_STREAMS_PER_USER: it is the level that is only logged');
  }
  return config;
}
