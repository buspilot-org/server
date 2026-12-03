/**
 * Push message format (FCM HTTP v1). Documented in engine/README.md,
 * "Push message format".
 *
 * - `data`: IDs, the kind and the ETA, all strings, so the app can open the
 *   route at the stop and build its own text. No positions, ever.
 * - `notification`: a ready text in the device's language (ja or en;
 *   others get English, no language Japanese), so Android shows it while the
 *   app is in the background without any app code.
 */
import type { TripKind } from '../core/types.ts';
import type { AlertVariant, FollowNotice, I18nText, PushPayload, RetentionWarning, RouteInfo, Subscription } from './types.ts';

export type Lang = 'ja' | 'en';

export function languageOf(tag: string | null): Lang {
  if (tag === null || tag === '') return 'ja';
  const base = tag.toLowerCase().split('-')[0];
  return base === 'ja' ? 'ja' : 'en';
}

/** Text in `lang`, else English, Japanese, or any. */
export function pick(text: I18nText, lang: Lang): string {
  return text[lang] ?? text.en ?? text.ja ?? Object.values(text)[0] ?? '';
}

export interface MessageInput {
  variant: AlertVariant;
  sub: Subscription;
  /** The pass (stop_sequence) of the trip at the followed stop. */
  sequence: number;
  /** The trip's route (names), or null (a live trip without a route). */
  route: RouteInfo | null;
  /** The trip's pattern, or null. */
  patternId: string | null;
  /** null for timetable alerts. */
  tripInstanceId: string | null;
  /** The timetable trip (scheduled trips), or null. */
  tripId: string | null;
  serviceDate: string;
  /**
   * From the timetable, not from a bus (routes without realtime, server#94):
   * `eta` is the scheduled arrival and the text says so. Never shown as live.
   */
  fromTimetable: boolean;
  tripKind: TripKind;
  /** Live trips: `trip_instance.title`, the notification title. */
  tripTitle: I18nText | null;
  /** Scheduled start of the trip (for `cancelled`); live trips: the first planned time, or when it may start. */
  tripStart: Date;
  eta: Date | null;
  delayS: number | null;
  /** alert_delivery.id */
  deliveryId: string;
  now: Date;
  /** How long the notification is useful (s): FCM and APNs drop it afterwards. */
  ttlS: number;
}

function clock(d: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d);
}

function dayMonth(d: Date, timezone: string): { day: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, day: 'numeric', month: 'numeric' }).formatToParts(d);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { day: get('day'), month: get('month') };
}

function minutesUntil(eta: Date, now: Date): number {
  return Math.max(1, Math.round((eta.getTime() - now.getTime()) / 60_000));
}

/** Title and body in the device's language. */
export function notificationText(m: MessageInput): { title: string; body: string } {
  const lang = languageOf(m.sub.language);
  const stop = pick(m.sub.stopName, lang);
  const routeName = m.route === null ? '' : pick(m.route.name, lang);
  const routeTitle = m.route?.shortName ? `${m.route.shortName} ${routeName}` : routeName;
  // A live trip is known by its title (an away game, a tour), not its route.
  const title = m.tripKind === 'live' && m.tripTitle !== null ? pick(m.tripTitle, lang) || routeTitle : routeTitle;
  const tz = m.sub.timezone;
  const min = m.eta ? minutesUntil(m.eta, m.now) : null;
  const delayMin = m.delayS === null ? null : Math.round(m.delayS / 60);
  const at = m.eta ? clock(m.eta, tz) : null;
  const start = clock(m.tripStart, tz);
  const { day, month } = dayMonth(m.tripStart, tz);

  if (m.fromTimetable) {
    // Never sounds live or like a promise: the timetable says so (concept/find-my-bus.md, rule 5).
    const due = m.eta ? clock(m.eta, tz) : '';
    return {
      title: { ja: `${title}（時刻表）`, en: `${title} (timetable)` }[lang],
      body: min === null
        ? { ja: `時刻表では、まもなく${stop}に着く予定です。`, en: `By the timetable, the bus is due at ${stop} soon.` }[lang]
        : {
          ja: `時刻表では${min}分後（${due}）に${stop}に着く予定です。`,
          en: `By the timetable, the bus is due at ${stop} in ${min} min (${due}).`,
        }[lang],
    };
  }
  let body: string;
  switch (m.variant) {
    case 'approaching':
      body = min === null
        ? { ja: `バスが${stop}に近づいています。`, en: `The bus is approaching ${stop}.` }[lang]
        : { ja: `バスはあと約${min}分で${stop}に到着します。`, en: `The bus arrives at ${stop} in about ${min} min.` }[lang];
      break;
    case 'arrived':
      body = { ja: `バスが${stop}に到着しました。`, en: `The bus is at ${stop}.` }[lang];
      break;
    case 'passed':
      body = { ja: `バスは${stop}に停車せずに通過しました。`, en: `The bus passed ${stop} without stopping.` }[lang];
      break;
    case 'delayed':
      body = {
        ja: `バスは約${delayMin ?? 0}分遅れています。${stop}には${at ?? ''}ごろ到着予定です。`,
        en: `The bus is running about ${delayMin ?? 0} min late. Expected at ${stop} around ${at ?? ''}.`,
      }[lang];
      break;
    case 'cancelled':
      body = m.tripKind === 'live' ? {
        ja: 'この運行は中止になりました。',
        en: 'This trip is cancelled.',
      }[lang] : {
        ja: `${month}月${day}日 ${start}発の便は運休です。`,
        en: `The ${start} trip on ${day}/${month} is cancelled.`,
      }[lang];
      break;
  }
  return { title, body };
}

