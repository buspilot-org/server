/**
 * Notices in the public API (server#454), as public-api.openapi.json
 * describes them.
 *
 * What a key may write is decided in the database, in the transaction that
 * writes (supabase/migrations/20270311100000_api_notices.sql): key, end,
 * plan, permission, routes, limits, whose notice it is, and whether the same
 * request came before. Here a request is read and checked for its form, so
 * that the answer can name the field that is wrong.
 *
 * What a key may read comes from the database too (private.api_notices): its
 * own notices, and those that riders see now on its routes. Kept for a few
 * seconds per key, so that a system that asks all the time does not read the
 * database each time. A late message from the crew is shown only with a trip
 * that the key is shown (`showsTrip` in trips.ts).
 *
 * Every field that gets out is listed by hand in `apiNotice`. Texts are never
 * logged.
 */
import { createHash } from 'node:crypto';
import type postgres from 'postgres';
import { Limiter } from '../alerts/dispatcher.ts';
import type { I18nText } from '../alerts/types.ts';
import type { ApiKey } from './keys.ts';

export type NoticeCategory = 'cancellation' | 'delay' | 'general' | 'event';
export type NoticeState = 'draft' | 'scheduled' | 'published' | 'ended';
const CATEGORIES: readonly string[] = ['cancellation', 'delay', 'general', 'event'] satisfies NoticeCategory[];

/** As private.api_notice_json() has it. */
export interface NoticeRow {
  id: string;
  own: boolean;
  /** null: to all members. */
  routeId: string | null;
  /** A late message from the crew, about this trip. */
  tripId: string | null;
  category: NoticeCategory;
  title: I18nText;
  body: I18nText;
  state: NoticeState;
  publishedAt: string | null;
  endsAt: string | null;
  updatedAt: string;
  push: boolean;
  /** Phones the push was meant for when sending began; null: not sent (yet), or not the key's own. */
  phones: number | null;
}

export interface ApiNotice {
  id: string;
  own: boolean;
  target: { members: boolean; route: string | null; trip: string | null };
  category: NoticeCategory;
  title: I18nText;
  body: I18nText;
  state: NoticeState;
  publishedAt: string | null;
  endsAt: string | null;
  updatedAt: string;
  push: { phones: number | null; fewerThanFive: boolean } | null;
}

export interface NoticeWarning { code: 'language_missing' | 'trips_still_planned'; detail: string }

/** Below this the number of phones is not told: who follows a small school route could be worked out. */
const PHONES_TOLD_FROM = 5;

const iso = (t: string): string => new Date(t).toISOString();

export function apiNotice(r: NoticeRow): ApiNotice {
  const few = r.phones !== null && r.phones < PHONES_TOLD_FROM;
  return {
    id: r.id,
    own: r.own,
    target: { members: r.routeId === null && r.tripId === null, route: r.routeId, trip: r.tripId },
    category: r.category,
    title: r.title,
    body: r.body,
    state: r.state,
    publishedAt: r.publishedAt && iso(r.publishedAt),
    endsAt: r.endsAt && iso(r.endsAt),
    updatedAt: iso(r.updatedAt),
    push: r.own && r.push ? { phones: few ? null : r.phones, fewerThanFive: few } : null,
  };
}

/** What the sender should know about a notice that was accepted. */
export function warningsOf(n: ApiNotice): NoticeWarning[] {
  const missing = (['ja', 'en'] as const).filter((l) => !n.title[l] || !n.body[l]);
  return [
    ...(missing.length > 0 ? [{ code: 'language_missing' as const, detail: `The title or the body is missing in: ${missing.join(', ')}. Nothing is translated automatically.` }] : []),
    ...(n.category === 'cancellation' ? [{ code: 'trips_still_planned' as const, detail: 'The notice does not cancel any trip: trips still count as planned, with their expected times and alerts. Cancel them in Buspilot Office.' }] : []),
  ];
}

// -----------------------------------------------------------------------------
// Reading a request
// -----------------------------------------------------------------------------

export interface NewNotice {
  /** null: all members. */
  routeId: string | null;
  category: NoticeCategory;
  title: I18nText;
  body: I18nText;
  endsAt: string | null;
  push: boolean;
  publish: boolean;
}

/** Only what is there is changed; `endsAt` null takes the end away. */
export interface NoticeChange { title?: I18nText; body?: I18nText; endsAt?: string | null }

