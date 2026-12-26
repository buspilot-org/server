/**
 * Entry point: configuration, database, cache, alert dispatcher, HTTP server
 * and the periodic jobs (cache and subscription reload, trip instance
 * creation, closing trips whose window passed, device activity, retention
 * warnings, news pushes, emails about support access).
 */
import { serve } from '@hono/node-server';
import { LoadGate } from './core/load-gate.ts';
import { ActivityRecorder } from './alerts/activity.ts';
import { AlertDispatcher } from './alerts/dispatcher.ts';
import { FcmSender } from './alerts/fcm.ts';
import { CrewPusher } from './alerts/crew.ts';
import { NewsPusher } from './alerts/news.ts';
import { pushMode } from './alerts/push-mode.ts';
import { RetentionWarner } from './alerts/retention.ts';
import type { ReplicationConfig } from './config.ts';
import { loadConfig } from './config.ts';
import { Engine, systemClock } from './core/engine.ts';
import { PhotoCleaner } from './checklist-photos.ts';
import { createApp } from './http/app.ts';
import { ApiKeys, PgApiKeyStore } from './api/keys.ts';
import { ApiNotices, PgApiNoticeStore } from './api/notices.ts';
import { PgFeedStore, PublishedFeeds } from './gtfs-rt/feeds.ts';
import { TokenVerifier } from './live/auth.ts';
import { CentrifugoPublisher } from './live/centrifugo.ts';
import { SharedViews } from './live/shared-views.ts';
import { fetchFeed } from './publisher-rt/fetch.ts';
import { runId } from './publisher-rt/match.ts';
import { PUBLISHER_STALE_S, PUBLISHER_TICK_MS, PublisherLive } from './publisher-rt/poller.ts';
import { PublisherTimetable } from './publisher-rt/timetable.ts';
import { LiveHub } from './live/hub.ts';
import { ScanCounter } from './live/scans.ts';
import { StreamRegistry } from './live/streams.ts';
import { createLogger, errorMessage } from './log.ts';
import { RoutingClient } from './routing/client.ts';
import { RoadTimes } from './routing/road-times.ts';
import { PgStore } from './store/pg.ts';
import { LiveReplica, REPLICATED_PARTS, compareParts } from './live/replica.ts';
import { EngineReplica } from './core/replica.ts';
import { loadLiveSnapshot } from './store/live.ts';
import { ReplicationFollower } from './store/replication.ts';
import { SubscriptionChanges } from './alerts/subscription-changes.ts';
import { operatorTimetables } from './timetables/alerts.ts';
import { ImportedLookup } from './timetables/directory.ts';
import { AreaFiles } from './timetables/areas.ts';
import { ListedAreas } from './timetables/listed.ts';
import { loadListedOperators } from './store/listed.ts';
import { TimetableFile } from './timetables/file.ts';
import { FsSource, S3Source } from './timetables/source.ts';
import { ApiKeyMailer } from './mail/api-key.ts';
import { SmtpSender } from './mail/smtp.ts';
import { SupportMailer } from './mail/support.ts';
import { TimetableEndMailer } from './mail/timetable-end.ts';
import { MemoryWatch } from './memory.ts';
import { Lifecycle } from './lifecycle.ts';

/** When this process started (server#342: the uptime check tells a restart from it). */
const STARTED_AT = new Date().toISOString();
/** The commit the image was built from (Dockerfile); null when built by hand. */
const REVISION = /^[0-9a-f]{40}$/.exec(process.env['ENGINE_REVISION'] ?? '')?.[0] ?? null;

