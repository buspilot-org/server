/** Publishers' notices from their alerts files (server#91): what is shown, to whom, and until when. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import type { Notice, NoticeTimetable } from '../../src/publisher-rt/notices.ts';
import { MAX_ALERTS, MAX_BODY, MAX_NAMED, MAX_NOTICES, MAX_STOPS, MAX_TITLE, activeKey, noticesAtStop, noticesOnRoute, plainText, readNotices, safeLink } from '../../src/publisher-rt/notices.ts';
import { readFeed } from '../../src/publisher-rt/read.ts';
import { rtFile } from '../publisher-feed.ts';

const KEY = '9070001002328-x';
const ref = (id: string): string => `${KEY}:${encodeURIComponent(id)}`;
const now = Date.parse('2026-12-25T15:00:00+09:00');
const s = (at: string): number => Date.parse(`${at}+09:00`) / 1000;
const DAY = 86_400;

/** Routes R1 (trips T1, T2; stops S1, S2) and R2 (trip T3; stops S2, S3). */
const timetable: NoticeTimetable = {
  trip: (_, id) => ({ T1: 'R1', T2: 'R1', T3: 'R2' })[id] ? { ref: ref(id), pattern: { routeId: ref(id === 'T3' ? 'R2' : 'R1') } } : undefined,
  hasRoute: (_, id) => id === 'R1' || id === 'R2',
  routesAt: (_, id) => (({ S1: ['R1'], S2: ['R1', 'R2'], S3: ['R2'] })[id] ?? []).map(ref),
  tripCount: (_, id) => ({ R1: 2, R2: 1 })[id] ?? 0,
};
const ja = (text: string) => ({ translation: [{ text, language: 'ja' }] });
const alert = (o: Record<string, unknown>) => ({
  activePeriod: [{ start: now / 1000 - DAY, end: now / 1000 + DAY }], informedEntity: [{ routeId: 'R1' }], headerText: ja('お知らせ'), descriptionText: ja('止まりません'), ...o,
});
const read = (...alerts: Record<string, unknown>[]): Notice[] => readNotices(KEY, readFeed(rtFile(new Date(now), alerts.map((a, i) => ({ id: `A${String(i)}`, alert: alert(a) })))), timetable);
const onRoute = (n: Notice[], route = 'R1', at = now) => noticesOnRoute(n, ref(route), at, () => timetable.tripCount(KEY, route));
const atStop = (n: Notice[], stop: string, at = now) => noticesAtStop(n, ref(stop), timetable.routesAt(KEY, stop), at);

