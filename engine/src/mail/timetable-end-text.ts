/**
 * The text of the emails about timetables that end soon (server#521): plain
 * text, Japanese first, then English, like support-text.ts. In Japanese the
 * names stay "Buspilot" and "Buspilot Office", without spaces around them
 * (server#352).
 */
import { calendarDay, footer, operatorNames } from './text-parts.ts';
import type { TimetableEndMail } from './types.ts';

type TextInput = Omit<TimetableEndMail, 'id' | 'kind' | 'attempts'>;

export function timetableEndMailText(m: TextInput, officeUrl: string | null): { subject: string; text: string } {
  const { ja, en } = operatorNames(m.operatorName);
  const url = officeUrl?.replace(/\/+$/, '');
  const office = { ja: `Buspilot Office${url ? `（${url}）` : ''}`, en: `Buspilot Office${url ? ` (${url})` : ''}` };
  const ends = m.ends.map((e) => {
    const route = operatorNames(e.route);
    const day = calendarDay(e.lastDay);
    return {
      ja: `- ${route.ja ?? '名前のない路線'}: ${day.ja}${e.whole ? '' : '（一部の便）'}`,
      en: `- ${route.en ?? 'Route without a name'}: ${day.en}${e.whole ? '' : ' (some trips)'}`,
    };
  });
  const text = [
    `${ja ? `「${ja}」の` : ''}時刻表が、まもなく終わります。最後に走る日は次のとおりです。`,
    '', ...ends.map((e) => e.ja), '',
    'そのあとは、これらの便は走りません。利用者のアプリにも表示されなくなります。',
    '',
    `続けて走るときは、${office.ja}を開いてください。「今日の運行」のページから、時刻表を延長できます。時刻が変わるときは、「時刻表」のページで次の時刻表を用意してください。`,
    'このまま終わる予定のときは、何もする必要はありません。',
    '', '----', '',
    `The timetable${en ? ` of ${en}` : ''} ends soon. These are the last days with buses:`,
    '', ...ends.map((e) => e.en), '',
    'After that these trips no longer run, and riders no longer see them in the app.',
    '',
    `If the buses go on, open ${office.en}. You can extend the timetable on the Today page. If the times change, prepare the next timetable on the Schedule page.`,
    'If it is meant to end, there is nothing to do.',
    ...footer({ ja, en }, m.email),
  ].join('\n');
  return { subject: `時刻表がまもなく終わります / A timetable ends soon${en ? `: ${en}` : ''}`, text };
}
