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
import { createHash } from 'node:crypto';
import type { TripKind } from '../core/types.ts';
import type { AlertVariant, FollowNotice, I18nText, PausePush, PostDelivery, PushPayload, RetentionWarning, RouteInfo, Subscription } from './types.ts';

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
  /** Imported timetables (server#174): the trip's and its route's refs. */
  tripRef?: string;
  routeRef?: string;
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
  /** Timetable alerts: the scheduled arrival at the stop (payload `scheduled_arrival`). */
  scheduledArrival?: Date | null;
  /**
   * The pass is the trip's first stop (a loop's first pass): the bus starts
   * there, so the text says when it leaves, and `eta` is when it leaves
   * (server#123, stop-lifecycle.md).
   */
  firstStop?: boolean;
  /** At the first stop: the scheduled (or planned) departure, if known. */
  departure?: Date | null;
  /**
   * The first stop of a trip that has not started (server#133): `eta` is
   * the planned departure, and "approaching" says it is the plan, not a bus
   * on its way. Payload `source` is `plan`.
   */
  planned?: boolean;
  /** `passed`: the bus stopped at the stop before it left (server#26), not drove past. */
  stopped?: boolean;
  /** `cancelled`: the trip ran and ended early (server#237); the text says the bus won't come. */
  endedEarly?: boolean;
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
  // At the trip's first stop the bus starts: the rider wants to know when it leaves (server#123).
  const first = m.firstStop === true;

  if (m.fromTimetable) {
    // Never sounds live or like a promise: the timetable says so (concept/find-my-bus.md, rule 5).
    const due = m.eta ? clock(m.eta, tz) : '';
    let body: { ja: string; en: string };
    if (first) {
      body = min === null
        ? { ja: `時刻表では、まもなく${stop}を出発する予定です。`, en: `By the timetable, the bus leaves ${stop} soon.` }
        : { ja: `時刻表では${min}分後（${due}）に${stop}を出発する予定です。`, en: `By the timetable, the bus leaves ${stop} in ${min} min (${due}).` };
    } else {
      body = min === null
        ? { ja: `時刻表では、まもなく${stop}に着く予定です。`, en: `By the timetable, the bus is due at ${stop} soon.` }
        : { ja: `時刻表では${min}分後（${due}）に${stop}に着く予定です。`, en: `By the timetable, the bus is due at ${stop} in ${min} min (${due}).` };
    }
    return { title: { ja: `${title}（時刻表）`, en: `${title} (timetable)` }[lang], body: body[lang] };
  }
  let body: string;
  switch (m.variant) {
    case 'approaching':
      if (first && m.planned === true && min !== null) {
        // No bus there yet: the plan, never a promise.
        body = { ja: `予定では${min}分後（${at ?? ''}）に${stop}を出発します。`, en: `The bus is planned to leave ${stop} in ${min} min (${at ?? ''}).` }[lang];
      } else if (first) {
        body = min === null
          ? { ja: `バスはまもなく${stop}を出発します。`, en: `The bus leaves ${stop} soon.` }[lang]
          : { ja: `バスはあと約${min}分で${stop}を出発します。`, en: `The bus leaves ${stop} in about ${min} min.` }[lang];
      } else {
        body = min === null
          ? { ja: `バスが${stop}に近づいています。`, en: `The bus is approaching ${stop}.` }[lang]
          : { ja: `バスはあと約${min}分で${stop}に到着します。`, en: `The bus arrives at ${stop} in about ${min} min.` }[lang];
      }
      break;
    case 'arrived':
      if (first) {
        // Waiting at the first stop: when it leaves, never a time already past.
        const dep = m.departure ?? null;
        body = dep === null
          ? { ja: `バスが${stop}に来ています。`, en: `The bus is at ${stop}.` }[lang]
          : dep > m.now
            ? { ja: `バスが${stop}に来ています。${clock(dep, tz)}発です。`, en: `The bus is at ${stop}. It leaves at ${clock(dep, tz)}.` }[lang]
            : { ja: `バスが${stop}に来ています。まもなく出発します。`, en: `The bus is at ${stop}. It leaves soon.` }[lang];
      } else {
        body = { ja: `バスが${stop}に到着しました。`, en: `The bus is at ${stop}.` }[lang];
      }
      break;
    case 'passed':
      // "Also tell me when the bus has passed my stop": it left, stopped or not (server#26).
      body = m.stopped === true
        ? { ja: `バスは${stop}を出発しました。`, en: `The bus has left ${stop}.` }[lang]
        : { ja: `バスは${stop}に停車せずに通過しました。`, en: `The bus passed ${stop} without stopping.` }[lang];
      break;
    case 'delayed':
      body = first ? {
        ja: `バスは約${delayMin ?? 0}分遅れています。${stop}を${at ?? ''}ごろ出発予定です。`,
        en: `The bus is running about ${delayMin ?? 0} min late. Expected to leave ${stop} around ${at ?? ''}.`,
      }[lang] : {
        ja: `バスは約${delayMin ?? 0}分遅れています。${stop}には${at ?? ''}ごろ到着予定です。`,
        en: `The bus is running about ${delayMin ?? 0} min late. Expected at ${stop} around ${at ?? ''}.`,
      }[lang];
      break;
    case 'cancelled':
      // A trip that ran and ended early: the bus won't come; a scheduled one by its start time,
      // so a rider of a stop many trips serve knows which bus.
      body = m.endedEarly === true ? (m.tripKind === 'live' ? {
        ja: `この運行は途中で終了しました。バスは${stop}には来ません。`,
        en: `This trip has ended early. The bus won't come to ${stop}.`,
      } : {
        ja: `${start}発の便は途中で運行を終了しました。バスは${stop}には来ません。`,
        en: `The ${start} trip has ended early. The bus won't come to ${stop}.`,
      })[lang] : m.tripKind === 'live' ? {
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

/**
 * APNs refuses a collapse id over 64 bytes. A trip ref (server#174) with a
 * Japanese GTFS id is longer: such a tag is hashed, still one per trip and stop.
 */
export function collapseId(tag: string): string {
  return Buffer.byteLength(tag) <= 64 ? tag : `h:${createHash('sha256').update(tag).digest('hex').slice(0, 40)}`;
}

export function buildPayload(m: MessageInput): PushPayload {
  const ttlS = Math.max(60, Math.round(m.ttlS));
  // One notification per trip and stop on the phone: "the bus is at your
  // stop" replaces "arrives in 5 min".
  const trip = m.tripInstanceId ?? `${m.tripId ?? ''}:${m.serviceDate}`;
  const tag = collapseId(`${trip}:${m.sequence}`);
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
      // Imported operators (server#174): refs; "" for Office operators.
      feed_key: m.sub.feedKey ?? '',
      stop_ref: m.sub.stopRef ?? '',
      trip_ref: m.tripRef ?? '',
      route_ref: m.routeRef ?? '',
      trip_kind: m.tripKind,
      service_date: m.serviceDate,
      trip_start: m.tripStart.toISOString(),
      // Timetable alerts: no ETA; the scheduled arrival is in `scheduled_arrival`.
      // At a trip's first stop the ETA is when the bus leaves.
      eta: m.fromTimetable ? '' : m.eta?.toISOString() ?? '',
      source: m.fromTimetable ? 'timetable' : m.planned === true && m.variant === 'approaching' ? 'plan' : 'live',
      scheduled_arrival: m.fromTimetable ? (m.scheduledArrival ?? m.eta)?.toISOString() ?? '' : '',
      // The trip's first stop: the scheduled (or planned) departure there; else "" (server#123).
      scheduled_departure: m.firstStop === true ? m.departure?.toISOString() ?? '' : '',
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
      payload: { aps: { 'thread-id': collapseId(trip), sound: 'default' } },
    },
  };
}

