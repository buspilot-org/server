/**
 * Types of the alert dispatcher (engine.md, "Alert dispatcher";
 * arrival-alerts.md, "Decisions (2026-11-26)").
 */
import type { I18nText, TripInstance, TripProgress, TripRuntime } from '../core/types.ts';
import type { VehicleFix } from '../live/types.ts';

/** `alert_kind` in the database: part of the exactly-once key. */
export type AlertKind = 'approaching' | 'passed' | 'delayed' | 'cancelled';

/**
 * What the rider is told. `arrived` ("the bus is at your stop") replaces a
 * missed approaching alert and is stored with kind `approaching`, so the
 * unique key allows only one of the two per subscription, trip and stop.
 */
export type AlertVariant = 'approaching' | 'arrived' | 'passed' | 'delayed' | 'cancelled';

export function kindOf(variant: AlertVariant): AlertKind {
  return variant === 'arrived' ? 'approaching' : variant;
}

export type { I18nText };

export type FollowScope = 'stop' | 'routes' | 'trip' | 'live_trip' | 'audience';
export type FollowSchedule = 'service_days' | 'weekdays' | 'once';

/**
 * A follow ("subscription", server#73) the engine may alert: the device has
 * a push target and may see what the follow is about. Anchored on the stop:
 *
 * - `stop`: any trip of a route the device can see, at the stop;
 * - `routes`: any trip of the chosen routes the device can still see;
 * - `trip`: this one trip (`tripId`), if the device can see its route;
 * - `live_trip`: one planned stop (`tripInstanceId`, `stopSequence`) of one
 *   live trip the device can see;
 * - `audience`: every live trip of an audience the device is a member of
 *   (`audienceId`, server#122), at the stop (`liveTripIds`).
 *
 * A trip that serves the stop twice (a loop) alerts at each pass. The
 * schedule (every day the trip runs, weekdays, once) is checked against the
 * trip instance's service date.
 */
export interface Subscription {
  id: string;
  operatorId: string;
  deviceId: string;
  scope: FollowScope;
  stopId: string;
  /** Scope trip. */
  tripId: string | null;
  /** Scope live_trip. */
  tripInstanceId: string | null;
  /** Scope live_trip: the planned stop. */
  stopSequence: number | null;
  /** Scope audience (server#122). */
  audienceId: string | null;
  /** Imported operators: the feed key and the stop's ref (server#174); absent for Office operators. */
  feedKey?: string;
  stopRef?: string;
  /**
   * A follow by ref (server#174: the feed's rows are gone): `stopId` and
   * `tripId` are refs, `routeIds` route refs, and the stop's name comes from
   * the timetable file.
   */
  byRef?: boolean;
  /** Every route may alert (a follow by ref of scope stop or trip: imported timetables are public); `routeIds` is empty. */
  allRoutes?: boolean;
  /**
   * Scope audience: the audience's current live trips (its own audiences,
   * `trip_instance_audience`; running or from yesterday on, until
   * `visible_until`),
   * access already checked (an active member). Empty for other scopes.
   */
  liveTripIds: ReadonlySet<string>;
  /**
   * Routes whose trips may alert, access already checked: scope stop: every
   * route of the operator the device can see; routes: the chosen ones it can
   * still see; trip: the trip's route. Empty for live_trip and audience
   * (access is checked on the trip, or the membership, when loading).
   */
  routeIds: ReadonlySet<string>;
  schedule: FollowSchedule;
  /** Schedule weekdays: bit 0 = Monday … bit 6 = Sunday. */
  weekdays: number | null;
  /** Schedule once: the service date (YYYY-MM-DD). */
  onDate: string | null;
  trigger: 'minutes' | 'stops';
  triggerValue: number;
  notifyPassed: boolean;
  mutedUntil: Date | null;
  /** When the follow was made, in epoch milliseconds: a number, as a Date per follow cost much memory (server#322). */
  createdAtMs: number;
  /** Firebase Installation ID (or registration token) registered by the rider app. Never logged. */
  pushToken: string;
  /** BCP 47 tag from `device.language`, or null. */
  language: string | null;
  timezone: string;
  stopName: I18nText;
}

