/**
 * The text of the emails about keys of the public API (server#451): plain
 * text, Japanese first, then English, like support-text.ts. In Japanese the
 * names stay "Buspilot" and "Buspilot Office", without spaces around them
 * (server#352). Never the key itself: the database has only its hash.
 */
import { clean, footer, operatorNames, when } from './text-parts.ts';
import type { ApiKeyMail, ApiPermission } from './types.ts';

type TextInput = Omit<ApiKeyMail, 'id' | 'attempts'>;

const CAN: Record<ApiPermission, readonly [string, string]> = {
  'trips:read': ['運行・停留所・時刻・遅れを読む', 'read trips, stops, times and delays'],
  'positions:read': ['運行中のバスの位置を読む', 'read where buses are during a trip'],
  'vehicles:read': ['車両の名前を読む', 'read vehicle names'],
  'notices:read': ['お知らせを読む', 'read notices'],
  'notices:draft': ['お知らせの下書きを作る', 'write drafts of notices'],
  'notices:publish': ['お知らせを公開する（確認なしで利用者に届きます）', 'publish notices (they reach riders without a check)'],
};
/** A permission newer than this engine is named as it is: the mail must still go out. */
const can = (p: string): readonly [string, string] => (CAN as Record<string, readonly [string, string] | undefined>)[p] ?? [p, p];
const MORE_ROUTES = ['対象の路線が増えました', 'it covers more routes'] as const;

const SUBJECT = {
  made: ['APIキーが作られました', 'New API key'],
  replaced: ['APIキーが新しくなりました', 'API key replaced'],
  widened: ['APIキーでできることが増えました', 'An API key can do more'],
  ending: ['APIキーの期限が近づいています', 'An API key ends soon'],
} as const;

export function apiKeyMailText(m: TextInput, officeUrl: string | null): { subject: string; text: string } {
  const { ja, en } = operatorNames(m.operatorName);
  const of = { ja: ja ? `「${ja}」の` : '', en: en ? ` of ${en}` : '' };
  const actor = clean(m.actor ?? undefined);
  const key = clean(m.keyName) ?? m.keyPrefix;
  const end = m.expiresAt ? when(m.expiresAt, m.timezone) : { ja: 'なし', en: 'none' };
  // The mail may go out long after the event: say so if the key no longer works.
  const over = m.endedAt !== null || (m.expiresAt !== null && m.expiresAt <= new Date());
  const oldEnd = m.oldKeyUntil && m.oldKeyUntil > new Date() ? when(m.oldKeyUntil, m.timezone) : null;
  const office = { ja: `Buspilot Office${officeUrl ? `（${officeUrl.replace(/\/+$/, '')}）` : ''}`, en: `Buspilot Office${officeUrl ? ` (${officeUrl.replace(/\/+$/, '')})` : ''}` };

  // Without a known person the text doesn't say who.
  const said: readonly [string, string] = {
    made: actor
      ? [`${actor}さんが、${of.ja}APIキー「${key}」を作りました。`, `${actor} has made the API key “${key}”${of.en}.`] as const
      : [`${of.ja}APIキー「${key}」が作られました。`, `The API key “${key}”${of.en} was made.`] as const,
    replaced: actor
      ? [`${actor}さんが、${of.ja}APIキー「${key}」を新しいキーに替えました。`, `${actor} has replaced the API key “${key}”${of.en} with a new one.`] as const
      : [`${of.ja}APIキー「${key}」が新しいキーに替わりました。`, `The API key “${key}”${of.en} was replaced with a new one.`] as const,
    widened: actor
      ? [`${actor}さんが、${of.ja}APIキー「${key}」でできることを増やしました。`, `${actor} has let the API key “${key}”${of.en} do more.`] as const
      : [`${of.ja}APIキー「${key}」でできることが増えました。`, `The API key “${key}”${of.en} can do more than before.`] as const,
    ending: [`${of.ja}APIキー「${key}」は、まもなく使えなくなります。`, `The API key “${key}”${of.en} will soon stop working.`] as const,
  }[m.kind];

  const more = { ja: [] as string[], en: [] as string[] };
  if (m.kind === 'widened') {
    const added = m.added.map((a): readonly [string, string] => {
      if (a === 'routes') return MORE_ROUTES;
      const [ja1, en1] = can(a);
      return m.permissions.includes(a) ? [ja1, en1] : [`${ja1}（今はできません）`, `${en1} (no longer)`];
    });
    more.ja.push('', '増えたこと:', ...added.map((a) => `- ${a[0]}`));
    more.en.push('', 'New:', ...added.map((a) => `- ${a[1]}`));
  }
  if (m.kind === 'replaced') {
    more.ja.push('', oldEnd ? `古いキーが使える期限: ${oldEnd.ja}` : '古いキーは、もう使えません。');
    more.en.push('', oldEnd ? `The old key works until: ${oldEnd.en}` : 'The old key no longer works.');
  }

  const close = over
    ? { ja: ['このキーは、その後終了しました。もう使えません。'], en: ['This key has ended since. It no longer works.'] }
    : m.kind === 'ending'
    ? {
      ja: ['このキーを使っているシステムは、期限を過ぎるとBuspilotにつながらなくなります。', `続けて使うときは、${office.ja}で期限を延ばすか、新しいキーに替えてください。もう使わないときは、何もする必要はありません。`],
      en: ['After that, systems that use this key can no longer connect to Buspilot.', `To keep using it, set a later end or replace the key in ${office.en}. If you no longer need it, there is nothing to do.`],
    }
    : {
      ja: ['キーを知っている人やシステムは、上のことができます。', `心当たりがないときは、${office.ja}でこのキーを無効にしてください。すぐに使えなくなります。`],
      en: ['Any person or system that has the key can do what is listed above.', `If you did not expect this, end the key in ${office.en}. It stops working at once.`],
    };

  const text = [
    said[0], ...more.ja, '',
    `キーの先頭: ${m.keyPrefix}`,
    `期限: ${end.ja}`,
    `対象の路線: ${m.allRoutes ? 'すべて（これから作る路線も）' : '選んだ路線だけ'}`,
    'できること:', ...m.permissions.map((p) => `- ${can(p)[0]}`),
    '', ...close.ja,
    '', '----', '',
    said[1], ...more.en, '',
    `The key starts with: ${m.keyPrefix}`,
    `Ends: ${end.en}`,
    `Routes: ${m.allRoutes ? 'all (also later ones)' : 'only the chosen ones'}`,
    'It can:', ...m.permissions.map((p) => `- ${can(p)[1]}`),
    '', ...close.en,
    ...footer({ ja, en }, m.email),
  ].join('\n');
  return { subject: `${SUBJECT[m.kind][0]} / ${SUBJECT[m.kind][1]}${en ? `: ${en}` : ''}`, text };
}