describe('publishers\' notices: whom they are about', () => {
  it('a route, on its route and at its stops', () => {
    const n = read({});
    assert.equal(onRoute(n).length, 1);
    assert.equal(onRoute(n)[0]?.tripIds, undefined);
    assert.deepEqual(onRoute(n, 'R2'), []);
    assert.deepEqual(atStop(n, 'S2')[0]?.routeIds, [ref('R1')]);
    assert.deepEqual(atStop(n, 'S3'), []);
  });

  it('single trips: named while it is not all of the route', () => {
    assert.deepEqual(onRoute(read({ informedEntity: [{ trip: { tripId: 'T1' } }] }))[0]?.tripIds, [ref('T1')]);
    const all = onRoute(read({ informedEntity: [{ trip: { tripId: 'T1' } }] }, { informedEntity: [{ trip: { tripId: 'T2' } }] }));
    assert.equal(all.length, 1, 'the same text once');
    assert.equal(all[0]?.tripIds, undefined, 'all trips: the route');
  });

  it('a stop: only there, and on the routes that serve it', () => {
    const n = read({ informedEntity: [{ stopId: 'S1' }] });
    assert.equal(onRoute(n).length, 1);
    assert.deepEqual(onRoute(n, 'R2'), []);
    assert.equal(atStop(n, 'S1').length, 1);
    assert.deepEqual(atStop(n, 'S2'), []);
  });

  it('the whole operator', () => {
    const n = read({ informedEntity: [{ agencyId: '1' }] });
    assert.equal(onRoute(n).length + onRoute(n, 'R2').length, 2);
    assert.deepEqual(atStop(n, 'S2')[0]?.routeIds, [ref('R1'), ref('R2')]);
  });

  it('nobody, when the timetable does not have what it names, or it names nothing', () => {
    const old = [{ agencyId: '1', routeId: 'OLD' }, { agencyId: '1', trip: { tripId: 'OLD' } }, { agencyId: '1', stopId: 'OLD' }];
    assert.deepEqual(read({ informedEntity: old }, { informedEntity: [] }), []);
    assert.deepEqual(read({ informedEntity: [{ agencyId: '1', trip: { startDate: '20261225' } }] }), [], 'a trip it does not name');
    assert.deepEqual(read({ informedEntity: [{ trip: { routeId: 'R1', startTime: '08:00:00' } }, { stopId: 'S1', trip: { startTime: '08:00:00' } }] }), [], 'one bus, but not which');
    assert.equal(onRoute(read({ informedEntity: [{ trip: { routeId: 'R1' } }] })).length, 1);
  });

  it('buses only: a notice for all trains is not for these riders', () => {
    assert.deepEqual(read({ informedEntity: [{ agencyId: '1', routeType: 1 }] }), []);
    assert.equal(onRoute(read({ informedEntity: [{ routeType: 3 }] })).length, 1);
    for (const routeType of [11, 200, 702, 800]) assert.equal(onRoute(read({ informedEntity: [{ routeType }] })).length, 1);
  });

  it('at a stop only the routes the viewer may see', () => {
    const n = read({ informedEntity: [{ stopId: 'S2' }] });
    assert.deepEqual(noticesAtStop(n, ref('S2'), [ref('R2')], now)[0]?.routeIds, [ref('R2')]);
    assert.deepEqual(noticesAtStop(n, ref('S2'), [], now), []);
  });
});

describe('publishers\' notices: when', () => {
  const at = (...activePeriod: Record<string, number>[]) => onRoute(read({ activePeriod }));
  const t = now / 1000;
  it('only within a period, and up to a year', () => {
    assert.equal(at({ start: t - DAY, end: t + 180 * DAY }).length, 1);
    assert.equal(at({ end: t + DAY }).length, 1, 'no start: since ever');
    assert.deepEqual(at({ start: t - 2 * DAY, end: t - DAY }), [], 'over');
    assert.deepEqual(at({ start: t + DAY, end: t + 2 * DAY }), [], 'not yet');
    assert.deepEqual(at({ start: t - 300 * DAY, end: t + 100 * DAY }), [], 'more than a year');
    assert.deepEqual(at({ start: t - DAY }), [], 'no end');
    assert.deepEqual(at({ start: t - DAY, end: 0 }), [], 'no end, written as 0');
    assert.deepEqual(at(), [], 'no period');
  });

  it('any of several periods counts, and equal texts join while they do', () => {
    const n = read(
      { activePeriod: [{ start: t - 9 * DAY, end: t - 8 * DAY }, { start: t - 10, end: t + 10 }], informedEntity: [{ trip: { tripId: 'T1' } }] },
      { activePeriod: [{ start: t + 5, end: t + 60 }], informedEntity: [{ routeId: 'R1' }] },
    );
    assert.equal(n.length, 1);
    assert.deepEqual([onRoute(n)[0]?.tripIds, onRoute(n)[0]?.endsAt], [[ref('T1')], new Date(now + 10_000).toISOString()]);
    assert.equal(onRoute(n, 'R1', now + 6000)[0]?.tripIds, undefined);
    assert.deepEqual(onRoute(n, 'R1', now + 60_000), []);
    assert.equal(new Set([now, now + 6000, now + 20_000, now + 60_000].map((x) => activeKey(n, x))).size, 4);
  });
});

