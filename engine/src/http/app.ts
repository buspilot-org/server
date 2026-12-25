/**
 * HTTP API:
 *
 * - `GET|POST /v1/positions`: positions straight from the crew app (OsmAnd
 *   protocol, positions.ts, which also lists its answers).
 * - `POST /v1/vehicle-events`: the health of the driver's phone during a shift (vehicle-events.ts)
 * - `GET /healthz`
 * - the live API (`/v1/live/…`, `/v1/public/…`, see live.ts)
 * - GTFS-Realtime feeds (`/v1/public/gtfs-rt/…`, see gtfs-rt.ts)
 * - the system check for staff (`/v1/staff/…`, see staff.ts)
 * - the public API for operators' own systems (`/api/v1/…`, or a host name of its own, see public-api.ts)
 * - area files for the rider app's search (`/v1/public/areas…`, and signed in `/v1/member/areas…`, see areas.ts)
 */
import { Hono } from 'hono';
import type { AlertMetrics } from '../alerts/dispatcher.ts';
import type { AreaFiles } from '../timetables/areas.ts';
import type { ListedAreas } from '../timetables/listed.ts';
import type { Engine } from '../core/engine.ts';
import type { Logger } from '../log.ts';
import type { LastExit } from '../lifecycle.ts';
import type { MemoryState } from '../memory.ts';
import { errorMessage } from '../log.ts';
import { registerAreaRoutes, registerListedAreaRoutes, registerMemberAreaRoutes } from './areas.ts';
import type { GtfsRtDeps } from './gtfs-rt.ts';
import { registerGtfsRtRoutes } from './gtfs-rt.ts';
import type { LiveDeps } from './live.ts';
import type { PublisherLive } from '../publisher-rt/poller.ts';
import type { RoutingState } from '../routing/client.ts';
import type { RoadTimes } from '../routing/road-times.ts';
import { registerLiveRoutes } from './live.ts';
import type { PositionLimits } from './positions.ts';
import { defaultPositionLimits, registerPositionRoutes } from './positions.ts';
import type { PublicApiDeps } from './public-api.ts';
import { mountPublicApi } from './public-api.ts';
import type { StaffDeps } from './staff.ts';
import { registerStaffRoutes } from './staff.ts';
import type { VehicleEventDeps } from './vehicle-events.ts';
import { registerVehicleEventRoutes } from './vehicle-events.ts';

export interface AppDeps {
  engine: Engine;
  log: Logger;
  /** OsmAnd endpoint limits (default: defaultPositionLimits). */
  positionLimits?: PositionLimits;
  /** Lowercase header with the client IP from a trusted proxy; null: no per-IP limits. */
  clientIpHeader?: string | null;
  /** Wall clock in ms for the OsmAnd endpoint (tests). */
  nowMs?: () => number;
  /** Extra health checks, e.g. a database ping. */
  checkDatabase?: () => Promise<void>;
  /** Alert counters for /healthz (absent when push is not configured). */
  alertMetrics?: () => AlertMetrics;
  /** Alerts are claimed and logged, not sent (ALERTS_DRY_RUN). */
  alertsDryRun?: boolean;
  /** The live API (absent: no /v1/live and /v1/public routes). */
  live?: LiveDeps;
  /** Area files (absent: no /v1/public/areas routes). */
  areas?: AreaFiles;
  /** Area files of feeds only signed-in clients get (absent: no /v1/member/areas routes; server#217). */
  restrictedAreas?: AreaFiles;
  /** Area files of listed Office operators (absent: no /v1/public/listed-areas routes; server#113). */
  listedAreas?: ListedAreas;
  /** GTFS-Realtime feeds (absent, or no live API: no /v1/public/gtfs-rt routes). */
  gtfsRt?: GtfsRtDeps['feeds'];
  /** Live data of publishers (server#47); undefined: off. */
  publisherLive?: Pick<PublisherLive, 'totals'>;
  /** Drive times by road (server#124), counters only; undefined: off. */
  routing?: () => RoutingState & RoadTimes['metrics'];
  /** The system check for staff (absent: no /v1/staff routes). */
  staff?: Omit<StaffDeps, 'engine' | 'log' | 'checkDatabase' | 'hub' | 'verifier'>;
  /** Where the health of drivers' phones is kept (absent: no /v1/vehicle-events; server#35). */
  phoneHealth?: VehicleEventDeps['store'];
  /**
   * The public API (server#452). `host`: its public host name, where nothing
   * else is answered; null: only under /api. Without `keys` and `notices` it is off.
   * `mcp`: with the tools for AI assistants.
   */
  publicApi?: { host: string | null; keys?: PublicApiDeps['keys']; notices?: PublicApiDeps['notices']; mcp?: boolean; limits?: PublicApiDeps['limits'] };
  /** This process, for the outside checks: a restart and memory that stays high (server#342), and the commit it was built from (server#375; null: built by hand). */
  process?: { startedAt: string; revision: string | null; lastExit: LastExit; uncleanEnds: number; memory: () => MemoryState };
}

/** Health counters only (no subscription count: not public). */
function alertCounters(m: AlertMetrics, dryRun: boolean): Record<string, number | string> {
  return {
    // dry_run: claimed and logged, not sent (ALERTS_DRY_RUN).
    mode: dryRun ? 'dry_run' : 'push',
    sent: m.alertsSent, dryRun: m.alertsDryRun, failed: m.alertsFailed, expired: m.alertsExpired, pushTokensCleared: m.pushTokensCleared,
  };
}