const config = loadConfig();
/** How often timetable-based alerts and first-stop alerts of trips not started yet are worked out (s). */
const TIMETABLE_EVAL_SECONDS = 30;
/** How often news posts with "send notification" are looked for and pushed (s). */
const NEWS_POLL_SECONDS = 30;
/** A late message goes out this long after sending (send_late_message, 20 s), plus a moment. */
const LATE_MESSAGE_HOLD_MS = 20_500;
/** Crew pushes are sent on LISTEN buspilot_crew; this is for the end of a shift, retries and a lost connection (s). */
const CREW_POLL_SECONDS = 60;
/** How often emails to owners (support access, API keys) are looked for and sent (s). */
const OWNER_MAIL_POLL_SECONDS = 30;
/** Emails 30 days ahead: minutes don't matter, and the check reads timetables. */
const TIMETABLE_MAIL_POLL_SECONDS = 600;
/** How often the keys of the public API are read again, besides the notifications, and their requests saved (s). */
const API_KEYS_SECONDS = 60;
/** How often the published GTFS files are looked up again, besides the notifications (s). */
const PUBLISHED_FEEDS_SECONDS = 60;
const log = createLogger(config.logLevel);
// How the last process ended, read before anything else can fail (server#342).
const lifecycle = new Lifecycle(config.timetables.dataDir, log);
const store = new PgStore(config.databaseUrl);
const sender = config.push === null ? null : new FcmSender({ serviceAccount: config.push.serviceAccount, projectId: config.push.projectId, targetField: config.push.targetField });
// Delivered alerts count as rider activity (server#99), written once a minute.
const activity = new ActivityRecorder({ store, clock: systemClock, log });
// The engine is built after its observers (the dispatcher, the live hub); they reach it through this.
let engineRef: Engine | null = null;
// Dry run (ALERTS_DRY_RUN, server#15): alerts are claimed and logged, never sent; no other pushes either.
const push = pushMode(sender, config.alertsDryRun);
const pushSender = push.other;
// One large load at a time: the trip engine's cache, the alert follows, the
// live API's parts and the change log's snapshot (server#324).
const loadGate = new LoadGate();
const alerts = push.alerts === 'off' ? null : new AlertDispatcher({
  store,
  loadGate,
  sender: push.alerts === 'dry_run' ? null : push.alerts,
  clock: systemClock,
  log,
  config: config.alerts,
  activity,
  // A bus waiting at a planned trip's first stop (server#133).
  atStartStop: (id) => engineRef?.atStartStop(id),
});
// One push about 7 days before the 90-day purge removes an unused rider device (server#99).
const retention = pushSender === null ? null : new RetentionWarner({ store, sender: pushSender, clock: systemClock, log });
// News posts with "send notification" switched on, pushed once each (server#136).
const news = pushSender === null ? null : new NewsPusher({ store, sender: pushSender, clock: systemClock, log });
// Notices from the office to the crew (server#425), shift reminders and plan changes (server#467).
const crewPushes = pushSender === null ? null : new CrewPusher({ store, sender: pushSender, log });
// Emails to owners about support access (server#198), keys of the public API (server#451) and timetables that end soon (server#521); like every other send, not in a dry run.
const mailDeps = config.mail === null || config.alertsDryRun ? null
  : { store, sender: new SmtpSender(config.mail), clock: systemClock, log, officeUrl: config.officeUrl };
const supportMails = mailDeps && new SupportMailer(mailDeps);
const apiKeyMails = mailDeps && new ApiKeyMailer(mailDeps);
const timetableEndMails = mailDeps && new TimetableEndMailer(mailDeps);
if (config.mailOff !== null) log.warn('emails to owners are off: SMTP settings incomplete or wrong', { reason: config.mailOff });
else if (mailDeps === null) log.info('emails to owners are off', { reason: config.mail === null ? 'no SMTP settings' : 'ALERTS_DRY_RUN' });
// The files of checklist photos whose time is over (server#32), deleted by an Edge Function.
const photoCleaner = config.live.supabaseUrl === null ? null : new PhotoCleaner({ supabaseUrl: config.live.supabaseUrl, clock: systemClock, log });
if (photoCleaner === null) log.warn('SUPABASE_URL is not set: the files of old checklist photos are not deleted');
// Imported timetables from the gtfs service's file (server#173): alerts read the
// followed stops' timetables from it. Off without TIMETABLES_SOURCE.
const timetableSource = config.timetables.source === null ? null
  : config.timetables.source.kind === 's3' ? new S3Source(config.timetables.source.s3) : new FsSource(config.timetables.source.dir);
// Area files for the rider app's search (server#95), built by the gtfs service with
// each timetable build and served from the data folder (server#173).
const areas = timetableSource === null ? null : new AreaFiles({ source: timetableSource, dataDir: config.timetables.dataDir, log });
// Those of feeds that only signed-in clients get (server#217), in a folder of their own.
const restrictedAreas = timetableSource === null ? null
  : new AreaFiles({ source: timetableSource, dataDir: config.timetables.dataDir, log, kind: 'restricted' });
const timetableFile = timetableSource === null || areas === null ? null
  : new TimetableFile({ source: timetableSource, dataDir: config.timetables.dataDir, log, areas, ...(restrictedAreas ? { restrictedAreas } : {}) });