/** Android notification channel; the rider app creates these (see README). */
export function channelOf(variant: AlertVariant): string {
  return variant === 'cancelled' || variant === 'delayed' ? 'trip_changes' : 'arrival_alerts';
}

export function buildPayload(m: MessageInput): PushPayload {
  const ttlS = Math.max(60, Math.round(m.ttlS));
  // One notification per trip and stop on the phone: "the bus is at your
  // stop" replaces "arrives in 5 min".
  const trip = m.tripInstanceId ?? `${m.tripId ?? ''}:${m.serviceDate}`;
  const tag = `${trip}:${m.sequence}`;
  return {
    data: {
      v: '1',
      type: 'stop_alert',
      kind: m.variant,
      alert_id: m.deliveryId,
      operator_id: m.sub.operatorId,
      route_id: m.route?.id ?? '',
      pattern_id: m.patternId ?? '',
      stop_id: m.sub.stopId,
      stop_sequence: String(m.sequence),
      subscription_id: m.sub.id,
      scope: m.sub.scope,
      trip_instance_id: m.tripInstanceId ?? '',
      trip_id: m.tripId ?? '',
      trip_kind: m.tripKind,
      service_date: m.serviceDate,
      trip_start: m.tripStart.toISOString(),
      // Timetable alerts: no ETA; the scheduled arrival is in `scheduled_arrival`.
      eta: m.fromTimetable ? '' : m.eta?.toISOString() ?? '',
      source: m.fromTimetable ? 'timetable' : 'live',
      scheduled_arrival: m.fromTimetable ? m.eta?.toISOString() ?? '' : '',
      delay_s: m.delayS === null ? '' : String(Math.round(m.delayS)),
    },
    notification: notificationText(m),
    android: {
      priority: 'HIGH',
      ttl: `${ttlS}s`,
      notification: { channel_id: channelOf(m.variant), tag, sound: 'default' },
    },
    apns: {
      headers: {
        'apns-priority': '10',
        'apns-expiration': String(Math.floor(m.now.getTime() / 1000) + ttlS),
        'apns-collapse-id': tag,
      },
      payload: { aps: { 'thread-id': trip, sound: 'default' } },
    },
  };
}

/**
 * A follow ended or lost routes (`follow_notice`, server#73): one push,
 * plain words, ja or en. `data.type` is `follow_notice`; the app shows the
 * notice (it also reads `follow_notice` itself).
 */
export function noticeText(n: FollowNotice): { title: string; body: string } {
  const lang = languageOf(n.language);
  const stop = n.stopName === null ? null : pick(n.stopName, lang);
  const title = { ja: 'フォローしている停留所のお知らせ', en: 'About a stop you follow' }[lang];
  const at = stop === null
    ? { ja: 'フォローしている停留所', en: 'a stop you follow' }[lang]
    : { ja: `「${stop}」`, en: stop }[lang];
  let body: string;
  if (n.kind === 'narrowed') {
    body = {
      ja: `${at}に止まらなくなった路線があります。残りの路線のお知らせは続きます。`,
      en: `Some routes you chose no longer stop at ${at}. Alerts for your other routes continue.`,
    }[lang];
  } else {
    const why = {
      stop_removed: { ja: 'この停留所はなくなりました。', en: 'This stop was removed.' },
      trip_removed: { ja: 'この便はなくなりました。', en: 'This trip was removed.' },
      trip_skips_stop: { ja: 'この便はこの停留所に止まらなくなりました。', en: 'This trip no longer stops here.' },
      routes_gone: n.scope === 'stop'
        ? { ja: 'この停留所に止まる路線がなくなりました。', en: 'No route you can see stops here any more.' }
        : { ja: '選んだ路線はこの停留所に止まらなくなりました。', en: 'The routes you chose no longer stop here.' },
      route_removed: { ja: '選んだ路線はこの停留所に止まらなくなりました。', en: 'The routes you chose no longer stop here.' },
      no_access: n.scope === 'live_trip'
        ? { ja: 'この運行を見ることができなくなりました。', en: 'You can no longer see this trip.' }
        : n.scope === 'audience'
          ? audienceGone(n.audienceName === null ? null : pick(n.audienceName, lang))
          : { ja: 'この路線を見ることができなくなりました。', en: 'You can no longer see this route.' },
    }[n.reason][lang];
    body = {
      ja: `${at}のお知らせは届かなくなりました。${why}アプリで確認してください。`,
      en: `You no longer get alerts for ${at}. ${why} Open the app to see more.`,
    }[lang];
  }
  return { title, body };
}

