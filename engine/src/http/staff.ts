/**
 * System check for staff (server#31): can riders see this vehicle?
 *
 * - `GET /v1/staff/vehicles/:vehicleId/check`: one vehicle, for the crew app's
 *   check before a drive. Owners and editors of the operator, the crew of the
 *   vehicle's open shift, and drivers set for the vehicle.
 * - `GET /v1/staff/operators/:operatorId/status`: every active vehicle of the
 *   operator, for Office's status view. Owners and editors.
 *
 * Supabase access token in `Authorization: Bearer …` (staff accounts, not
 * anonymous rider devices). Answers are status codes only (README "System
 * check"); the apps turn them into words. Unknown vehicles and vehicles the
 * caller may not check both answer 404.
 *
 * The crew app asks every 15 s per bus (server#249): who may check a vehicle
 * (or an operator) is answered from the database, then kept for
 * `ACCESS_TTL_MS` unless the engine reloaded its shifts (a shift, its crew
 * or a vehicle changed: LISTEN buspilot_shift) or the live API its access
 * data (staff roles, drivers' vehicles) meanwhile. The database check is kept
 * for `DATABASE_TTL_MS`.
 */
import type { Context, Next } from 'hono';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { PositionCheck, RidersCheck, TripCheck } from '../core/check.ts';
import { ridersCheck, tripVehicle } from '../core/check.ts';
import type { Engine } from '../core/engine.ts';
import type { Vehicle } from '../core/types.ts';
import type { Claims, TokenVerifier } from '../live/auth.ts';
import { AuthError } from '../live/auth.ts';
import type { LiveHub } from '../live/hub.ts';
import type { Logger } from '../log.ts';
import { errorMessage } from '../log.ts';
import type { StaffStore, VehicleAccess } from '../store/store.ts';
import type { RateLimit } from './rate-limit.ts';
import { RateLimiter } from './rate-limit.ts';

export interface StaffDeps {
  engine: Engine;
  store: StaffStore;
  /** null: SUPABASE_URL is not set; these endpoints answer 503. */
  verifier: TokenVerifier | null;
  /** The live API's access data (rider reach); absent: riders `unknown`. */
  hub?: LiveHub;
  /** Arrival alerts: sent, off (no FCM), or claimed and logged only (ALERTS_DRY_RUN). */
  push: ServiceCheck['push'];
  checkDatabase?: () => Promise<void>;
  log: Logger;
  /** Requests per user (default 2/s, burst 30). */
  limit?: RateLimit;
  nowMs?: () => number;
}

type Env = { Variables: { claims: Claims } };

/** How long an access answer is kept, unless shifts or access data were reloaded (server#249). */
export const ACCESS_TTL_MS = 30_000;
/** How long the database check is kept (server#249). */
export const DATABASE_TTL_MS = 30_000;
/** Access answers kept at most (users × vehicles); expired ones are dropped first. */
const MAX_ACCESS_ENTRIES = 5_000;

interface Cached<T> {
  value: T;
  at: number;
  version: string;
}

/** IDs are UUIDs in the database (the store refuses others); the route only bounds them. */
const ID = /^[0-9a-z-]{1,64}$/;
const NO_STORE = 'no-store';

/** Buspilot itself: positions are taken, the database answers, rider data is fresh, push works. */
export interface ServiceCheck {
  status: 'ok' | 'degraded';
  /** The engine has loaded its vehicles and trips. */
  positions: 'ok' | 'not_ready';
  database: 'ok' | 'unreachable';
  /** The live API's names and access data. */
  riderData: 'fresh' | 'stale' | 'not_loaded';
  /** Arrival alerts (push notifications); dry_run: logged, not sent (ALERTS_DRY_RUN). */
  push: 'available' | 'off' | 'dry_run';
}

function iso(d: Date | null): string | null {
  return d === null ? null : d.toISOString();
}

function positionJson(p: PositionCheck): object {
  return { status: p.status, receivedAt: iso(p.receivedAt), fixAt: iso(p.fixAt), ageS: p.ageS, fixAgeS: p.fixAgeS, from: p.from };
}

