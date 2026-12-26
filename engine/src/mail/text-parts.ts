/** Shared by the texts of the emails to owners (support-text.ts, api-key-text.ts, timetable-end-text.ts). */
import type { I18nText } from '../alerts/types.ts';

/** One line, without control characters. */
export function clean(s: string | undefined): string | undefined {
  // eslint-disable-next-line no-control-regex
  return s?.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim() || undefined;
}

/** e.g. 2026年12月30日(水) 17:28（日本標準時） / Wednesday 30 December 2026, 17:28 (Japan Standard Time). */
export function when(date: Date, timezone: string): { ja: string; en: string } {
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
  if (Number.isNaN(date.getTime())) return { ja: '不明', en: 'unknown' }; // a text that throws would lose the mail
  try {
    return format(timezone);
  } catch {
    return format('UTC'); // a zone this runtime does not know
  }
}

/** A date without a time, e.g. 2027年3月31日(水) / Wednesday 31 March 2027. Takes YYYY-MM-DD. */
export function calendarDay(date: string): { ja: string; en: string } {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return { ja: '不明', en: 'unknown' }; // a text that throws would lose the mail
  const part = (locale: string, options: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...options }).format(d);
  const day: Intl.DateTimeFormatOptions = { year: 'numeric', month: 'long', day: 'numeric' };
  return { ja: part('ja-JP', { ...day, weekday: 'short' }), en: `${part('en-GB', { weekday: 'long' })} ${part('en-GB', day)}` };
}

/** The name of an operator (or route) for each half of the mail: its own language first, else any. */
export function operatorNames(name: I18nText): { ja: string | undefined; en: string | undefined } {
  const names = name as Record<string, string | undefined>;
  const anyName = clean(names.ja) ?? clean(names.en) ?? clean(Object.values(names).find((n) => clean(n)));
  return { ja: clean(names.ja) ?? anyName, en: clean(names.en) ?? anyName };
}

/** The last lines: who gets this mail and that nobody reads replies. */
export function footer(name: { ja: string | undefined; en: string | undefined }, email: string): string[] {
  return [
    '', '--',
    `このメールは、${name.ja ? `「${name.ja}」` : '事業者'}のオーナー全員（このメールは${email}宛て）に自動送信しています。このメールは送信専用です。`,
    `Buspilot sent this email automatically to every owner${name.en ? ` of ${name.en}` : ''} (this one to ${email}). This address does not receive replies.`,
    'バスパイロット · Buspilot · https://buspilot.org',
  ];
}