/** Names of a route, for the notification text. */
export interface RouteInfo {
  id: string;
  name: I18nText;
  shortName: string | null;
}

/** A digest of what the alerts need of a device row: its push target and language. */
export interface DeviceTarget { deviceId: string; target: string }

export interface FollowSet {
  subscriptions: Subscription[];
  /** Routes of the trips that may alert (names for the text). */
  routes: RouteInfo[];
  /**
   * Every device with a follow, also those not in `subscriptions` (no push
   * target yet): a change of one of these devices may add its follows
   * (server#243). Omitted: only the loaded ones count. `target` changes with
   * the push target and the language (server#502).
   */
  followingDevices?: DeviceTarget[];
}

/** A follow ended, lost routes or moved to another trip (`follow_notice`), not pushed yet. */
export interface FollowNotice {
  id: string;
  operatorId: string;
  deviceId: string;
  subscriptionId: string;
  kind: 'ended' | 'narrowed' | 'moved';
  reason: 'stop_removed' | 'trip_removed' | 'trip_skips_stop' | 'routes_gone' | 'route_removed' | 'no_access';
  scope: FollowScope;
  /** Null for a follow by ref (server#174): its stop is in `refs`. */
  stopId: string | null;
  stopName: I18nText | null;
  tripId: string | null;
  tripInstanceId: string | null;
  routeIds: string[];
  /** A nearby stop to offer following instead (ended because of the stop or the timetable), or null. */
  nearbyStopId: string | null;
  /** Imported operators: refs as written with the notice (server#174); absent for Office operators. */
  refs?: { feedKey: string; stopRef: string | null; tripRef: string | null; routeRefs: (string | null)[]; nearbyStopRef: string | null };
  /** Kind moved (server#487): the follow and trip that take over, both trips' times at the stop (seconds after midnight of the service day). */
  moved?: { subscriptionId: string; tripId: string; oldStopTime: number | null; newStopTime: number | null };
  /** Scope audience: the audience's name when the notice was written, or null. */
  audienceName: I18nText | null;
  createdAt: Date;
  pushToken: string;
  language: string | null;
}

/**
 * Live times and alerts of a device's follows with an operator are paused
 * (`subscription.live_paused_at`, server#260), and the database asks for the
 * push. One for all of them.
 */
export interface PausePush {
  deviceId: string;
  operatorId: string;
  operatorName: I18nText;
  /** The stop's name when all of them are at one stop, else null. */
  stopName: I18nText | null;
  pushToken: string;
  language: string | null;
}

/** One trip's state after a position was processed and written. */
export interface TripUpdate {
  instance: TripInstance;
  progress: TripProgress;
  /** ETAs computed for this position (stops still ahead); empty while off route. */
  etas: ReadonlyMap<number, Date>;
  /** Stops in any order whose order is open: until when the bus is at each, whichever order it takes. */
  latest?: ReadonlyMap<number, Date>;
  /** Fix time of the position. */
  fixAt: Date;
}

/** Receives trip changes from the engine. Must not throw or block. */
export interface TripObserver {
  tripUpdated(u: TripUpdate): void;
  tripsReloaded(trips: Iterable<TripRuntime>): void;
  /**
   * Some trips changed in the database (the change log, server#283): like
   * tripsReloaded for these trips only. `removed`: trips that left the cache.
   * Optional.
   */
  tripsChanged?(trips: readonly TripRuntime[], removed: readonly string[]): void;
  /** A position of a Buspilot vehicle was processed (and its changes written). Optional. */
  vehicleUpdated?(fix: VehicleFix): void;
  /** A position outside a trip (privacy windows): forget the vehicle's last fix. Optional. */
  vehicleCleared?(vehicleId: string): void;
  /** A vehicle started or stopped waiting at the first stop of this planned trip (Engine.atStartStop). Optional. */
  atStartStopChanged?(instance: TripInstance): void;
  /** The open shifts of these operators changed (started, ended, moved, crew or planned end; server#286). Optional. */
  shiftsChanged?(operatorIds: readonly string[]): void;
}