if (timetableFile === null) {
  log.warn('TIMETABLES_SOURCE is off: imported operators have no timetable alerts, their stops and trips are not found in the live API, and there are no area files');
}
if (alerts && timetableFile) {
  alerts.useTimetables(
    (stops) => (timetableFile.db ? operatorTimetables(timetableFile.db, stops) : []),
    // An operator claimed since the file was built has its own timetable now.
    (operatorId) => engineRef?.hasOperator(operatorId) ?? false,
  );
  timetableFile.onChange(() => { alerts.refreshTimetables(true); });
}
// The live API looks imported operators' stops, patterns and trips up in the same file.
const importedLookup = new ImportedLookup(() => timetableFile?.db ?? null, log);
if (config.alertsDryRun) {
  log.warn('ALERTS_DRY_RUN: arrival alerts are claimed and logged, NOT SENT; news pushes and retention warnings are off', { fcmConfigured: sender !== null });
} else if (alerts === null) {
  log.warn('no FCM service account configured (FCM_SERVICE_ACCOUNT_FILE): arrival alerts and news pushes are off (ALERTS_DRY_RUN=1 logs alerts instead)');
}
// Live data the publishers of imported timetables offer (server#47); off unless PUBLISHER_REALTIME names feeds.
const publisherLive = config.publisherRealtime === null || timetableFile === null ? null : new PublisherLive({
  timetable: new PublisherTimetable(() => timetableFile.db),
  feeds: config.publisherRealtime,
  fetch: fetchFeed,
  clock: systemClock,
  log,
  staleAfterS: PUBLISHER_STALE_S,
  onChange: (routeIds) => { liveHub.publisherChanged(routeIds); },
  waiting: () => alerts?.feedsWanted() ?? [],
});
if (publisherLive) alerts?.usePublisher((tripRef, date) => publisherLive.run(runId(tripRef, date)), publisherLive);
if (publisherLive) log.info('live data of publishers is on', { feeds: config.publisherRealtime === 'all' ? 'all' : [...config.publisherRealtime ?? []].join(',') });
else if (config.publisherRealtime !== null) log.warn('PUBLISHER_REALTIME has no effect without TIMETABLES_SOURCE');
// Alert subscriptions follow the change log, the timetable and catalog
// versions (server#243); the periodic reload below is the fallback.
const subscriptionChanges = alerts === null ? null : new SubscriptionChanges({
  reload: () => alerts.reloadSubscriptions(),
  followed: () => alerts.followedNow(),
  targetsChanged: (deviceIds) => alerts.targetsChanged(deviceIds),
  sendNotices: () => { alerts.sendNotices(); },
  log,
});
// The live API is answered from memory: the engine's trips plus the live
// directory (names, schedule, access), reloaded on change (LISTEN) and as a
// safety net every LIVE_RELOAD_SECONDS (schedule and trips only every
// LIVE_SLOW_RELOAD_SECONDS while LISTEN works, server#239).
const liveHub = new LiveHub({
  store,
  loadGate,
  clock: systemClock,
  log,
  trips: () => engineRef?.trips ?? new Map(),
  atStartStop: (id) => engineRef?.atStartStop(id),
  withheld: (id) => engineRef?.withheld(id) ?? false,
  patternLine: (id) => engineRef?.patternLine(id),
  linesLoaded: () => engineRef?.loaded ?? false,
  shifts: () => engineRef?.openShifts ?? [],
  staleAfterS: config.thresholds.staleAfterS,
  routeWindowS: config.live.routeWindowMinutes * 60,
  maxAgeS: config.live.maxAgeS,
  slowReloadS: config.live.slowReloadS,
  // A pattern's stops or shape, a trip or a route changed (Office): reload the
  // engine's cache now, not at the next periodic reload (server#76).
  imported: importedLookup,
  ...(publisherLive ? { publisher: publisherLive } : {}),
  ...(config.replication ? { replicated: REPLICATED_PARTS } : {}),
  onTimetableChange: () => {
    engineRef?.reload().catch((err: unknown) => { log.warn('cache reload after a timetable change failed', { error: errorMessage(err) }); });
    // Route visibility, stop and route names are part of the follows too.
    subscriptionChanges?.request();
  },
});
// An operator's visibility or time zone (catalog versions move with them).
liveHub.onVersionsChange(() => { subscriptionChanges?.request(); });
// Public routes of Office operators that are listed in the rider app's search (server#113).
const listedAreas = new ListedAreas({
  load: (ids) => loadListedOperators(store.sql, ids), versions: () => liveHub.catalogVersions(), versionsBehindSince: () => liveHub.versionsBehindSince,
  maxAgeMs: (config.live.maxAgeS + config.live.slowReloadS) * 1000, log,
});
liveHub.onVersionsChange(() => { void listedAreas.changed(); });
timetableFile?.onChange(() => { liveHub.importedChanged(); });
const verifier = config.live.supabaseUrl === null ? null : new TokenVerifier({
  supabaseUrl: config.live.supabaseUrl,
  ...(config.live.jwtIssuer ? { issuer: config.live.jwtIssuer } : {}),
});
if (verifier === null) log.warn('SUPABASE_URL is not set: the endpoints for members (/v1/live, /v1/member) answer 503; public endpoints work');
const streams = new StreamRegistry(config.live.streams, log);
// Scans of printed sheets, added to print_sheet_scan once a minute.
const scans = new ScanCounter({ store, log });
// Drive times by road from the operator's own Valhalla (server#124); off unless ROUTING_URL is set. Nothing waits for it.
const routing = config.routingUrl === null ? null : new RoutingClient({ url: config.routingUrl, log });
const roads = routing && new RoadTimes(routing);
if (config.routingOff !== null) log.warn('routing is off', { reason: config.routingOff });
routing?.start();
const engine = new Engine({ store, loadGate, roads, thresholds: config.thresholds, log, observers: [...(alerts ? [alerts] : []), liveHub] });
engineRef = engine;

async function createInstances(): Promise<number> {
  const created = await store.createTripInstances(new Date());
  if (created > 0) log.info('trip instances created', { count: created });
  return created;
}

