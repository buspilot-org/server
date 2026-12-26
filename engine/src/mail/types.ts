/** Emails to owners about support access (server#198) keys of the public API (server#451) and timetables that end soon (server#521): shared types. */
import type { I18nText } from '../alerts/types.ts';

export type SupportMailKind = 'started' | 'extended' | 'changed' | 'ended' | 'expired';

/** A claimed row of private.support_mail (private.claim_support_mail). */
export interface SupportMail {
  id: string;
  kind: SupportMailKind;
  /** This attempt, from 1. */
  attempts: number;
  email: string;
  operatorName: I18nText;
  timezone: string;
  /** Who let support in or ended it: a name or an address; null if not known. */
  actor: string | null;
  grantedAt: Date;
  validUntil: Date;
  endedAt: Date | null;
}

export interface SupportMailStore {
  /** Queues mails for grants that ran out (private.queue_expired_support_mails). */
  queueExpiredSupportMails(): Promise<void>;
  /** Takes the next mail to send and marks it as being sent; null: none. Only a caller that got one may send it, once. */
  claimSupportMail(): Promise<SupportMail | null>;
  finishSupportMail(id: string, state: 'sent' | 'failed' | 'unknown'): Promise<void>;
  /** Back to the queue: the mail server certainly did not take it. */
  requeueSupportMail(id: string, afterS: number): Promise<void>;
}

/** What a key of the public API can be allowed (private.api_permissions). */
export type ApiPermission = 'trips:read' | 'positions:read' | 'vehicles:read' | 'notices:read' | 'notices:draft' | 'notices:publish';

export type ApiKeyMailKind = 'made' | 'replaced' | 'widened' | 'ending';

/** A claimed row of private.api_key_mail (private.claim_api_key_mail). */
export interface ApiKeyMail {
  id: string;
  kind: ApiKeyMailKind;
  /** For widened: what the key can do now and could not before; 'routes': more routes. */
  added: (ApiPermission | 'routes')[];
  attempts: number;
  email: string;
  operatorName: I18nText;
  timezone: string;
  /** Who did it: a name or an address; null if not known, and for ending. */
  actor: string | null;
  keyName: string;
  /** The public first part, bpk_ and 8 characters. */
  keyPrefix: string;
  permissions: ApiPermission[];
  allRoutes: boolean;
  /** Null: no end. */
  expiresAt: Date | null;
  /** Ended by an owner since; null: not. */
  endedAt: Date | null;
  /** For replaced: until when the old key works; in the past when it ended at once. */
  oldKeyUntil: Date | null;
}

export interface ApiKeyMailStore {
  /** Queues reminders for keys that end soon (private.queue_ending_api_key_mails). */
  queueEndingApiKeyMails(): Promise<void>;
  claimApiKeyMail(): Promise<ApiKeyMail | null>;
  finishApiKeyMail(id: string, state: 'sent' | 'failed' | 'unknown'): Promise<void>;
  requeueApiKeyMail(id: string, afterS: number): Promise<void>;
}

/** A claimed row of private.timetable_end_mail (private.claim_timetable_end_mail). */
export interface TimetableEndMail {
  id: string;
  /** Only for the log. */
  kind: 'ending';
  attempts: number;
  email: string;
  operatorName: I18nText;
  /** By day: a route's last day (YYYY-MM-DD). whole: false when other trips of the route still run after it. */
  ends: { route: I18nText; lastDay: string; whole: boolean }[];
}

export interface TimetableEndMailStore {
  /** Queues mails about timetables that end within 30 days (private.queue_timetable_end_mails). */
  queueTimetableEndMails(): Promise<void>;
  claimTimetableEndMail(): Promise<TimetableEndMail | null>;
  finishTimetableEndMail(id: string, state: 'sent' | 'failed' | 'unknown'): Promise<void>;
  requeueTimetableEndMail(id: string, afterS: number): Promise<void>;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

/**
 * How a send ended. `retry`: certainly not taken, may work later. `failed`:
 * refused for good. `unknown`: the connection broke while the mail was being
 * handed over; the server may have taken it.
 */
export type MailResult =
  | { outcome: 'sent' }
  | { outcome: 'retry' | 'failed' | 'unknown'; code: string };

export interface MailSender {
  send(mail: MailMessage): Promise<MailResult>;
}