/**
 * The key of one alert: a pass of a trip instance (live alerts), or a pass
 * of a trip on a service date from the timetable (`tripInstanceId` null,
 * server#94). The database also keys live alerts by trip and service date,
 * so one pass is alerted once whichever way.
 */
export interface DeliveryClaim {
  operatorId: string;
  subscriptionId: string;
  tripInstanceId: string | null;
  /** The run of the trip instance (trip_instance.run, server#9); absent: 0 (timetable alerts). */
  run?: number;
  /** Timetable alerts: the trip and its service date; `tripRef` for a pass by ref (no trip row, server#174). */
  timetable?: { tripId: string; serviceDate: string; tripRef?: string };
  stopSequence: number;
  kind: AlertKind;
}

/** Persistence for alerts. Implemented by PgStore; tests use an in-memory store. */
/** A rider device due for the warning before the 90-day purge (server#99). */
export interface RetentionWarning {
  deviceId: string;
  /** Never logged. */
  pushToken: string;
  language: string | null;
  /** `device.last_seen_at` exactly as stored (text), to claim the warning for this period only. */
  lastSeenKey: string;
  /** When the daily purge removes the device. */
  removalAt: Date;
  /** Time zone for the date in the message. */
  timezone: string;
}

/** Rider retention: delivered alerts count as activity; warning before the purge. */
export interface RetentionStore {
  /** Refreshes `device.last_seen_at` of these devices if not seen in the last day. Returns how many were refreshed. */
  touchDevices(deviceIds: readonly string[]): Promise<number>;
  /** Devices due for the warning now (private.retention_warnings_due); `now` only in tests. */
  loadRetentionWarnings(limit: number, now?: Date): Promise<RetentionWarning[]>;
  /** Sets `device.retention_warned_at`; returns the mark (text), or null if not claimed. Only a caller that got a mark may push. */
  claimRetentionWarning(deviceId: string, lastSeenKey: string): Promise<string | null>;
  /** Clears the mark again (a send that may work later). */
  releaseRetentionWarning(deviceId: string, mark: string): Promise<void>;
  clearPushToken(deviceId: string, token: string): Promise<void>;
}

/** A queued news push (server#136): one post to one device. */
export interface PostDelivery {
  postId: string;
  deviceId: string;
  operatorId: string;
  routeId: string | null;
  /** `post_category`: cancellation, delay, general, event. */
  category: string;
  title: I18nText;
  body: I18nText;
  publishedAt: Date;
  expiresAt: Date | null;
  /** Never logged. */
  pushToken: string;
  language: string | null;
}

/** News pushes (server#136). The database picks the recipients and records the claims. */
export interface NewsStore {
  /** Takes the posts due for a push and queues their deliveries (private.claim_post_pushes). Returns the posts taken. */
  claimPostPushes(maxAgeS: number): Promise<{ postId: string; recipients: number }[]>;
  /** Queued deliveries still due (private.post_deliveries_due). */
  loadPostDeliveries(limit: number, maxAgeS: number): Promise<PostDelivery[]>;
  /** Moves a delivery from queued to pending. Only a caller that got true may send. */
  startPostDelivery(postId: string, deviceId: string): Promise<boolean>;
  finishPostDelivery(postId: string, deviceId: string, sentAt: Date | null, result: string): Promise<void>;
  /** Back from pending to queued (a send that may work later), not before `notBefore` (null: at once). */
  requeuePostDelivery(postId: string, deviceId: string, notBefore: Date | null): Promise<void>;
  clearPushToken(deviceId: string, token: string): Promise<void>;
}

/** A claimed push about a notice from the office (server#425): one notice to one sign-in of a crew member. */
export interface CrewNoticePush {
  noticeId: string;
  sessionId: string;
  operatorId: string;
  /** Never logged. */
  pushToken: string;
  language: string | null;
  /** This attempt, from 1. */
  attempts: number;
}

/** Pushes to the crew (server#425). The database picks and claims them. */

