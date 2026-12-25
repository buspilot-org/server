/**
 * Emails to an operator's owners about keys of the public API (server#451):
 * a key was made or replaced, can do more than before, or ends soon. The
 * database queues them (private.api_key_mail, migration
 * 20270308110000_api_keys.sql); outbox.ts sends them. Without SMTP settings
 * nothing runs; the keys work the same.
 */
import { apiKeyMailText } from './api-key-text.ts';
import { OutboxMailer } from './outbox.ts';
import type { MailerDeps } from './outbox.ts';
import type { ApiKeyMail, ApiKeyMailStore } from './types.ts';

export class ApiKeyMailer extends OutboxMailer<ApiKeyMail> {
  constructor({ store, ...deps }: MailerDeps & { store: ApiKeyMailStore }) {
    super('API key mail', {
      queueDue: () => store.queueEndingApiKeyMails(),
      claim: () => store.claimApiKeyMail(),
      finish: (id, state) => store.finishApiKeyMail(id, state),
      requeue: (id, afterS) => store.requeueApiKeyMail(id, afterS),
    }, apiKeyMailText, deps);
  }
}