export function createApp(deps: AppDeps): Hono {
  const { engine, log } = deps;
  const app = new Hono();

  // First: on the API's host name nothing below may answer.
  const apiKeys = deps.live ? deps.publicApi?.keys : undefined;
  const apiNotices = deps.publicApi?.notices;
  mountPublicApi(app, {
    host: deps.publicApi?.host ?? null, log,
    deps: deps.live && apiKeys && apiNotices ? {
      keys: apiKeys, notices: apiNotices, hub: deps.live.hub, log, clientIpHeader: deps.clientIpHeader ?? null, mcp: deps.publicApi?.mcp ?? false,
      ...(deps.publicApi?.limits ? { limits: deps.publicApi.limits } : {}), ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
    } : null,
  });

  registerPositionRoutes(app, {
    engine, log, limits: deps.positionLimits ?? defaultPositionLimits, clientIpHeader: deps.clientIpHeader ?? null,
    ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
  });

  app.get('/healthz', async (c) => {
    let database = 'ok';
    if (deps.checkDatabase) {
      try {
        await deps.checkDatabase();
      } catch {
        database = 'unreachable';
      }
    }
    const ok = engine.loaded && database === 'ok';
    // Public: counters about Buspilot vehicles only. Nothing about other
    // devices that send to /v1/positions (no unknown-device count).
    const m = engine.metrics;
    return c.json({
      status: ok ? 'ok' : 'degraded',
      cacheLoaded: engine.loaded,
      database,
      staleTrips: engine.staleTrips().length,
      metrics: {
        positionsProcessed: m.positionsProcessed,
        positionsDuplicate: m.positionsDuplicate,
        positionsInvalid: m.positionsInvalid,
        positionsFailed: m.positionsFailed,
        lastReloadAt: m.lastReloadAt,
      },
      // null: no FCM service account configured and no dry run, alerts are off.
      alerts: deps.alertMetrics ? alertCounters(deps.alertMetrics(), deps.alertsDryRun === true) : null,
      live: deps.live ? {
        loaded: deps.live.hub.loaded,
        fresh: deps.live.hub.fresh,
        ageS: deps.live.hub.ageS === null ? null : Math.round(deps.live.hub.ageS),
        listening: deps.live.hub.listening,
        membersEnabled: deps.live.verifier !== null,
        lastReloadAt: deps.live.hub.metrics.lastReloadAt,
        reloadFailures: deps.live.hub.metrics.reloadFailures,
        streams: deps.live.streams.size,
        // Since the engine started; refusals by limit (server#294).
        streamsOpened: deps.live.streams.metrics.opened,
        streamsRefused: { ...deps.live.streams.metrics.refused },
        // Route channels on Centrifugo (server#312); null: off.
        centrifugo: deps.live.centrifugo ? { ...deps.live.centrifugo.state, ...deps.live.centrifugo.metrics } : null,
      } : null,
      areas: deps.areas ? { loaded: deps.areas.loaded, ...deps.areas.metrics } : null,
      restrictedAreas: deps.restrictedAreas ? { loaded: deps.restrictedAreas.loaded, ...deps.restrictedAreas.metrics } : null,
      listedAreas: deps.listedAreas ? { loaded: deps.listedAreas.loaded, ...deps.listedAreas.metrics } : null,
      // Live data read from publishers (server#47); null: off.
      publisherRealtime: deps.publisherLive ? deps.publisherLive.totals : null,
      // Drive times by road (server#124); null: off. `answering` false changes
      // nothing about `status`: the straight line takes over.
      routing: deps.routing ? deps.routing() : null,
      // The public API's list of keys (server#452); null: off.
      publicApi: apiKeys ? { loaded: apiKeys.loaded, fresh: apiKeys.fresh, listening: apiKeys.listening } : null,
      // When this process started, whether the one before it stopped cleanly
      // (lifecycle.ts), and whether its memory stayed above 80 % of its limit
      // (memory.ts). No figures: public.
      process: deps.process ? { startedAt: deps.process.startedAt, revision: deps.process.revision, lastExit: deps.process.lastExit, uncleanEnds: deps.process.uncleanEnds, memory: deps.process.memory() } : null,
    }, ok ? 200 : 503);
  });

  if (deps.areas) registerAreaRoutes(app, deps.areas);
  if (deps.restrictedAreas) {
    registerMemberAreaRoutes(app, deps.restrictedAreas, { verifier: deps.live?.verifier ?? null, log, ...(deps.nowMs ? { nowMs: deps.nowMs } : {}) });
  }
  if (deps.listedAreas) registerListedAreaRoutes(app, deps.listedAreas);
  if (deps.live && deps.gtfsRt) registerGtfsRtRoutes(app, { hub: deps.live.hub, feeds: deps.gtfsRt });
  if (deps.live) registerLiveRoutes(app, deps.live);
  if (deps.staff) {
    registerStaffRoutes(app, {
      ...deps.staff, engine, log, verifier: deps.live?.verifier ?? null,
      ...(deps.live ? { hub: deps.live.hub } : {}),
      ...(deps.checkDatabase ? { checkDatabase: deps.checkDatabase } : {}),
    });
  }
  if (deps.phoneHealth) {
    registerVehicleEventRoutes(app, { store: deps.phoneHealth, verifier: deps.live?.verifier ?? null, log, ...(deps.nowMs ? { nowMs: deps.nowMs } : {}) });
  }

  app.notFound((c) => c.json({ error: 'not found' }, 404));
  app.onError((err, c) => {
    log.error('unhandled error', { error: errorMessage(err) });
    return c.json({ error: 'internal error' }, 500);
  });
  return app;
}