/** Runs a job every `seconds`, never overlapping itself; failures are logged and retried next time. */
function every(name: string, seconds: number, job: () => Promise<void>): NodeJS.Timeout {
  let running = false;
  return setInterval(() => {
    if (running) return;
    running = true;
    job()
      .catch((err: unknown) => { log.error(`${name} failed`, { error: errorMessage(err) }); })
      .finally(() => { running = false; });
  }, seconds * 1000);
}

/** Runs `job` until it succeeds, every 10 s; /healthz reports "degraded" meanwhile. */
async function untilDone(job: () => Promise<unknown>): Promise<void> {
  while (!stopping) {
    try {
      await job();
      return;
    } catch (err) {
      log.error('startup failed, retrying in 10 s', { error: errorMessage(err) });
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}

/** How long the start waits for the change log's first sync before loading directly. */
const FIRST_SYNC_WAIT_MS = 120_000;

/**
 * Each large part is loaded once at startup (server#324). The listeners that
 * reload on connect (trip ends, live changes) connect first, so their first
 * connect needs no load: the loads that follow read every change before it.
 * With the change log, its first sync loads the follows, the trip cache and
 * the live API's replicated parts; the live API then loads only the rest
 * (schedule, versions). Without it, or if its first sync fails, everything
 * is loaded directly, as before.
 */
async function start(): Promise<void> {
  // The last good timetable file at once, then the bucket in the background (a restart doesn't wait for it).
  if (timetableFile) {
    await timetableFile.open();
    alerts?.refreshTimetables(true);
    void timetableFile.sync();
  }
  await untilDone(createInstances);
  await listenTripEnds({ beforeFirstLoad: true }).catch((err: unknown) => {
    log.error('LISTEN for trip ends failed; relying on the periodic cache reload', { error: errorMessage(err) });
  });
  await liveHub.listen({ beforeFirstLoad: true }).catch((err: unknown) => {
    log.error('LISTEN for live changes failed; relying on the periodic reload', { error: errorMessage(err) });
  });
  const synced = config.replication ? await startChangeLog(config.replication, 0, FIRST_SYNC_WAIT_MS) : false;
  if (synced) {
    log.info('startup loads from the change log');
  } else {
    // Subscriptions first, so the first reload can already send cancellations.
    await untilDone(async () => {
      await alerts?.reloadSubscriptions();
      subscriptionsLoaded = true;
      await engine.reload();
    });
  }
  startupLoaded = true;
}

// Route views are shared between SSE streams and Centrifugo's channels (server#250, server#312).
const sharedViews = new SharedViews((l) => liveHub.onChange(l));
// Route channels on Centrifugo when CENTRIFUGO_* are set; otherwise SSE only.
const centrifugo = config.live.centrifugo === null ? null : new CentrifugoPublisher(liveHub, sharedViews, config.live.centrifugo, log);
if (centrifugo) log.info('route channels on Centrifugo', { clientUrl: config.live.centrifugo?.clientUrl });
const memory = new MemoryWatch(log);
memory.start();
// GTFS-Realtime feeds of the operators that publish their timetable (server#45); off unless GTFS_RT is on.
const publishedFeeds = config.gtfsRt ? new PublishedFeeds({ store: new PgFeedStore(store.sql), log, now: () => systemClock.now(), maxAgeS: config.live.maxAgeS }) : null;
if (publishedFeeds) log.info('GTFS-Realtime feeds are on');
// The public API for operators' own systems (server#452); off unless PUBLIC_API is on.
const apiKeys = config.publicApi.on ? new ApiKeys({ store: new PgApiKeyStore(store.sql), log, now: () => systemClock.now(), maxAgeS: config.live.maxAgeS }) : null;
/** Its notices to riders (server#454); a push goes out at once, not with the next look every NEWS_POLL_SECONDS. */
const apiNotices = apiKeys && new ApiNotices({
  store: new PgApiNoticeStore(store.sql),
  onPush: () => { news?.runAgain().catch((err: unknown) => { log.warn('news pushes failed', { error: errorMessage(err) }); }); },
});
if (apiKeys) {
  log.info('public API is on', { host: config.publicApi.host, mcp: config.publicApi.mcp });
  if (config.live.clientIpHeader === null) log.warn('LIVE_CLIENT_IP_HEADER is not set: tries with wrong API keys are not limited per address');
} else if (config.publicApi.host !== null) {
  log.warn('PUBLIC_API_HOST is set but PUBLIC_API is off: that host name answers 404 to everything');
}
if (config.publicApi.mcp && !apiKeys) log.warn('PUBLIC_API_MCP is on but PUBLIC_API is off: assistants cannot connect');
const app = createApp({
  engine, positionLimits: config.positions, clientIpHeader: config.live.clientIpHeader, log, checkDatabase: () => store.ping(), ...(alerts ? { alertMetrics: () => alerts.metrics, alertsDryRun: alerts.dryRun } : {}),
  ...(areas ? { areas } : {}), ...(restrictedAreas ? { restrictedAreas } : {}), listedAreas,
  live: { hub: liveHub, verifier, streams, log, clientIpHeader: config.live.clientIpHeader, scans, sharedViews, search: listedAreas, ...(centrifugo ? { centrifugo } : {}) },
  ...(publishedFeeds ? { gtfsRt: publishedFeeds } : {}), ...(publisherLive ? { publisherLive } : {}),
  ...(routing && roads ? { routing: () => ({ ...routing.state, ...roads.metrics }) } : {}),
  publicApi: { host: config.publicApi.host, mcp: config.publicApi.mcp, ...(apiKeys && apiNotices ? { keys: apiKeys, notices: apiNotices } : {}) },
  phoneHealth: store,
  staff: { store, push: alerts === null ? 'off' : alerts.dryRun ? 'dry_run' : 'available' },
  process: { startedAt: STARTED_AT, revision: REVISION, lastExit: lifecycle.lastExit, uncleanEnds: lifecycle.uncleanEnds, memory: () => memory.state },
});
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  log.info('listening', { port: info.port });
});