function tripJson(t: TripCheck, vehicleId: string, hub: LiveHub | undefined): object {
  if (t.status === 'none') return { status: 'none', reason: t.reason };
  const i = t.trip.instance;
  // own: set for this vehicle (or running on it); any: any vehicle of the
  // operator may run it, so it is due for every vehicle without a trip.
  const forVehicle = t.status === 'running' || tripVehicle(t.trip) === vehicleId ? 'own' : 'any';
  const route = i.routeId === null ? undefined : hub?.context()?.dir.routes.get(i.routeId);
  return {
    status: t.status,
    reason: null,
    forVehicle,
    tripInstanceId: i.id,
    kind: i.kind,
    routeId: i.routeId,
    patternId: i.pattern?.id ?? null,
    // Operator data (names as staff entered them), not text from the engine.
    routeName: route?.name ?? null,
    routeShortName: route?.shortName ?? null,
    title: i.title,
    startsAt: i.startAt.toISOString(),
    endsAt: i.endAt.toISOString(),
    startedAt: iso(t.trip.progress.startedAt),
  };
}

function ridersOf(t: TripCheck, hub: LiveHub | undefined, now: Date): RidersCheck {
  if (t.status === 'none') return ridersCheck(null, false);
  const ctx = hub?.context();
  if (!ctx || !hub?.fresh) return ridersCheck(null, true);
  const i = t.trip.instance;
  return ridersCheck(ctx.dir.access.riderReach(i.id, i.routeId, i.tripId, i.kind, i.visibleUntil, now), true);
}