/** A claimed push about a crew member's planned shifts (server#467): one news to one sign-in. */
export interface CrewShiftPush {
  pushId: string;
  /** A shift is coming up, or the plan changed. */
  kind: 'reminder' | 'plan';
  sessionId: string;
  operatorId: string;
  /** Never logged. */
  pushToken: string;
  language: string | null;
  /** This attempt, from 1. */
  attempts: number;
  /** Of no use after this (a reminder: the shift begins). */
  ttlS: number;
}
export interface CrewPushStore {
  /** Claims what to send now (private.claim_crew_notice_pushes); whoever got it sends it. */
  claimCrewNoticePushes(limit: number, maxAgeS: number): Promise<CrewNoticePush[]>;
  /** Stores the outcome; `retry`: due again after `retryInS`. */
  finishCrewNoticePush(noticeId: string, sessionId: string, result: string, retryInS: number | null): Promise<void>;
  /** Looks which reminders and plan changes are due (private.queue_crew_shift_pushes); before claiming them. */
  queueCrewShiftPushes(): Promise<void>;
  claimCrewShiftPushes(limit: number): Promise<CrewShiftPush[]>;
  finishCrewShiftPush(pushId: string, sessionId: string, result: string, retryInS: number | null): Promise<void>;
  clearCrewPushToken(sessionId: string, token: string): Promise<void>;
}

/** Most notices one load returns; the dispatcher loads again after a full page. */
export const NOTICE_PAGE = 500;

export interface AlertStore {
  /** Follows of devices with a push target; `withoutPushTarget`: also those without (dry run, push target ''). */
  loadSubscriptions(opts?: { withoutPushTarget?: boolean }): Promise<FollowSet>;
  /** Notices not pushed yet, recent ones of devices with a push target: at most NOTICE_PAGE. */
  loadNotices(): Promise<FollowNotice[]>;
  /** These devices' targets now, as `FollowSet.followingDevices` has them. */
  loadDeviceTargets(deviceIds: readonly string[]): Promise<DeviceTarget[]>;
  /** Sets `follow_notice.pushed_at` if still null. Only a caller that got true may push. */
  claimNotice(id: string): Promise<boolean>;
  /** Pauses to push now (server#260): asked for at most 30 minutes ago, devices with a push target. */
  loadPausePushes(): Promise<PausePush[]>;
  /**
   * Claims the push for all of the device's paused follows with the operator:
   * for how many seconds it may still arrive (until 21:00 there), or null.
   * Only a caller that got seconds may push.
   */
  claimPausePush(deviceId: string, operatorId: string): Promise<number | null>;
  /**
   * `INSERT … ON CONFLICT DO NOTHING` into alert_delivery. Returns the new
   * row's ID, or null if the key exists already (or the subscription or trip
   * instance is gone). Only a caller that got an ID may send.
   */
  claimDelivery(c: DeliveryClaim): Promise<string | null>;
  /** Stores the outcome of a claimed delivery. */
  finishDelivery(id: string, sentAt: Date | null, result: string): Promise<void>;
  /** Clears `device.push_token` if it still is `token` (FCM said it is invalid). */
  clearPushToken(deviceId: string, token: string): Promise<void>;
}

/** The FCM message without its target (`message` in FCM HTTP v1, minus fid/token). */
export interface PushPayload {
  data: Record<string, string>;
  notification: { title: string; body: string };
  android: {
    priority: 'HIGH' | 'NORMAL';
    ttl: string;
    /** Without `sound`: the app's channel decides. */
    notification: { channel_id: string; tag: string; sound?: string };
  };
  apns: {
    headers: Record<string, string>;
    payload: { aps: { 'thread-id': string; sound?: string } };
  };
}

export interface PushMessage {
  /** Push target. Never logged. */
  target: string;
  payload: PushPayload;
}

export type SendResult =
  | { ok: true }
  | {
    ok: false;
    /** FCM error code (e.g. UNREGISTERED, UNAVAILABLE) or NETWORK / AUTH. */
    code: string;
    retryable: boolean;
    /** The target is not (or no longer) valid: clear the device's push token. */
    invalidTarget: boolean;
    retryAfterS?: number;
  };

export interface PushSender {
  send(msg: PushMessage): Promise<SendResult>;
}