describe('publishers\' notices: text from outside', () => {
  it('is plain text', () => {
    assert.equal(plainText('<b>運休</b><br/>1月<script>alert(1)</script>', 100), '運休\n1月alert(1)');
    assert.equal(plainText('<<b>script>x', 100), 'x', 'also when taking out one makes another');
    assert.equal(plainText('A\u202Eevil\u202C\u200B\u0000\u0007B', 100), 'AevilB');
    assert.equal(plainText('<<<<<<b>b>b>b>b>img src=x onerror=alert(1)>hi', 100), '＜img src=x onerror=alert(1)>hi', 'nested deeper than it looks');
    assert.equal(plainText('運休<img src=x onerror=alert(1) ', 100), '運休', 'never closed');
    assert.equal(plainText('運休<br', 100), '運休');
    assert.equal(plainText('続く <a href="https://x', 100), '続く');
    assert.equal(plainText('x<!-- c -->y<!-- d', 100), 'xy');
    assert.equal(plainText('注意<!-->本文<!--->です', 100), '注意本文です');
    assert.equal(plainText('A<B の区間', 100), 'A＜B の区間');
    assert.equal(plainText('<img/src=x onerror=alert(1)//', 100), '＜img/src=x onerror=alert(1)//');
    assert.equal(plainText('<<!x', 100), '<＜!x');
    assert.equal(plainText(' a \r\n\r\n\r\n\r\n  b\t c ', 100), 'a\n\nb c');
    assert.equal(plainText('a\r\nb', 100, true), 'a b');
    assert.equal(plainText('5 < 6 と ＜重要＞', 100), '5 < 6 と ＜重要＞');
  });

  it('is cut to a length, never inside a character, and quickly', () => {
    const n = read({ headerText: ja('😀'.repeat(500)), descriptionText: ja('あ'.repeat(500_000)) });
    const [v] = onRoute(n);
    assert.equal(v?.title.ja, `${'😀'.repeat(MAX_TITLE - 1)}…`);
    assert.equal(Array.from(v.body.ja ?? '').length, MAX_BODY);
    const from = performance.now();
    for (const s of ['<a', '<!--', '<a b=', '<br ', '<a ']) plainText(s.repeat(2_000_000), MAX_BODY);
    const wide = ja('\u3000'.repeat(957));
    read(...Array.from({ length: 1750 }, () => ({ headerText: wide })), { headerText: { translation: Array.from({ length: 1750 }, () => wide.translation[0]) } });
    assert.ok(performance.now() - from < 1000);
    assert.equal(plainText(' 運休 \n\u3000\n\u3000本日', 100, true), '運休 本日');
  });

  it('looks up no more than a limit, and each id once', () => {
    const asked = { stops: 0, trips: 0 };
    const counting: NoticeTimetable = {
      ...timetable,
      trip: (k, id) => { asked.trips++; return timetable.trip(k, id); },
      routesAt: () => { asked.stops++; return Array.from({ length: 5 }, (_, i) => ref(`R${String(i)}`)); },
    };
    const look = (...informedEntity: Record<string, unknown>[]) => {
      asked.stops = 0; asked.trips = 0;
      return readNotices(KEY, readFeed(rtFile(new Date(now), [{ id: 'A', alert: alert({ informedEntity }) }])), counting);
    };
    const times = (n: number, f: (i: number) => Record<string, unknown>) => Array.from({ length: n }, (_, i) => f(i));
    look(...times(5000, () => ({ stopId: 'S2' })), ...times(5000, () => ({ trip: { tripId: 'T1' } })));
    assert.deepEqual(asked, { stops: 1, trips: 0 }, 'the stop alone used up the limit');
    look(...times(3000, (i) => ({ stopId: `S${String(i)}` })));
    assert.equal(asked.stops, MAX_STOPS);
    look(...times(50, () => ({ trip: { tripId: 'T1' } })));
    assert.equal(asked.trips, 1);
    look(...times(MAX_NAMED + 500, (i) => ({ trip: { tripId: `X${String(i)}` } })));
    assert.equal(asked.trips, MAX_NAMED);
    assert.equal(read(...times(MAX_ALERTS + 5, (i) => ({ descriptionText: ja(String(i)) }))).length, MAX_ALERTS);
  });

  it('in Japanese and English only, without readings; no language is Japanese', () => {
    const headerText = { translation: [{ text: 'よみ', language: 'ja-Hrkt' }, { text: '題' }, { text: 'Title', language: 'en-US' }, { text: '제목', language: 'ko' }, { text: '題2', language: 'ja' }] };
    assert.deepEqual(onRoute(read({ headerText }))[0]?.title, { ja: '題', en: 'Title' });
    const late = { translation: [...Array.from({ length: 2 }, () => ({ text: '<b></b>', language: 'ja' })), { text: '題', language: 'ja' }] };
    assert.deepEqual(onRoute(read({ headerText: late }))[0]?.title, {}, 'two tries, no more');
    assert.deepEqual(read({ headerText: ja('<b></b>'), descriptionText: ja(' ') }), [], 'nothing to say');
  });

  it('links only to https pages of the internet', () => {
    assert.equal(safeLink('https://www.nagai-unyu.net/'), 'https://www.nagai-unyu.net/');
    assert.match(safeLink('https://バス.jp/x'), /^https:\/\/xn--/);
    for (const bad of ['http://a.jp/', 'javascript:alert(1)', 'https://user:pw@a.jp/', 'https://a.jp:8443/', 'https://127.0.0.1/', 'https://[::1]/', 'https://localhost/', 'https://printer.local/', 'tel:0591234567', 'x', `https://a.jp/${'x'.repeat(600)}`]) {
      assert.equal(safeLink(bad), '', bad);
    }
    assert.deepEqual(onRoute(read({ url: ja('javascript:alert(1)') }))[0]?.url, {});
  });

  it('at most ten on one route, the one ending first at the top; the same id for two texts does not hide one', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ descriptionText: ja(String(i)), activePeriod: [{ end: now / 1000 + (30 - i) * DAY }] }));
    const shown = onRoute(read(...many));
    assert.equal(shown.length, MAX_NOTICES);
    assert.equal(shown[0]?.body.ja, '29');
    const twice = readFeed(rtFile(new Date(now), [{ id: 'A', alert: alert({}) }, { id: 'A', alert: alert({ descriptionText: ja('他') }) }]));
    const ids = readNotices(KEY, twice, timetable).map((n) => n.id);
    assert.equal(new Set(ids).size, 2);
    assert.notEqual(read({ descriptionText: ja('他') })[0]?.id, ids[0]);
  });

  it('keeps its id when the publisher changes the text', () => {
    assert.equal(read({})[0]?.id, read({ descriptionText: ja('変更') })[0]?.id);
  });
});