/** What is wrong with a request, for the person who writes the program. */
export class InvalidNotice extends Error {
  readonly field: string | null;
  constructor(field: string | null, detail: string) {
    super(detail);
    this.field = field;
  }
}

type Fields = Record<string, unknown>;

/** Unknown fields are refused: a misspelt "publish" or "endsAt" must not be ignored in silence. */
function fieldsOf(value: unknown, allowed: readonly string[], at: string | null): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new InvalidNotice(at, `${at === null ? 'The body' : `"${at}"`} must be a JSON object.`);
  for (const k of Object.keys(value)) {
    if (!allowed.includes(k)) throw new InvalidNotice(at === null ? k : `${at}.${k}`, `This field does not exist here. Allowed: ${allowed.join(', ')}.`);
  }
  return value as Fields;
}

/** The limits of the database (post_title_size, post_body_size): the same as in Office. */
const SIZE = { title: 200, body: 10_000 } as const;
const MAX_LANGUAGES = 10;
/** private.is_i18n_text(). */
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{1,8})*$/;

function textOf(value: unknown, field: 'title' | 'body'): I18nText {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new InvalidNotice(field, `"${field}" must be an object with a text by language, for example {"ja": "…", "en": "…"}.`);
  const languages = Object.entries(value as Fields).sort(([a], [b]) => (a < b ? -1 : 1));
  if (languages.length === 0 || languages.length > MAX_LANGUAGES) throw new InvalidNotice(field, `"${field}" needs 1 to ${String(MAX_LANGUAGES)} languages.`);
  return Object.fromEntries(languages.map(([language, text]) => {
    if (!LANGUAGE.test(language)) throw new InvalidNotice(field, `"${field}" has a name that is no language code, such as "ja" or "en".`);
    const at = `${field}.${language}`;
    if (typeof text !== 'string' || text.trim() === '') throw new InvalidNotice(at, 'The text must not be empty. Leave the language out instead.');
    const clean = text.trim();
    // In code points, as the database counts.
    if (Array.from(clean).length > SIZE[field]) throw new InvalidNotice(at, `The text is too long: at most ${String(SIZE[field])} characters.`);
    // eslint-disable-next-line no-control-regex -- exactly those: the database cannot store some of them, and no app shows them
    if (!clean.isWellFormed() || (field === 'title' ? /[\u0000-\u001f\u007f]/ : /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/).test(clean)) {
      throw new InvalidNotice(at, field === 'title' ? 'The title must not have line breaks or control characters.' : 'The text must not have control characters other than line breaks and tabs.');
    }
    return [language, clean];
  }));
}

const TIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

function endOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const m = typeof value === 'string' ? TIME.exec(value) : null;
  const at = m ? new Date(value as string) : null;
  // Without the second check 30 February would be a day in March.
  if (!m || !at || Number.isNaN(at.getTime()) || new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDate() !== Number(m[3])) {
    throw new InvalidNotice('endsAt', '"endsAt" must be a time with its time zone, for example "2027-01-15T15:00:00Z" or "2027-01-16T00:00:00+09:00".');
  }
  return at.toISOString();
}