const timers: NodeJS.Timeout[] = [];
// The change log (server#283): access, follows and trips follow the database
// by logical replication. While it is down (or off), the notifications and
// reloads below keep everything current, as before.
let follower: ReplicationFollower | null = null;
let replica: LiveReplica | null = null;
/** The engine's cache follows the change log too (core/replica.ts). */
const cacheReplica = new EngineReplica({ engine, loadInstanceRows: (now, ids) => store.loadInstanceRows(now, ids), log });
/** UTC date and time of the last full cache reload by the timer (the change log's fallback). */
let cacheLoadedOn = new Date().toISOString().slice(0, 10);
let cacheLoadedAt = Date.now();
function changeLogLive(): boolean {
  return follower?.live ?? false;
}
if (config.replicationOff !== null) log.warn('change log off: the live API follows notifications and reloads', { reason: config.replicationOff });
let stopping = false;
const CHANGE_LOG_RETRY_S = [60, 120, 300, 600];
let changeLogTimersStarted = false;
/** The startup loads ran: before, a trip end is read by them (server#324). */
let startupLoaded = false;
/** Follows not loaded yet: the change log's first sync loads them before the trip cache (server#324). */
let subscriptionsLoaded = false;
/**
 * Starts the change log; on failure, logs, keeps the fallbacks and tries
 * again later. Never throws. With `waitForSyncMs`, waits that long at most
 * for its first sync and tells whether it applied (false: load directly).
 */
async function startChangeLog(rc: ReplicationConfig, attempt = 0, waitForSyncMs = 0): Promise<boolean> {
  if (stopping) return false;
  let f: ReplicationFollower | null = null;
  let r: LiveReplica | null = null;
  try {
    const rr = new LiveReplica({ sql: store.sql, hub: liveHub, log, loadGate, resync: () => { f?.resync(); } });
    r = rr;
    f = new ReplicationFollower({
      databaseUrl: rc.databaseUrl,
      publication: rc.publication,
      log,
      onSync: async (current) => {
        // At startup the follows first, so the trip cache's load can already send cancellations.
        const followsNow = alerts !== null && !subscriptionsLoaded;
        if (followsNow) {
          await alerts.reloadSubscriptions();
          subscriptionsLoaded = true;
        }
        await Promise.all([rr.sync(current), cacheReplica.sync(current)]);
        // Changes while the stream was down were not delivered.
        if (!followsNow) subscriptionChanges?.request();
      },
      onChanges: (changes) => {
        rr.apply(changes);
        cacheReplica.apply(changes);
        subscriptionChanges?.apply(changes);
      },
      onLiveChange: (live) => {
        liveHub.setReplicationLive(live);
        if (live) liveHub.markFresh();
      },
    });
    replica = rr;
    follower = f;
    rr.start();
    await f.start();
    log.info('change log started', { publication: rc.publication });
  } catch (err) {
    const retryInS = CHANGE_LOG_RETRY_S[Math.min(attempt, CHANGE_LOG_RETRY_S.length - 1)] ?? 600;
    log.error('change log could not start: the live API follows notifications and reloads; trying again later', { error: errorMessage(err), retryInS });
    r?.close();
    await f?.close().catch(() => undefined);
    replica = null;
    follower = null;
    setTimeout(() => { void startChangeLog(rc, attempt + 1); }, retryInS * 1000).unref();
    return false;
  }
  const synced = waitForSyncMs > 0
    ? await Promise.race([f.firstSync, new Promise<boolean>((resolve) => { setTimeout(() => { resolve(false); }, waitForSyncMs).unref(); })])
    : false;
  if (waitForSyncMs > 0 && !synced) log.warn('change log not synced yet: loading directly');
  if (!changeLogTimersStarted) {
    changeLogTimersStarted = true;
    startChangeLogTimers();
  }
  return synced;
}

