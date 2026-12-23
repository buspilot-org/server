/**
 * The text of the emails about support access (server#198): plain text,
 * Japanese first, then English (accounts have no language setting), like the
 * notices of the invite-staff Edge Function. In Japanese the names stay
 * "Buspilot" and "Buspilot Office", without spaces around them (server#352).
 * The wording follows Office's Support page. No sign-in links or codes.
 */
import type { SupportMail } from './types.ts';

type TextInput = Pick<SupportMail, 'kind' | 'email' | 'operatorName' | 'timezone' | 'actor' | 'grantedAt' | 'validUntil' | 'endedAt'>;

/** One line, without control characters. */
function clean(s: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  return s?.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim() || undefined;
}

/** e.g. 2026年12月30日(水) 17:28（日本標準時） / Wednesday 30 December 2026, 17:28 (Japan Standard Time). */
function when(date: Date, timezone: string): { ja: string; en: string } {
  const format = (timeZone: string): { ja: string; en: string } => {
    const part = (locale: string, options: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat(locale, { timeZone, ...options }).format(date);
    const zone = (locale: string): string =>
      new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: 'long' }).formatToParts(date).find((p) => p.type === 'timeZoneName')?.value ?? timeZone;
    const time: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
    const day: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'long', day: 'numeric' };
    return {
      ja: `${part('ja-JP', { ...day, weekday: 'short' })} ${part('ja-JP', time)}（${zone('ja-JP')}）`,
      en: `${part('en-GB', { weekday: 'long' })} ${part('en-GB', day)}, ${part('en-GB', time)} (${zone('en-GB')})`,
    };
  };
  try {
    return format(timezone);
  } catch {
    return format('UTC'); // a zone this runtime does not know
  }
}

export function supportMailText(m: TextInput, officeUrl: string | null): { subject: string; text: string } {
  const names = m.operatorName as Record<string, string | undefined>;
  const anyName = clean(names.ja) ?? clean(names.en) ?? clean(Object.values(names).find((n) => clean(n)));
  const ja = clean(names.ja) ?? anyName;
  const en = clean(names.en) ?? anyName;
  const actor = clean(m.actor ?? undefined);
  const until = when(m.validUntil, m.timezone);
  const ended = when(m.endedAt ?? m.validUntil, m.timezone);
  const office = officeUrl ? `${officeUrl.replace(/\/+$/, '')}/support` : null;

  const of = { ja: ja ? `「${ja}」の` : '', en: en ? ` of ${en}` : '' };
  // Without a known person the text doesn't say who: it may have been nobody at the operator.
  const by = (ja1: string, en1: string, ja0: string, en0: string): [string, string] => (actor ? [`${actor}さんが、${ja1}`, `${actor} ${en1}`] : [ja0, en0]);
  const said = {
    started: by(`${of.ja}設定の編集をBuspilotの担当者に任せました。`, `has let the Buspilot team edit the settings${of.en}.`,
      `${of.ja}設定を、Buspilotの担当者が編集できるようになりました。`, `The Buspilot team can now edit the settings${of.en}.`),
    extended: by(`${of.ja}設定の編集をBuspilotの担当者に任せる期間を延ばしました。`, `has extended the time the Buspilot team can edit the settings${of.en}.`,
      `${of.ja}設定をBuspilotの担当者が編集できる期間が延びました。`, `The Buspilot team can edit the settings${of.en} for longer.`),
    changed: by(`${of.ja}設定の編集をBuspilotの担当者に任せる期間を変えました。`, `has changed how long the Buspilot team can edit the settings${of.en}.`,
      `${of.ja}設定をBuspilotの担当者が編集できる期間が変わりました。`, `The time the Buspilot team can edit the settings${of.en} has changed.`),
    ended: by(`Buspilotの担当者による${of.ja}設定の編集を終えました。担当者はもう編集できません。`, `has ended the Buspilot team’s editing of the settings${of.en}. The team can no longer edit.`,
      `Buspilotの担当者による${of.ja}設定の編集が終わりました。担当者はもう編集できません。`, `The Buspilot team’s editing of the settings${of.en} has ended. The team can no longer edit.`),
    expired: [`Buspilotの担当者に${of.ja}設定の編集を任せる期間が終わりました。担当者はもう編集できません。`, `The time the Buspilot team could edit the settings${of.en} has run out. The team can no longer edit.`],
  }[m.kind];
  const head = {
    started: { subject: ['Buspilotの担当者が編集できるようになりました', 'The Buspilot team can now edit'], ja: `期限: ${until.ja}`, en: `Until: ${until.en}` },
    extended: { subject: ['Buspilotの担当者が編集できる期間が延びました', 'The Buspilot team can edit for longer'], ja: `新しい期限: ${until.ja}`, en: `Extended until: ${until.en}` },
    changed: { subject: ['Buspilotの担当者が編集できる期間が変わりました', 'New end date for the Buspilot team’s editing'], ja: `新しい期限: ${until.ja}`, en: `New end: ${until.en}` },
    ended: { subject: ['Buspilotの担当者は編集できなくなりました', 'The Buspilot team can no longer edit'], ja: `終えた日時: ${ended.ja}`, en: `Ended: ${ended.en}` },
    expired: { subject: ['Buspilotの担当者が編集できる期間が終わりました', 'The Buspilot team can no longer edit'], ja: `終わった日時: ${until.ja}`, en: `Ended: ${until.en}` },
  }[m.kind];

  const open = m.kind === 'started' || m.kind === 'extended' || m.kind === 'changed';
  const page = { ja: `Buspilot Officeの「サポート」の画面${office ? `（${office}）` : ''}`, en: `the Support page in Buspilot Office${office ? ` (${office})` : ''}` };
  const body = open
    ? {
      ja: [
        '担当者ができること: 路線・停留所・時刻表・車両・運行・お知らせなどの設定',
        '担当者ができないこと: スタッフの招待や削除、スタッフの一覧を見ること、プランやご利用台数の変更、車両の休止の設定、乗務、事業者の削除',
        '',
        `期限の前でも、${page.ja}で「今すぐ終える」を押すと終えられます。`,
        '担当者が変更した内容も、同じ画面で確認できます。',
      ],
      en: [
        'The team can: set up routes, stops, timetables, vehicles, trips, news and more.',
        'The team can’t: invite or remove staff, see the staff list, change your plan or bus count, set vehicle pauses, drive, or delete the operator.',
        '',
        `You can end this at any time: press “End now” on ${page.en}.`,
        'The same page shows everything the team has changed.',
      ],
    }
    : {
      ja: [
        '担当者が設定した内容は、そのまま残ります。',
        `担当者が変更した内容は、${page.ja}で確認できます。`,
        'また任せたいときも、同じ画面から任せられます。',
      ],
      en: [
        'What the team set up stays as it is.',
        `You can see everything the team changed on ${page.en}.`,
        'If you would like their help again, you can let them edit on the same page.',
      ],
    };

  const text = [
    said[0], head.ja, '', ...body.ja,
    '', '----', '',
    said[1], head.en, '', ...body.en,
    '', '--',
    `このメールは、${ja ? `「${ja}」` : '事業者'}のオーナー全員（このメールは${m.email}宛て）に自動送信しています。このメールは送信専用です。`,
    `Buspilot sent this email automatically to every owner${of.en} (this one to ${m.email}). This address does not receive replies.`,
    'バスパイロット · Buspilot · https://buspilot.org',
  ].join('\n');
  return { subject: `${head.subject[0] ?? ''} / ${head.subject[1] ?? ''}${en ? `: ${en}` : ''}`, text };
}