export function registerStaffRoutes(app: Hono, deps: StaffDeps): void {
  const { engine, store, hub, log } = deps;
  const limiter = new RateLimiter(deps.limit ?? { perSecond: 2, burst: 30 });
  const nowMs = deps.nowMs ?? (() => Date.now());
  const staff = new Hono<Env>();

  // Office calls from the browser; no cookies are used.
  staff.use('/v1/staff/*', cors({ origin: '*', allowMethods: ['GET'], allowHeaders: ['Authorization'], maxAge: 600 }));

  staff.use('/v1/staff/*', async (c: Context<Env>, next: Next) => {
    if (c.req.method === 'OPTIONS') return next();
    c.header('Cache-Control', NO_STORE);
    if (!deps.verifier) return c.json({ error: 'not configured' }, 503);
    const m = /^Bearer ([^\s]+)$/i.exec(c.req.header('Authorization') ?? '');
    if (!m?.[1]) {
      c.header('WWW-Authenticate', 'Bearer');
      return c.json({ error: 'unauthorized' }, 401);
    }
    let claims: Claims;
    try {
      claims = await deps.verifier.verify(m[1]);
    } catch (err) {
      if (!(err instanceof AuthError)) log.error('token verification failed', { error: errorMessage(err) });
      c.header('WWW-Authenticate', 'Bearer error="invalid_token"');
      return c.json({ error: 'unauthorized' }, 401);
    }
    // Rider devices are anonymous accounts: never staff.
    if (claims.isAnonymous) return c.json({ error: 'not found' }, 404);
    const wait = limiter.take(claims.sub, nowMs());
    if (wait > 0) {
      c.header('Retry-After', String(Math.ceil(wait)));
      return c.json({ error: 'too many requests' }, 429);
    }
    c.set('claims', claims);
    return next();
  });

  // Access answers are worked out from staff roles and drivers' vehicles
  // (the live API's access part) and from open shifts and their crews (the
  // engine's shifts): a reload of either drops them. Without the live API
  // (tests), a changed staff role or driver's vehicle counts after ACCESS_TTL_MS.
  const accessVersion = (): string => `${engine.shiftsVersion}:${hub?.partLoads('access') ?? 0}`;
  const accessCache = new Map<string, Cached<VehicleAccess | boolean | null>>();
  const cachedAccess = async <T extends VehicleAccess | boolean | null>(key: string, load: () => Promise<T>): Promise<T> => {
    const now = nowMs();
    const version = accessVersion();
    const hit = accessCache.get(key);
    if (hit && hit.version === version && now - hit.at < ACCESS_TTL_MS) return hit.value as T;
    const value = await load();
    if (accessCache.size >= MAX_ACCESS_ENTRIES) {
      for (const [k, e] of accessCache) if (now - e.at >= ACCESS_TTL_MS || e.version !== version) accessCache.delete(k);
      if (accessCache.size >= MAX_ACCESS_ENTRIES) accessCache.clear();
    }
    // A reload that finished while the query ran may have made it stale: keep it only for the version it was asked under.
    accessCache.set(key, { value, at: now, version });
    return value;
  };

  let databaseCheck: { at: number; result: Promise<ServiceCheck['database']> } | null = null;
  const database = (): Promise<ServiceCheck['database']> => {
    const check = deps.checkDatabase;
    if (!check) return Promise.resolve('ok');
    const now = nowMs();
    if (databaseCheck && now - databaseCheck.at < DATABASE_TTL_MS) return databaseCheck.result;
    const result = check().then(() => 'ok' as const, () => 'unreachable' as const);
    databaseCheck = { at: now, result };
    return result;
  };

  const service = async (): Promise<ServiceCheck> => {
    const db = await database();
    const positions = engine.loaded ? 'ok' : 'not_ready';
    const riderData = !hub?.loaded ? 'not_loaded' : hub.fresh ? 'fresh' : 'stale';
    const push = deps.push;
    const ok = positions === 'ok' && db === 'ok' && riderData === 'fresh' && push === 'available';
    return { status: ok ? 'ok' : 'degraded', positions, database: db, riderData, push };
  };

  const vehicleJson = (vehicle: Vehicle, openShiftId: string | null, now: Date): object => {
    const check = engine.vehicleCheck(vehicle, openShiftId);
    if (!check) return { id: vehicle.id, followed: false };
    return {
      id: vehicle.id,
      followed: true,
      position: positionJson(check.position),
      trip: tripJson(check.trip, vehicle.id, hub),
      riders: ridersOf(check.trip, hub, now),
    };
  };

  staff.get('/v1/staff/vehicles/:vehicleId/check', async (c) => {
    const id = c.req.param('vehicleId').toLowerCase();
    if (!ID.test(id)) return c.json({ error: 'not found' }, 404);
    const user = c.get('claims').sub;
    const access = await cachedAccess(`vehicle:${user}:${id}`, () => store.vehicleAccess(user, id));
    if (!access?.allowed) return c.json({ error: 'not found' }, 404);
    const now = new Date(nowMs());
    const vehicle = engine.vehicle(id);
    const asked = c.req.query('shift')?.toLowerCase();
    return c.json({
      v: 1,
      generatedAt: now.toISOString(),
      service: await service(),
      shift: access.openShiftId === null ? null : { id: access.openShiftId },
      // ?shift=<id>: whether the engine takes positions of that shift's phone (open, or ended within a day).
      ...(asked === undefined ? {} : { shiftFollowed: engine.followsShift(asked, id) }),
      // Not followed: an inactive vehicle, or the engine has not loaded it yet.
      vehicle: vehicle ? vehicleJson(vehicle, access.openShiftId, now) : { id, followed: false },
    });
  });

  staff.get('/v1/staff/operators/:operatorId/status', async (c) => {
    const id = c.req.param('operatorId').toLowerCase();
    if (!ID.test(id)) return c.json({ error: 'not found' }, 404);
    const user = c.get('claims').sub;
    if (!await cachedAccess(`operator:${user}:${id}`, () => store.canEditOperator(user, id))) return c.json({ error: 'not found' }, 404);
    const now = new Date(nowMs());
    // Of two on one vehicle (one started without signal), the first.
    const shifts = new Map(engine.openShifts.filter((s) => s.operatorId === id).reverse().map((s) => [s.vehicleId, s.id]));
    return c.json({
      v: 1,
      generatedAt: now.toISOString(),
      service: await service(),
      vehicles: engine.vehiclesOf(id).map((v) => ({ ...vehicleJson(v, shifts.get(v.id) ?? null, now), shiftId: shifts.get(v.id) ?? null })),
    });
  });

  app.route('/', staff);
}