function startChangeLogTimers(): void {
  // The heartbeat row comes back through the stream and shows it is alive.
  timers.push(every('change log heartbeat', 30, async () => {
    if (follower) await store.sql`update private.replication_heartbeat set at = clock_timestamp() where id = 1`;
  }));
  timers.push(every('change log check', 10, () => {
    follower?.checkLive();
    if (follower?.live) liveHub.markFresh();
    return Promise.resolve();
  }));
  timers.push(every('change log metrics', 600, () => {
    if (follower) log.info('change log metrics', { follower: JSON.stringify(follower.metrics), replica: JSON.stringify(replica?.metrics), hub: JSON.stringify(liveHub.metrics) });
    return Promise.resolve();
  }));
  // SIGUSR1: compares the replicated parts with a fresh read (counts only).
  process.on('SIGUSR1', () => {
    void loadLiveSnapshot(store.sql, REPLICATED_PARTS).then((fresh) => {
      const mine = liveHub.snapshot;
      if (mine) log.info('change log consistency', { parts: JSON.stringify(compareParts(mine, fresh)) });
    }).catch((err: unknown) => { log.warn('change log consistency check failed', { error: errorMessage(err) }); });
  });
}
void verifier?.refresh().catch((err: unknown) => { log.warn('signing keys (JWKS) not loaded yet', { error: errorMessage(err) }); });
if (publishedFeeds) {
  void publishedFeeds.refresh().catch((err: unknown) => { log.warn('loading the published feeds failed', { error: errorMessage(err) }); });
  timers.push(every('published feeds refresh', PUBLISHED_FEEDS_SECONDS, () => publishedFeeds.refresh()));
}
if (apiKeys) {
  void apiKeys.refresh().catch((err: unknown) => { log.warn('loading the API keys failed', { error: errorMessage(err) }); });
  timers.push(every('API key refresh', API_KEYS_SECONDS, () => apiKeys.refresh()));
  timers.push(every('API key requests', API_KEYS_SECONDS, () => apiKeys.flush()));
}
if (publisherLive) {
  // Not `every`: a slow publisher must not hold up the others; tick() itself never asks one twice at a time.
  timers.push(setInterval(() => {
    try {
      publisherLive.tick();
    } catch (err) {
      log.error('asking publishers for live data failed', { error: errorMessage(err) });
    }
  }, PUBLISHER_TICK_MS));
  timers.push(every('publisher metrics', 600, () => {
    const feeds = publisherLive.state;
    if (feeds.length > 0) log.info('live data of publishers', { ...publisherLive.metrics, feeds: JSON.stringify(feeds) });
    return Promise.resolve();
  }));
}
timers.push(every('sheet scan flush', 60, () => scans.flush()));

timers.push(every('live reload', config.live.reloadS, async () => {
  if (!liveHub.loaded) return; // still loading in the background
  if (!liveHub.listening) await liveHub.listen().catch((err: unknown) => { log.warn('LISTEN for live changes failed', { error: errorMessage(err) }); });
  await liveHub.periodicReload();
}));
// Shifts decide which phone tracks for which vehicle: reloaded on every
// change (LISTEN buspilot_shift: shifts, their crews and planned ends, and
// vehicles, server#249) and, as a safety net, every SHIFT_RELOAD_SECONDS.
// Changes that arrive while a reload runs trigger one more. While LISTEN is
// not set up, or after a failed reload (also of the snapshot after a device
// change), it is tried again after SHIFT_RETRY_MS, not only by the timer.
const SHIFT_RETRY_MS = 30_000;
let shiftReload: Promise<void> | null = null;
let shiftRequests = 0;
function reloadShifts(): Promise<void> {
  shiftRequests++;
  if (shiftReload) return shiftReload;
  shiftReload = (async () => {
    for (;;) {
      const seen = shiftRequests;
      await engine.reloadShifts();
      if (shiftRequests === seen) break;
    }
  })().finally(() => { shiftReload = null; });
  return shiftReload;
}
let unlistenShifts: (() => Promise<void>) | null = null;
async function listenShifts(): Promise<void> {
  if (unlistenShifts || stopping) return;
  unlistenShifts = await store.listenShiftChanges(
    () => { void refreshShifts(); },
    // (Re)connected: changes may have been missed meanwhile.
    () => { void refreshShifts(); },
  );
}
let shiftRetry: ReturnType<typeof setTimeout> | null = null;
function retryShiftsSoon(): void {
  if (shiftRetry || stopping) return;
  shiftRetry = setTimeout(() => { shiftRetry = null; void refreshShifts(); }, SHIFT_RETRY_MS);
  shiftRetry.unref();
}
/** Sets up LISTEN if needed and reloads the shifts; on failure, tries again after SHIFT_RETRY_MS. */
async function refreshShifts(): Promise<void> {
  if (stopping) return;
  if (!unlistenShifts) {
    await listenShifts().catch((err: unknown) => {
      log.warn('LISTEN for shift changes failed; trying again soon', { error: errorMessage(err), retryInS: SHIFT_RETRY_MS / 1000 });
      retryShiftsSoon();
    });
  }
  await reloadShifts().catch((err: unknown) => {
    log.warn('shift reload failed; trying again soon', { error: errorMessage(err), retryInS: SHIFT_RETRY_MS / 1000 });
    retryShiftsSoon();
  });
}