function flagOf(value: unknown, field: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new InvalidNotice(field, `"${field}" must be true or false.`);
  return value;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const END_RULE = 'The end must be in the future and at most a year away; a cancellation needs one.';

/** Throws InvalidNotice. */
export function newNoticeOf(value: unknown): NewNotice {
  const f = fieldsOf(value, ['target', 'category', 'title', 'body', 'endsAt', 'push', 'publish'], null);
  const target = fieldsOf(f.target, ['route', 'members'], 'target');
  const toMembers = target.members === true && target.route === undefined;
  if (!toMembers && !(target.members === undefined && typeof target.route === 'string' && UUID.test(target.route))) {
    throw new InvalidNotice('target', '"target" must be {"route": "<id of a route>"} or {"members": true}.');
  }
  if (typeof f.category !== 'string' || !CATEGORIES.includes(f.category)) throw new InvalidNotice('category', `"category" must be one of: ${CATEGORIES.join(', ')}.`);
  const notice: NewNotice = {
    routeId: toMembers ? null : (target.route as string).toLowerCase(),
    category: f.category as NoticeCategory,
    title: textOf(f.title, 'title'),
    body: textOf(f.body, 'body'),
    endsAt: endOf(f.endsAt),
    push: flagOf(f.push, 'push'),
    publish: flagOf(f.publish, 'publish'),
  };
  if (notice.category === 'cancellation' && notice.endsAt === null) throw new InvalidNotice('endsAt', END_RULE);
  return notice;
}

/** Throws InvalidNotice. */
export function noticeChangeOf(value: unknown): NoticeChange {
  const f = fieldsOf(value, ['title', 'body', 'endsAt'], null);
  if (Object.keys(f).length === 0) throw new InvalidNotice(null, 'Send at least one of: title, body, endsAt.');
  return {
    ...('title' in f ? { title: textOf(f.title, 'title') } : {}),
    ...('body' in f ? { body: textOf(f.body, 'body') } : {}),
    ...('endsAt' in f ? { endsAt: endOf(f.endsAt) } : {}),
  };
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

// -----------------------------------------------------------------------------
// The database
// -----------------------------------------------------------------------------

/** Why the database wrote nothing. */
export type NoticeRefusal =
  | { status: 'key_invalid' | 'plan_required' | 'permission_required' | 'not_found' | 'notice_locked' | 'notice_ended' | 'invalid_end' | 'idempotency_key_reused' }
  | { status: 'notice_limit'; retryAfter: number };
export type NoticeWritten = { status: 'ok'; notice: NoticeRow; repeated?: boolean } | NoticeRefusal;

export interface ApiNoticeStore {
  /** With `id` only that one, if the key may read it. */
  notices(keyId: string, id: string | null): Promise<NoticeRow[]>;
  create(keyId: string, hashes: { idempotency: string; request: string }, n: NewNotice): Promise<NoticeWritten>;
  change(keyId: string, id: string, c: NoticeChange): Promise<NoticeWritten>;
  withdraw(keyId: string, id: string): Promise<{ status: 'ok' } | NoticeRefusal>;
}

export class PgApiNoticeStore implements ApiNoticeStore {
  readonly #sql: postgres.Sql;
  constructor(sql: postgres.Sql) { this.#sql = sql; }

  /** Given up after a while: a wait for a lock must not keep a connection that positions need. */
  #short<T>(run: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> {
    // An object around it: `begin` awaits the parts of a list by themselves.
    return this.#sql.begin(async (tx) => {
      await tx`select set_config('statement_timeout', '10s', true), set_config('lock_timeout', '5s', true)`;
      return { got: await run(tx) };
    }).then((r) => r.got as T);
  }

  notices(keyId: string, id: string | null): Promise<NoticeRow[]> {
    return this.#short(async (tx) => (await tx<{ n: NoticeRow }[]>`select n from private.api_notices(${keyId}, ${id}) n`).map((r) => r.n));
  }

  create(keyId: string, hashes: { idempotency: string; request: string }, n: NewNotice): Promise<NoticeWritten> {
    return this.#short(async (tx) => one(await tx<{ r: NoticeWritten }[]>`
      select private.api_create_notice(${keyId}, ${hashes.idempotency}, ${hashes.request}, ${n.routeId}, ${n.category}::text::public.post_category,
        ${JSON.stringify(n.title)}::text::jsonb, ${JSON.stringify(n.body)}::text::jsonb, ${n.endsAt}::text::timestamptz, ${n.push}, ${n.publish}) as r`));
  }

  change(keyId: string, id: string, c: NoticeChange): Promise<NoticeWritten> {
    return this.#short(async (tx) => one(await tx<{ r: NoticeWritten }[]>`
      select private.api_change_notice(${keyId}, ${id}, ${c.title ? JSON.stringify(c.title) : null}::text::jsonb, ${c.body ? JSON.stringify(c.body) : null}::text::jsonb,
        ${c.endsAt !== undefined}, ${c.endsAt ?? null}::text::timestamptz) as r`));
  }

  withdraw(keyId: string, id: string): Promise<{ status: 'ok' } | NoticeRefusal> {
    return this.#short(async (tx) => one(await tx<{ r: { status: 'ok' } | NoticeRefusal }[]>`select private.api_withdraw_notice(${keyId}, ${id}) as r`));
  }
}

function one<T>(rows: readonly { r: T }[]): T {
  const r = rows[0];
  if (!r) throw new Error('the database gave no answer');
  return r.r;
}

/** The database did not answer in time, or too many requests wait for it. Nobody knows whether a write was done. */
export class NoticesUnavailable extends Error {}

/** Errors of the database that another try does not cure (wrong data or a mistake of ours); all others may pass. */
const LASTING = /^(22|23|42|P0|XX)...$/;

export interface ApiNoticesOptions {
  store: ApiNoticeStore;
  nowMs?: () => number;
  /** A push is due: a notice was published now with one. */
  onPush?: () => void;
}

/** What a key reads is kept this long (ms), and what it wrote itself shows at once. */
const KEPT_MS = 10_000;
/** Kept for at most this many keys. */
const KEPT_MAX = 50;
/** Requests that use the database at once: most of its few connections stay free for positions. */
const AT_ONCE = 2;
const WAITING_MAX = 60;
/** Of these for one operator, one after another: a busy system must not keep the others from a cancellation. */
const WAITING_MAX_EACH = 15;

export class ApiNotices {
  readonly #store: ApiNoticeStore;
  readonly #nowMs: () => number;
  readonly #onPush: () => void;
  readonly #limiter = new Limiter(AT_ONCE);
  #waiting = 0;
  /** Per operator with requests that wait or run. */
  readonly #each = new Map<string, { waiting: number; limiter: Limiter }>();
  readonly #kept = new Map<string, { at: number; operatorId: string; rows: Promise<NoticeRow[]> }>();

  constructor(o: ApiNoticesOptions) {
    this.#store = o.store;
    this.#nowMs = o.nowMs ?? Date.now;
    this.#onPush = o.onPush ?? ((): void => undefined);
  }

  async #ask<T>(key: ApiKey, run: () => Promise<T>): Promise<T> {
    const each = this.#each.get(key.operatorId) ?? { waiting: 0, limiter: new Limiter(1) };
    if (this.#waiting >= WAITING_MAX || each.waiting >= WAITING_MAX_EACH) throw new NoticesUnavailable('too many requests wait for the database');
    this.#each.set(key.operatorId, each);
    this.#waiting++;
    each.waiting++;
    try {
      return await each.limiter.run(() => this.#limiter.run(run));
    } catch (err) {
      if (LASTING.test((err as { code?: string }).code ?? '')) throw err;
      throw new NoticesUnavailable('the database did not answer', { cause: err });
    } finally {
      this.#waiting--;
      if (--each.waiting === 0) this.#each.delete(key.operatorId);
    }
  }

  /** The notices the key may read, newest first; late messages (`tripId`) still have to be checked against its trips. */
  list(key: ApiKey): Promise<NoticeRow[]> {
    // Everything that decides what is in it: a key that was given less must not get the old list.
    const who = JSON.stringify([key.id, key.permissions, key.allRoutes, key.routeIds]);
    const now = this.#nowMs();
    for (const [k, v] of this.#kept) if (now - v.at >= KEPT_MS || now < v.at) this.#kept.delete(k);
    const kept = this.#kept.get(who);
    if (kept) return kept.rows;
    const rows = this.#ask(key, () => this.#store.notices(key.id, null));
    const mine = { at: now, operatorId: key.operatorId, rows };
    const forget = (): void => { if (this.#kept.get(who) === mine) this.#kept.delete(who); };
    const oldest = this.#kept.size >= KEPT_MAX ? this.#kept.keys().next().value : undefined;
    if (oldest !== undefined) this.#kept.delete(oldest);
    this.#kept.set(who, mine);
    rows.catch(forget);
    setTimeout(forget, KEPT_MS).unref();
    return rows;
  }

  async byId(key: ApiKey, id: string): Promise<NoticeRow | null> {
    return (await this.#ask(key, () => this.#store.notices(key.id, id)))[0] ?? null;
  }

  async create(key: ApiKey, idempotencyKey: string, n: NewNotice): Promise<NoticeWritten> {
    const r = await this.#write(key, () => this.#store.create(key.id, { idempotency: sha256(idempotencyKey), request: sha256(JSON.stringify(n)) }, n));
    if (r.status === 'ok' && n.push && n.publish && !r.repeated) this.#onPush();
    return r;
  }

  change(key: ApiKey, id: string, c: NoticeChange): Promise<NoticeWritten> {
    return this.#write(key, () => this.#store.change(key.id, id, c));
  }

  withdraw(key: ApiKey, id: string): Promise<{ status: 'ok' } | NoticeRefusal> {
    return this.#write(key, () => this.#store.withdraw(key.id, id));
  }

  /** Also after an error: the write may have been done. */
  async #write<T>(key: ApiKey, run: () => Promise<T>): Promise<T> {
    try {
      return await this.#ask(key, run);
    } finally {
      for (const [k, v] of this.#kept) if (v.operatorId === key.operatorId) this.#kept.delete(k);
    }
  }
}