/** Seconds after midnight of the service day as a clock time: 87000 is 00:10. */
function clockTime(s: number): string {
  const min = Math.floor(s / 60) % 1440;
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/** The follow goes on with the trip of the new timetable (server#487). */
function movedText(at: string, lang: 'ja' | 'en', from: number | null, to: number | null): string {
  if (from === null || to === null) {
    return {
      ja: `時刻表が新しくなりました。${at}のお知らせは、新しい時刻のバスで続きます。`,
      en: `There is a new timetable. Your alerts for ${at} continue with the bus at the new time.`,
    }[lang];
  }
  const [old, now] = [clockTime(from), clockTime(to)];
  if (old === now) {
    return {
      ja: `時刻表が新しくなりました。${at}の${now}のバスのお知らせは、これまでどおり届きます。`,
      en: `There is a new timetable. Your alerts for the ${now} bus at ${at} continue as before.`,
    }[lang];
  }
  return {
    ja: `時刻表が新しくなりました。${at}の${old}のバスは${now}になりました。お知らせは${now}のバスで続きます。`,
    en: `There is a new timetable. Your ${old} bus at ${at} now comes at ${now}. Your alerts continue for the ${now} bus.`,
  }[lang];
}

/**
 * A follow ended, lost routes or moved (`follow_notice`, server#73): one push,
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
  } else if (n.kind === 'moved') {
    body = movedText(at, lang, n.moved?.oldStopTime ?? null, n.moved?.newStopTime ?? null);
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

/**
 * The live times and alerts of a device's follows with an operator are paused
 * (server#260). Neutral: not why, only what it means and that the follow
 * stays. Whether the bus itself runs, only the operator knows.
 */
export function pauseText(p: PausePush): { title: string; body: string } {
  const lang = languageOf(p.language);
  const operator = pick(p.operatorName, lang);
  const stop = p.stopName === null ? null : pick(p.stopName, lang);
  return {
    ja: {
      title: 'バスの現在地とお知らせをお休みしています',
      body: `${stop === null ? 'フォローしている停留所' : `「${stop}」`}のバスの現在地と到着のお知らせは、いまお休みしています。フォローはそのまま残り、再開すると自動で元に戻ります。バスの運行については${operator}にご確認ください。`,
    },
    en: {
      title: 'Live times and alerts are paused',
      body: `Live times and alerts for ${stop ?? 'the stops you follow'} are paused for now. You keep following, and when they start again you don't need to do anything. To check whether your bus runs, please ask ${operator}.`,
    },
  }[lang];
}

/**
 * As a follow notice (`data.type`), which every rider app opens at the
 * followed stops; `kind` is `paused`. A phone that is off or asleep gets it
 * for at most 6 hours, and never after `untilNightS` seconds.
 */
export function buildPausePayload(p: PausePush, untilNightS: number, now: Date): PushPayload {
  const tag = `pause:${p.operatorId}`;
  const ttlS = Math.min(6 * 3600, untilNightS);
  return {
    data: { v: '1', type: 'follow_notice', notice_id: '', kind: 'paused', reason: 'live_paused', operator_id: p.operatorId },
    notification: pauseText(p),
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

/** Scope audience ended (no_access): staff revoked the membership or deleted the audience (server#122). */
function audienceGone(name: string | null): { ja: string; en: string } {
  return name === null
    ? { ja: 'このグループの運行を見ることができなくなりました。', en: "You can no longer see this group's trips." }
    : { ja: `「${name}」の運行を見ることができなくなりました。`, en: `You can no longer see the trips of ${name}.` };
}

/**
 * FCM refuses a message whose data is over 4 KB, and the notice would be
 * lost. Route refs are the only part that grows with the follow (a stop
 * with many routes, long encoded Japanese ids): past this budget they are
 * left out ("") and the app reads them from the notice row.
 */
const NOTICE_DATA_BUDGET = 3000;

export function buildNoticePayload(n: FollowNotice): PushPayload {
  const ttlS = 24 * 3600;
  const tag = `follow:${n.subscriptionId}`;
  const data = noticeData(n);
  if (JSON.stringify(data).length > NOTICE_DATA_BUDGET) data.route_refs = '';
  return {
    data,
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

/** Android channel of news pushes; the rider app creates it ("News" / 「お知らせ」). */
export const NEWS_CHANNEL = 'news';
const NEWS_TITLE_MAX = 100;
const NEWS_BODY_MAX = 120;
const NEWS_TTL_MAX_S = 24 * 3600;

/**
 * At most `max` characters (graphemes, so no emoji or kana is cut in half),
 * with line breaks and runs of spaces as one space, and "…" when cut.
 */
export function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  const parts = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(flat)];
  if (parts.length <= max) return flat;
  return parts.slice(0, max - 1).map((p) => p.segment).join('').trimEnd() + '…';
}

/**
 * Title and start of the post in one language: the device's (ja or en) if
 * the post has it, else English, Japanese, or any; the body in the same
 * language as the title where it has it.
 */
export function postText(d: PostDelivery): { title: string; body: string } {
  const want = languageOf(d.language);
  const lang = [want, 'en', 'ja'].find((l) => (d.title[l] ?? '') !== '') ?? Object.keys(d.title)[0] ?? want;
  const inLang = (t: I18nText): string => {
    const v = t[lang];
    return v !== undefined && v !== '' ? v : pick(t, want);
  };
  return { title: shorten(inLang(d.title), NEWS_TITLE_MAX), body: shorten(inLang(d.body), NEWS_BODY_MAX) };
}

/**
 * A news post (server#136): `data.type` is `post`; the app opens the news
 * of the operator on tap. Useful until the post expires, at most a day.
 */
export function buildPostPayload(d: PostDelivery, now: Date): PushPayload {
  const untilExpiry = d.expiresAt === null ? NEWS_TTL_MAX_S : (d.expiresAt.getTime() - now.getTime()) / 1000;
  const ttlS = Math.max(60, Math.min(NEWS_TTL_MAX_S, Math.round(untilExpiry)));
  const tag = `post:${d.postId}`;
  return {
    data: {
      v: '1',
      type: 'post',
      post_id: d.postId,
      operator_id: d.operatorId,
      route_id: d.routeId ?? '',
      category: d.category,
      published_at: d.publishedAt.toISOString(),
    },
    notification: postText(d),
    android: {
      // Cancellations and delays may change the rider's plans now.
      priority: d.category === 'cancellation' || d.category === 'delay' ? 'HIGH' : 'NORMAL',
      ttl: `${ttlS}s`,
      notification: { channel_id: NEWS_CHANNEL, tag, sound: 'default' },
    },
    apns: {
      headers: {
        'apns-priority': '5',
        'apns-expiration': String(Math.floor(now.getTime() / 1000) + ttlS),
        'apns-collapse-id': tag,
      },
      payload: { aps: { 'thread-id': `news:${d.operatorId}`, sound: 'default' } },
    },
  };
}

function noticeData(n: FollowNotice): Record<string, string> {
  return {
      v: '1',
      type: 'follow_notice',
      notice_id: n.id,
      kind: n.kind,
      reason: n.reason,
      scope: n.scope,
      operator_id: n.operatorId,
      subscription_id: n.subscriptionId,
      stop_id: n.stopId ?? '',
      trip_id: n.tripId ?? '',
      trip_instance_id: n.tripInstanceId ?? '',
      route_ids: n.routeIds.join(','),
      nearby_stop_id: n.nearbyStopId ?? '',
      // Kind moved (server#487): the follow and the trip that take over; else "".
      new_subscription_id: n.moved?.subscriptionId ?? '',
      new_trip_id: n.moved?.tripId ?? '',
      // Imported operators (server#174): refs as written with the notice; "" for Office operators.
      // route_refs lists the routes in the order of route_ids ("" for a route without a ref).
      feed_key: n.refs?.feedKey ?? '',
      stop_ref: n.refs?.stopRef ?? '',
      trip_ref: n.refs?.tripRef ?? '',
      route_refs: n.refs ? n.refs.routeRefs.map((r) => r ?? '').join(',') : '',
      nearby_stop_ref: n.refs?.nearbyStopRef ?? '',
  };
}