// Notices, late messages and notes (server#425 to #427): Office and the crew's
// open apps hear of them at once, and the pushes go out.
const crewTimers = new Set<ReturnType<typeof setTimeout>>();
/** Late messages whose 20 seconds are over become posts, then the pushes go out. */
async function publishLateMessages(): Promise<void> {
  if (await store.publishLateMessages() > 0) await news?.runAgain();
}
function publishAfterHold(): void {
  const t = setTimeout(() => {
    crewTimers.delete(t);
    publishLateMessages().catch((err: unknown) => { log.warn('late messages failed', { error: errorMessage(err) }); });
  }, LATE_MESSAGE_HOLD_MS);
  crewTimers.add(t);
}
function sendCrewPushes(): void {
  crewPushes?.run().catch((err: unknown) => { log.warn('crew pushes failed', { error: errorMessage(err) }); });
}
let unlistenCrew: (() => Promise<void>) | null = null;
async function listenCrew(): Promise<void> {
  if (unlistenCrew || stopping) return;
  unlistenCrew = await store.listenCrewMessages((payload) => {
    if (stopping) return;
    const [what, operatorId] = payload.split(':');
    if (operatorId === undefined) return;
    liveHub.crewMessagesChanged(operatorId);
    if (what === 'late_message') publishAfterHold();
    if (what === 'crew_notice') sendCrewPushes();
  }, () => {
    // Connected (again): whatever changed meanwhile was not heard.
    liveHub.allCrewMessagesChanged();
    publishAfterHold();
    sendCrewPushes();
  });
}

// A trip ended early by the crew or cancelled in Office (server#237): reload
// now, so the bus is free and riders are told within seconds, not at the next
// periodic reload.
let unlistenTripEnds: (() => Promise<void>) | null = null;
async function listenTripEnds(opts: { beforeFirstLoad?: boolean } = {}): Promise<void> {
  if (unlistenTripEnds || stopping) return;
  const reload = (): void => {
    // The change log already brought the trip's row (server#283); before
    // the startup loads, they read it (server#324).
    if (changeLogLive() || !startupLoaded) return;
    engine.reload().catch((err: unknown) => { log.warn('cache reload after a trip end failed', { error: errorMessage(err) }); });
  };
  // (Re)connected: ends may have been missed meanwhile. Not on a first
  // connect before the startup load, which reads them (server#324);
  // postgres.js calls it before `listen` resolves.
  let skip = opts.beforeFirstLoad === true;
  unlistenTripEnds = await store.listenTripEnds(reload, () => {
    if (skip) { skip = false; return; }
    reload();
  });
  skip = false;
}

const started = start();
// The live API loads on its own, retried in the background: a broken live
// snapshot must never keep trips and alerts from starting. It starts after
// the trip engine's load, not beside it, so the two large loads don't add up
// to one memory peak (server#318); but it waits at most LIVE_WAIT_FOR_START_MS,
// so a trip engine that keeps failing to start doesn't keep it down either.
// Until it has loaded, /v1/live and /v1/public answer 503.
// Longer than the wait for the change log's first sync inside start(), so the
// live API doesn't read the replicated parts while that sync runs.
const LIVE_WAIT_FOR_START_MS = 180_000;
const startedOrLate = Promise.race([
  started.catch(() => undefined),
  new Promise<void>((resolve) => { setTimeout(resolve, LIVE_WAIT_FOR_START_MS).unref(); }),
]);
// With the change log, its first sync brought access, trips and follows:
// only the parts not loaded yet are read (server#324).
void startedOrLate.then(() => liveHub.loadInBackground(10_000, () => stopping)).then(() => {
  if (stopping) return;
  log.info('live API loaded');
}).catch((err: unknown) => { log.error('live API start failed', { error: errorMessage(err) }); });

