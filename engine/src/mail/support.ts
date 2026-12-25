/**
 * Emails to an operator's owners when Buspilot support access starts, is
 * renewed and ends (server#198). The database queues them
 * (private.support_mail, migration 20270215100000_support_access_mails.sql);
 * outbox.ts sends them. Without SMTP settings nothing runs; support access
 * works the same.
 */
import { OutboxMailer } from './outbox.ts';
import type { MailerDeps } from './outbox.ts';
import { supportMailText } from './support-text.ts';
import type { SupportMail, SupportMailStore } from './types.ts';

export { RETRY_DELAYS_S } from './outbox.ts';

export class SupportMailer extends OutboxMailer<SupportMail> {
  constructor({ store, ...deps }: MailerDeps & { store: SupportMailStore }) {
    super('support access mail', {
      queueDue: () => store.queueExpiredSupportMails(),
      claim: () => store.claimSupportMail(),
      finish: (id, state) => store.finishSupportMail(id, state),
      requeue: (id, afterS) => store.requeueSupportMail(id, afterS),
    }, supportMailText, deps);
  }
}
