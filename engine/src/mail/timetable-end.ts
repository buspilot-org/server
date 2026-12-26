/**
 * Emails to an operator's owners 30 days before a timetable runs out
 * (server#521). The database decides which and queues them
 * (private.timetable_end_mail, migration 20270325100000_timetable_ends_mail.sql);
 * outbox.ts sends them. Without SMTP settings nothing runs; Office shows the
 * same on Today.
 */
import { OutboxMailer } from './outbox.ts';
import type { MailerDeps } from './outbox.ts';
import { timetableEndMailText } from './timetable-end-text.ts';
import type { TimetableEndMail, TimetableEndMailStore } from './types.ts';

export class TimetableEndMailer extends OutboxMailer<TimetableEndMail> {
  constructor({ store, ...deps }: MailerDeps & { store: TimetableEndMailStore }) {
    super('timetable end mail', {
      queueDue: () => store.queueTimetableEndMails(),
      claim: () => store.claimTimetableEndMail(),
      finish: (id, state) => store.finishTimetableEndMail(id, state),
      requeue: (id, afterS) => store.requeueTimetableEndMail(id, afterS),
    }, timetableEndMailText, deps);
  }
}