void started.then(async () => {
  await listenShifts().catch((err: unknown) => {
    log.error('LISTEN for shift changes failed; trying again soon', { error: errorMessage(err) });
    retryShiftsSoon();
  });
  timers.push(
    every('cache reload', config.cacheReloadS, async () => {
      if (!unlistenTripEnds) await listenTripEnds().catch((err: unknown) => { log.warn('LISTEN for trip ends failed', { error: errorMessage(err) }); });
      // While the change log is live (server#283), trip rows arrive as they
      // change: a full reload only when the date moves the cache's window,
      // and as a slow fallback (CACHE_FALLBACK_RELOAD_SECONDS).
      if (changeLogLive()) {
        engine.expireRefusals();
        const today = new Date().toISOString().slice(0, 10);
        if (today === cacheLoadedOn && Date.now() - cacheLoadedAt < config.cacheFallbackReloadS * 1000) return;
      }
      await engine.reload();
      cacheLoadedOn = new Date().toISOString().slice(0, 10);
      cacheLoadedAt = Date.now();
    }),
    every('shift reload', config.shiftReloadS, () => refreshShifts()),
    every('trip instance creation', config.schedulerIntervalS, async () => {
      // New instances reach the cache through the change log when it is live.
      if (await createInstances() > 0 && !changeLogLive()) await engine.reload();
    }),
    every('tick', config.tickS, () => engine.tick()),
  );
  if (alerts) {
    // While the change log is live, changes reload at once (subscriptionChanges); this is the safety net.
    let subscriptionsLoadedAt = Date.now();
    timers.push(every('subscription reload', config.subscriptionReloadS, async () => {
      const last = alerts.metrics.lastSubscriptionReloadAt;
      if (last !== null) subscriptionsLoadedAt = Math.max(subscriptionsLoadedAt, Date.parse(last));
      if (changeLogLive() && Date.now() - subscriptionsLoadedAt < config.subscriptionFallbackReloadS * 1000) return;
      await alerts.reloadSubscriptions();
      subscriptionsLoadedAt = Date.now();
    }));
    // Timetable-based alerts for routes without realtime (server#94), and the first stop of trips not
    // started yet (server#133): in memory, no database reads until one is due.
    timers.push(every('timetable alerts', TIMETABLE_EVAL_SECONDS, () => {
      alerts.evaluateTimetables();
      alerts.evaluatePlannedStarts();
      return Promise.resolve();
    }));
  }
  timers.push(every('device activity flush', 60, () => activity.flush()));
  if (retention) {
    timers.push(every('retention warnings', 3600, () => retention.run()));
    void retention.run().catch((err: unknown) => { log.warn('retention warnings failed', { error: errorMessage(err) }); });
  }
  if (news) timers.push(every('news pushes', NEWS_POLL_SECONDS, () => news.run()));
  await listenCrew().catch((err: unknown) => { log.warn('LISTEN for crew messages failed', { error: errorMessage(err) }); });
  if (crewPushes) timers.push(every('crew push metrics', 600, () => {
    log.info('crew push metrics', { ...crewPushes.metrics });
    return Promise.resolve();
  }));
  timers.push(every('late messages', NEWS_POLL_SECONDS, publishLateMessages));
  timers.push(every('crew pushes', CREW_POLL_SECONDS, async () => {
    if (!unlistenCrew) await listenCrew().catch((err: unknown) => { log.warn('LISTEN for crew messages failed', { error: errorMessage(err) }); });
    await crewPushes?.run();
  }));
  if (supportMails) timers.push(every('support access mails', OWNER_MAIL_POLL_SECONDS, () => supportMails.run()));
  if (apiKeyMails) timers.push(every('API key mails', OWNER_MAIL_POLL_SECONDS, () => apiKeyMails.run()));
  if (timetableEndMails) timers.push(every('timetable end mails', TIMETABLE_MAIL_POLL_SECONDS, () => timetableEndMails.run()));
  if (photoCleaner) timers.push(every('checklist photo cleanup', 3600, () => photoCleaner.run()));
  if (timetableFile) timers.push(every('timetable sync', config.timetables.syncS, async () => { await timetableFile.sync(); }));
});

function shutdown(signal: string): void {
  log.info('shutting down', { signal });
  if (!stopping) lifecycle.stopping();
  stopping = true;
  for (const t of timers) clearInterval(t);
  memory.stop();
  listedAreas.stop();
  // News first: no new sends, waiting retries cut short and queued again.
  const newsStopped = news?.stop() ?? Promise.resolve();
  for (const t of crewTimers) clearTimeout(t);
  const crewStopped = crewPushes?.stop() ?? Promise.resolve();
  const mailsStopped = Promise.all([supportMails?.stop(), apiKeyMails?.stop(), timetableEndMails?.stop()]);
  // Open SSE streams keep the server from closing: end them first (clients
  // reconnect to the next engine).
  replica?.close();
  subscriptionChanges?.close();
  centrifugo?.close();
  void publishedFeeds?.close();
  void apiKeys?.close();
  publisherLive?.close();
  routing?.stop();
  void streams.closeAll().then(() => follower?.close()).then(() => liveHub.close()).then(() => {
    server.close(() => {
      // Let sends in progress finish (they are claimed already), save the
      // last sheet scans (none arrive any more), then close.
      void (alerts?.idle() ?? Promise.resolve())
        .then(() => retention?.stop())
        .then(() => newsStopped)
        .then(() => crewStopped)
        .then(() => mailsStopped)
        .then(() => scans.flush())
        .then(() => apiKeys?.flush())
        .then(() => activity.flush())
        .then(() => store.close())
        .then(() => { timetableFile?.close(); })
        .finally(() => process.exit(0));
    });
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on('SIGTERM', () => { shutdown('SIGTERM'); });
process.on('SIGINT', () => { shutdown('SIGINT'); });