/** Scope audience ended (no_access): staff revoked the membership or deleted the audience (server#122). */
function audienceGone(name: string | null): { ja: string; en: string } {
  return name === null
    ? { ja: 'このグループの運行を見ることができなくなりました。', en: "You can no longer see this group's trips." }
    : { ja: `「${name}」の運行を見ることができなくなりました。`, en: `You can no longer see the trips of ${name}.` };
}

export function buildNoticePayload(n: FollowNotice): PushPayload {
  const ttlS = 24 * 3600;
  const tag = `follow:${n.subscriptionId}`;
  return {
    data: {
      v: '1',
      type: 'follow_notice',
      notice_id: n.id,
      kind: n.kind,
      reason: n.reason,
      scope: n.scope,
      operator_id: n.operatorId,
      subscription_id: n.subscriptionId,
      stop_id: n.stopId,
      trip_id: n.tripId ?? '',
      trip_instance_id: n.tripInstanceId ?? '',
      route_ids: n.routeIds.join(','),
      nearby_stop_id: n.nearbyStopId ?? '',
    },
    notification: noticeText(n),
    android: {
      priority: 'NORMAL',
      ttl: `${ttlS}s`,
      notification: { channel_id: 'trip_changes', tag, sound: 'default' },
    },
    apns: {
      headers: {
        'apns-priority': '5',
        'apns-expiration': String(Math.floor(n.createdAt.getTime() / 1000) + ttlS),
        'apns-collapse-id': tag,
      },
      payload: { aps: { 'thread-id': tag, sound: 'default' } },
    },
  };
}

/**
 * The warning before the 90-day purge (server#99): calm, plain words, ja or
 * en. The date is the day of removal (the purge runs at night); the rider
 * should open the app by the day before.
 */
export function retentionWarningText(w: RetentionWarning): { title: string; body: string } {
  const lang = languageOf(w.language);
  const removal = dayMonth(w.removalAt, w.timezone);
  const by = dayMonth(new Date(w.removalAt.getTime() - 24 * 3600_000), w.timezone);
  const monthsEn = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const date = (d: { day: number; month: number }): string => (lang === 'ja' ? `${d.month}月${d.day}日` : `${d.day} ${monthsEn[d.month - 1] ?? ''}`);
  return {
    ja: {
      title: 'Buspilotの設定を残すには',
      body: `しばらくBuspilotが開かれていません。フォローしている停留所や参加している路線などの設定は${date(removal)}に削除されます。残すには、${date(by)}までにBuspilotを開いてください。`,
    },
    en: {
      title: 'Keep your Buspilot settings',
      body: `You have not opened Buspilot for a while. Your followed stops, joined routes and other settings will be removed on ${date(removal)}. To keep them, open Buspilot by ${date(by)}.`,
    },
  }[lang];
}

/** `data.type` is `retention_warning`; `removal_at` is ISO 8601. Opening the app is enough to keep everything. */
export function buildRetentionWarningPayload(w: RetentionWarning, now: Date): PushPayload {
  const ttlS = 24 * 3600;
  const tag = 'retention';
  return {
    data: { v: '1', type: 'retention_warning', removal_at: w.removalAt.toISOString() },
    notification: retentionWarningText(w),
    android: {
      priority: 'NORMAL',
      ttl: `${ttlS}s`,
      notification: { channel_id: 'trip_changes', tag, sound: 'default' },
    },
    apns: {
      headers: {
        'apns-priority': '5',
        'apns-expiration': String(Math.floor(now.getTime() / 1000) + ttlS),
        'apns-collapse-id': tag,
      },
      payload: { aps: { 'thread-id': tag, sound: 'default' } },
    },
  };
}