describe('publishers\' notices: recorded files (2026-12-25)', () => {
  const recorded = (name: string): Notice[] => readNotices(KEY, readFeed(readFileSync(new URL(`../fixtures/publisher-rt/${name}.alerts.pb`, import.meta.url))), {
    trip: (_, id) => ({ ref: ref(id), pattern: { routeId: ref('R') } }), hasRoute: () => true, routesAt: () => [], tripCount: () => 99,
  });
  const at = Date.parse('2026-12-25T15:30:00+09:00');

  it('Nagai: one message for many trips, and not the festival of October', () => {
    const n = recorded('nagai');
    assert.equal(n.length, 2);
    const [v, ...more] = noticesOnRoute(n, ref('R'), at, () => 99);
    assert.deepEqual(more, []);
    assert.equal(v?.title.ja, '迂回運行');
    assert.equal(v.tripIds?.length, 3);
    assert.deepEqual(v.url, { ja: 'https://www.nagai-unyu.net/' });
    assert.equal(noticesOnRoute(n, ref('R'), s('2026-10-03T12:00:00') * 1000, () => 99).length, 2);
  });

  it('Mie: by route; Chita: the New Year break of the whole operator', () => {
    assert.equal(noticesOnRoute(recorded('mie-chusei'), ref('2_303_20261222'), at, () => 1)[0]?.title.ja, '「臨時鴉野」廃止、「鴉野」移動につきまして');
    const [chita] = noticesOnRoute(recorded('chita'), ref('anything'), at, () => 1);
    assert.match(chita?.body.ja ?? '', /全便運休となります。知多バスは休日ダイヤで運行します。\nなお、/);
  });

  it('Kumamoto: the detour while it lasts, never the two-year advertisement for card payment', () => {
    const n = recorded('kuma');
    const titles = (route: string, when: number) => noticesOnRoute(n, ref(route), when, () => 1).map((v) => v.title.ja);
    assert.deepEqual(titles('1_1515_2_20261202', at), ['迂回運行のお知らせ']);
    assert.deepEqual(titles('other', at), []);
    assert.deepEqual(titles('1_1515_2_20261202', s('2026-12-25T19:26:00') * 1000), []);
  });
});
