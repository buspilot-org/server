/** When publishers are asked for live data (server#47): only while somebody wants it, never too often. */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import type { Fetched, Validators } from '../../src/publisher-rt/fetch.ts';
import { NOTICE_INTERVAL_S, PublisherLive, WATCH_S } from '../../src/publisher-rt/poller.ts';
import { PublisherTimetable } from '../../src/publisher-rt/timetable.ts';
import { FEED_KEY, ROUTE, extras, rtFile, spec } from '../publisher-feed.ts';
import { writeMergedFeeds } from '../timetable-file.ts';

const TU = 'https://rt.example/tu.pb';
const VP = 'https://rt.example/vp.pb';

describe('asking publishers for live data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'publisher-poll-'));
  let db: DatabaseSync;
  let db0: DatabaseSync;
  let now = new Date(0);
  let asked: { url: string; at: number; validators: Validators }[] = [];
  let changed: string[] = [];
  let waiting: string[] = [];
  let logged: string[] = [];
  let answer: (url: string) => Fetched | Promise<Fetched> = () => ({ kind: 'unchanged' });

  before(() => {
    const path = join(dir, 't.sqlite');
    writeMergedFeeds(path, [{ ...spec, realtime: { trip_update_url: TU, vehicle_position_url: VP } }], extras);
    db = new DatabaseSync(path, { readOnly: true });
  });
  after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const good = (url: string): Fetched => ({
    kind: 'body', validators: { etag: `"${String(now.getTime())}"` },
    body: rtFile(now, url === TU ? [{ tripUpdate: { trip: { tripId: 'T1' }, stopTimeUpdate: [{ stopSequence: 10, arrival: { delay: 90 } }] } }]
      : [{ vehicle: { trip: { tripId: 'T1' }, position: { latitude: 36.71, longitude: 137.21 }, timestamp: Math.floor(now.getTime() / 1000) } }]),
  });
  beforeEach(() => {
    now = new Date('2026-12-25T08:12:00+09:00');
    asked = []; changed = []; waiting = []; logged = [];
    answer = good;
  });
  const live = (feeds: 'all' | ReadonlySet<string> = 'all') => {
    const log = (m: string): void => { logged.push(m); };
    return new PublisherLive({
      timetable: new PublisherTimetable(() => db), feeds, clock: { now: () => now }, staleAfterS: 180, log: { debug: log, info: log, warn: log, error: log },
      fetch: (url, validators) => { asked.push({ url, at: now.getTime(), validators }); return Promise.resolve(answer(url)); },
      onChange: (r) => { changed.push(...r); }, waiting: () => waiting,
    });
  };
  /** Lets time pass in ticks of 5 s; `each` runs before every tick. */
  const run = async (p: PublisherLive, seconds: number, each: () => void = () => undefined): Promise<void> => {
    for (let s = 0; s < seconds; s += 5) {
      now = new Date(now.getTime() + 5000);
      each();
      p.tick();
      await p.idle();
    }
  };

  it('asks nobody while nobody looks, and asks for both files once a route is looked at', async () => {
    const p = live();
    await run(p, 600);
    assert.equal(asked.length, 0);
    assert.deepEqual(p.ofRoute(ROUTE), [], 'nothing yet');
    p.tick();
    await p.idle();
    assert.deepEqual(asked.map((a) => a.url), [TU, VP]);
    assert.deepEqual([...new Set(changed)], [ROUTE], 'whoever looks is told');
    const [t] = p.ofRoute(ROUTE);
    assert.equal(t?.stops[2]?.arrivalDelayS, 90);
    assert.ok(t.position);
    assert.equal(p.atStop(`${FEED_KEY}:S3`).length, 1);
    assert.equal(p.run(`${FEED_KEY}:T1@2026-12-25`)?.ref, `${FEED_KEY}:T1`);
  });

  it('never asks for a feed that is not switched on, an unknown one, or an Office route', async () => {
    const p = live(new Set(['9000020281000-other']));
    p.ofRoute(ROUTE);
    p.ofRoute('00000000-0000-4000-8000-000000000001');
    waiting = [FEED_KEY, 'nonsense'];
    await run(p, 60);
    waiting = [];
    const all = live();
    all.ofRoute('9000020281000-unknown:R1');
    await run(all, 60);
    assert.equal(asked.length, 0);
  });

  it('asks every 30 s with what it knows of the last file, and stops when the last viewer is gone', async () => {
    const p = live();
    const start = now.getTime();
    p.ofRoute(ROUTE);
    await run(p, 900);
    const tu = asked.filter((a) => a.url === TU);
    assert.ok(tu.every((a, i) => i === 0 || a.at - (tu[i - 1]?.at ?? 0) === 30_000));
    assert.ok(tu[1]?.validators.etag, 'asks for changes only');
    assert.ok(tu.length > 1 && (tu[tu.length - 1]?.at ?? 0) - start <= WATCH_S * 1000, 'ends with the interest');
    assert.deepEqual(p.state, [], 'what was read is dropped');
  });

  it('keeps asking for an open view, although an unchanged file wakes nobody', async () => {
    const p = live();
    p.ofRoute(ROUTE);
    p.tick();
    await p.idle();
    answer = () => ({ kind: 'unchanged' });
    // As an open stream: it builds its view again only when it is told of a change.
    changed = [];
    await run(p, 1800, () => {
      if (changed.length > 0) p.ofRoute(ROUTE);
      changed = [];
    });
    assert.ok(now.getTime() - (asked[asked.length - 1]?.at ?? 0) <= 35_000);
  });

  it('asks while an alert may be due', async () => {
    const p = live();
    waiting = [FEED_KEY];
    await run(p, 120);
    assert.ok(asked.length >= 6);
    waiting = [];
    asked = [];
    await run(p, 300);
    assert.ok(asked.length <= 4);
  });

  it('waits longer after each failure, respects Retry-After, and says it once', async () => {
    const p = live();
    answer = () => ({ kind: 'failed', reason: 'HTTP 503' });
    await run(p, 3600, () => { p.ofRoute(ROUTE); });
    const tu = asked.filter((a) => a.url === TU).map((a) => a.at);
    const gaps = tu.slice(1).map((t, i) => (t - (tu[i] ?? 0)) / 1000);
    assert.deepEqual(gaps, [30, 60, 120, 240, 480, 900, 900]);
    assert.equal(logged.length, 2, 'one line per file');
    answer = good;
    await run(p, 900, () => { p.ofRoute(ROUTE); });
    assert.equal(p.ofRoute(ROUTE).length, 1);
    assert.equal(logged.filter((l) => l.includes('is back')).length, 2);

    const q = live();
    asked = [];
    answer = () => ({ kind: 'failed', reason: 'HTTP 429', retryAfterS: 600 });
    await run(q, 700, () => { q.ofRoute(ROUTE); });
    assert.equal(asked.filter((a) => a.url === TU).length, 2);
  });

  it('a broken file does not slow down the other', async () => {
    const p = live();
    answer = (url) => (url === VP ? { kind: 'failed', reason: 'HTTP 404' } : good(url));
    let shown = 0;
    p.ofRoute(ROUTE);
    await run(p, 1800, () => { shown += p.ofRoute(ROUTE).length; });
    assert.equal(shown, 359, 'every tick but the first');
    assert.ok(asked.filter((a) => a.url === VP).length <= 7);
  });

  it('does not forget how long to wait when nobody looks for a while', async () => {
    const p = live();
    answer = () => ({ kind: 'failed', reason: 'HTTP 429', retryAfterS: 3600 });
    let n = 0;
    await run(p, 3500, () => { if (n++ % 48 === 0) p.ofRoute(ROUTE); });
    assert.equal(asked.filter((a) => a.url === TU).length, 1);
  });

  it('shows the timetable again, and says so, when a feed goes silent or repeats an old file', async () => {
    for (const silent of [(): Fetched => ({ kind: 'failed', reason: 'timeout' }), (): Fetched => ({ kind: 'unchanged' })]) {
      now = new Date('2026-12-25T08:12:00+09:00');
      answer = good;
      const p = live();
      p.ofRoute(ROUTE);
      p.tick();
      await p.idle();
      assert.equal(p.ofRoute(ROUTE).length, 1);
      answer = silent;
      await run(p, 170, () => { p.ofRoute(ROUTE); });
      assert.equal(p.ofRoute(ROUTE).length, 1);
      changed = [];
      await run(p, 20, () => { p.ofRoute(ROUTE); });
      assert.deepEqual(p.ofRoute(ROUTE), []);
      assert.deepEqual(changed, [ROUTE], 'told once');
    }
  });

  it('keeps the bus on the map, but not old delays, when only the predictions fall silent', async () => {
    const p = live();
    p.ofRoute(ROUTE);
    p.tick();
    await p.idle();
    answer = (url) => (url === TU ? { kind: 'unchanged' } : good(url));
    await run(p, 200, () => { p.ofRoute(ROUTE); });
    const [t] = p.ofRoute(ROUTE);
    assert.ok(t?.position);
    assert.equal(t.predicted, false);
    assert.equal(t.stops[2]?.arrivalDelayS, null);
  });

  it('keeps the last good data for a while when a file is broken', async () => {
    const p = live();
    p.ofRoute(ROUTE);
    p.tick();
    await p.idle();
    answer = () => ({ kind: 'body', body: Buffer.from('<html>maintenance</html>'), validators: {} });
    await run(p, 60, () => { p.ofRoute(ROUTE); });
    assert.equal(p.ofRoute(ROUTE).length, 1);
    assert.ok(p.metrics.failures > 0);
  });

  it('does not use a file whose clock is ahead, and says so', async () => {
    const p = live();
    answer = (url) => (url === TU ? { kind: 'body', validators: {}, body: rtFile(new Date(now.getTime() + 9 * 3600_000), [{ tripUpdate: { trip: { tripId: 'T1' }, delay: 60 } }]) } : { kind: 'unchanged' });
    p.ofRoute(ROUTE);
    assert.equal(p.awaits(FEED_KEY), true);
    p.tick();
    await p.idle();
    assert.deepEqual(p.ofRoute(ROUTE), []);
    assert.equal(p.speaks(FEED_KEY), false);
    assert.equal(p.awaits(FEED_KEY), false, 'an answer, if no use');
    assert.equal(logged.length, 1);
    answer = good;
    await run(p, 60, () => { p.ofRoute(ROUTE); });
    assert.equal(p.speaks(FEED_KEY), true);
  });

  it('has not answered while the second file of a round is still on its way', async () => {
    let release: () => void = () => undefined;
    answer = (url) => (url === TU ? good(url) : new Promise((resolve) => { release = () => { resolve(good(url)); }; }));
    waiting = [FEED_KEY];
    const p = live();
    const known = () => [p.awaits(FEED_KEY), p.speaks(FEED_KEY), p.run(`${FEED_KEY}:T1@2026-12-25`) !== undefined];
    p.tick();
    await new Promise(setImmediate);
    assert.equal(asked.length, 2, 'the first file is read, the second asked for');
    assert.deepEqual(known(), [true, false, false]);
    release();
    await p.idle();
    assert.deepEqual(known(), [false, true, true]);
  });

  describe('notices (server#91)', () => {
    const AL = 'https://rt.example/alerts.pb';
    let withAlerts: DatabaseSync;
    let text = '止まりません';
    let ends = 0;
    before(() => {
      const path = join(dir, 'alerts.sqlite');
      writeMergedFeeds(path, [{ ...spec, realtime: { trip_update_url: TU, vehicle_position_url: VP, alert_url: AL } }], extras);
      withAlerts = new DatabaseSync(path, { readOnly: true });
    });
    after(() => { withAlerts.close(); });
    beforeEach(() => {
      db0 = db;
      db = withAlerts;
      text = '止まりません';
      ends = now.getTime() / 1000 + 86_400;
      answer = (url) => (url === AL ? alerts() : good(url));
    });
    afterEach(() => { db = db0; });
    // A file with an old clock, as Nagai's: written months ago, still right.
    const alerts = (): Fetched => ({
      kind: 'body', validators: { etag: '"a"' }, body: rtFile(new Date('2026-10-02T18:42:00+09:00'), text === '' ? [] : [{
        id: 'A1', alert: { activePeriod: [{ start: 1, end: ends }, { start: ends - 2 * 86_400, end: ends }], informedEntity: [{ routeId: 'R1' }], descriptionText: { translation: [{ text, language: 'ja' }] } },
      }]),
    });
    const bodies = (p: PublisherLive) => p.noticesOfRoute(ROUTE).map((n) => n.body.ja);
    /** As an open stream: builds its view again when told of a change. */
    const stream = (p: PublisherLive) => {
      p.ofRoute(ROUTE);
      let seen = bodies(p);
      let told = 0;
      return { look: () => { if (changed.length > 0) { changed = []; told++; p.ofRoute(ROUTE); seen = bodies(p); } }, get seen() { return seen; }, get told() { return told; } };
    };
    const askedAlerts = () => asked.filter((a) => a.url === AL);

    it('are asked for every five minutes while a view is open, and tell it when they change or are taken back', async () => {
      const p = live();
      const view = stream(p);
      assert.deepEqual(view.seen, []);
      await run(p, 30, view.look);
      assert.deepEqual(view.seen, ['止まりません']);
      text = '変更';
      await run(p, 900, view.look);
      assert.deepEqual(view.seen, ['変更']);
      const at = askedAlerts().map((a) => a.at);
      assert.ok(at.slice(1).every((t, i) => t - (at[i] ?? 0) === NOTICE_INTERVAL_S * 1000));
      assert.equal(askedAlerts()[1]?.validators.etag, '"a"');
      text = '';
      await run(p, NOTICE_INTERVAL_S + 10, view.look);
      assert.deepEqual(view.seen, []);
    });

    it('end by themselves, also while the publisher repeats the file', async () => {
      ends = now.getTime() / 1000 + 60;
      const p = live();
      const view = stream(p);
      await run(p, 50, view.look);
      assert.equal(view.seen.length, 1);
      await run(p, 20, view.look);
      assert.deepEqual(view.seen, []);
    });

    it('are not asked for because an alert may be due', async () => {
      const p = live();
      waiting = [FEED_KEY];
      await run(p, 600);
      assert.ok(asked.length > 10);
      assert.equal(askedAlerts().length, 0);
    });

    it('are there at once for whoever looks again before they may be asked for again', async () => {
      const p = live();
      p.noticesOfRoute(ROUTE);
      await run(p, WATCH_S + 60);
      assert.deepEqual(p.state, [], 'nobody looks');
      assert.equal(askedAlerts().length, 1);
      assert.deepEqual(bodies(p), ['止まりません']);
      assert.equal(p.noticesAtStop(`${FEED_KEY}:S2`, [ROUTE]).length, 1);
      assert.equal(p.totals.notices, 1);
    });

    it('stay while the publisher does not answer, but not for ever; an unchanged file is an answer', async () => {
      const p = live();
      const view = stream(p);
      await run(p, 30, view.look);
      answer = (url) => (url === AL ? { kind: 'unchanged' } : good(url));
      await run(p, 2 * 3600, view.look);
      assert.equal(view.seen.length, 1);
      answer = (url) => (url === AL ? { kind: 'failed', reason: 'HTTP 500' } : good(url));
      await run(p, 3000, view.look);
      assert.equal(view.seen.length, 1);
      await run(p, 1200, view.look);
      assert.deepEqual(view.seen, []);
    });

    it('are looked up again in a new timetable file, without asking the publisher', async () => {
      const p = live();
      const view = stream(p);
      await run(p, 30, view.look);
      const [first] = askedAlerts();
      const path = join(dir, 'next.sqlite');
      writeMergedFeeds(path, [{ ...spec, route: { ...spec.route, gtfsId: 'R9' }, realtime: { trip_update_url: TU, vehicle_position_url: VP, alert_url: AL } }], extras);
      db = new DatabaseSync(path, { readOnly: true });
      await run(p, 10, view.look);
      assert.deepEqual(view.seen, [], 'the route is gone');
      db.close();
      db = withAlerts;
      await run(p, 10, view.look);
      assert.equal(view.seen.length, 1);
      assert.deepEqual(askedAlerts(), [first]);
    });

    /** The timetable file again, as another build, with this alerts address. */
    const rebuilt = (name: string, alert_url?: string): DatabaseSync => {
      const path = join(dir, `${name}.sqlite`);
      writeMergedFeeds(path, [{ ...spec, realtime: { trip_update_url: TU, vehicle_position_url: VP, ...(alert_url === undefined ? {} : { alert_url }) } }], extras);
      return new DatabaseSync(path, { readOnly: true });
    };

    it('stay when a new timetable file comes while the publisher asks to be left alone, and that is respected', async () => {
      const p = live();
      const view = stream(p);
      await run(p, 10, view.look);
      await run(p, WATCH_S + 10); // Nobody looks: the file is not kept.
      answer = (url) => (url === AL ? { kind: 'failed', reason: 'HTTP 429', retryAfterS: 7200 } : good(url));
      const again = stream(p);
      await run(p, NOTICE_INTERVAL_S, again.look);
      const before = askedAlerts().length;
      assert.equal(before, 2);
      db = rebuilt('limited', AL);
      await run(p, 600, again.look);
      assert.equal(again.seen.length, 1);
      assert.equal(askedAlerts().length, before);
      db.close();
    });

    it('a new address is asked for the whole file; without one the notices go', async () => {
      const p = live();
      const view = stream(p);
      await run(p, 30, view.look);
      const other = 'https://other.example/alerts.pb';
      text = '新しい';
      answer = (url) => (url === other ? alerts() : good(url));
      const moved = db = rebuilt('moved', other);
      await run(p, 10, view.look);
      assert.deepEqual(asked.filter((a) => a.url === other).map((a) => a.validators), [{}]);
      assert.deepEqual(view.seen, ['新しい']);
      db = rebuilt('none');
      await run(p, 10, view.look);
      assert.deepEqual(view.seen, []);
      moved.close();
      db.close();
    });

    it('a new address, or none, that comes while the old one is being asked counts all the same', async () => {
      const other = 'https://other.example/alerts.pb';
      for (const to of [other, undefined]) {
        asked = [];
        db = withAlerts;
        text = '古い';
        let release = (): void => undefined;
        answer = (url) => (url === AL ? new Promise((r) => { const a = alerts(); release = () => { r(a); }; }) : url === other ? alerts() : good(url));
        const p = live();
        const view = stream(p);
        p.tick();
        await new Promise(setImmediate);
        assert.equal(askedAlerts().length, 1);
        const swapped = db = rebuilt(to === undefined ? 'gone-meanwhile' : 'moved-meanwhile', to);
        text = '新しい';
        release();
        await p.idle();
        view.look();
        assert.deepEqual(view.seen, [], 'the old answer');
        await run(p, 10, view.look);
        assert.deepEqual(view.seen, to === undefined ? [] : ['新しい']);
        assert.deepEqual(asked.filter((a) => a.url === other).map((a) => a.validators), to === undefined ? [] : [{}]);
        p.close();
        swapped.close();
      }
    });

    it('a new address never gets the old validators, also when a live round ends before the next tick', async () => {
      const other = 'https://other.example/alerts.pb';
      const p = live();
      const view = stream(p);
      await run(p, 30, view.look);
      let release = (): void => undefined;
      answer = (url) => (url === TU ? new Promise((r) => { release = () => { r({ kind: 'unchanged' }); }; }) : url === other ? alerts() : good(url));
      p.ofRoute(ROUTE);
      now = new Date(now.getTime() + 60_000);
      p.tick(); // The live round is open, the notices are not due yet.
      await new Promise(setImmediate);
      const swapped = db = rebuilt('between-ticks', other);
      now = new Date(now.getTime() + NOTICE_INTERVAL_S * 1000);
      p.ofRoute(ROUTE);
      answer = (url) => (url === other ? alerts() : good(url));
      release();
      await p.idle();
      await run(p, 10, view.look);
      assert.deepEqual(asked.filter((a) => a.url === other).map((a) => a.validators), [{}]);
      swapped.close();
    });

    it('Retry-After holds for its host only, also when the address was away for a while', async () => {
      const p = live();
      const view = stream(p);
      const other = 'https://other.example/alerts.pb';
      answer = (url) => (url === AL ? { kind: 'failed', reason: 'HTTP 429', retryAfterS: 7200 } : url === other ? alerts() : good(url));
      await run(p, 10, view.look);
      const dbs = [db = rebuilt('away')];
      await run(p, 10, view.look);
      dbs.push(db = rebuilt('back', AL));
      await run(p, 600, view.look);
      assert.equal(askedAlerts().length, 1);
      dbs.push(db = rebuilt('same-host', 'https://rt.example/new.pb'));
      await run(p, 60, view.look);
      assert.equal(asked.filter((a) => a.url === 'https://rt.example/new.pb').length, 0);
      dbs.push(db = rebuilt('other-host', other));
      await run(p, 10, view.look);
      assert.deepEqual(view.seen, ['止まりません']);
      for (const d of dbs) d.close();
    });

    it('a server that says "unchanged" to a request for the whole file is not asked again and again', async () => {
      const p = live();
      const view = stream(p);
      await run(p, 10, view.look);
      await run(p, WATCH_S + 10); // Nobody looks: the file is not kept.
      answer = (url) => (url === AL ? { kind: 'unchanged' } : good(url));
      const again = stream(p);
      db = rebuilt('unchanged', AL);
      await run(p, NOTICE_INTERVAL_S - 20, again.look);
      assert.equal(askedAlerts().length, 2);
      assert.equal(again.seen.length, 1);
      db.close();
    });

    it('are asked for again after a new timetable file when nobody looked meanwhile', async () => {
      const p = live();
      p.noticesOfRoute(ROUTE);
      await run(p, WATCH_S + 10);
      const path = join(dir, 'later.sqlite');
      writeMergedFeeds(path, [{ ...spec, realtime: { trip_update_url: TU, vehicle_position_url: VP, alert_url: AL } }], extras);
      db = new DatabaseSync(path, { readOnly: true });
      p.noticesOfRoute(ROUTE);
      await run(p, 5);
      assert.equal(askedAlerts().length, 2);
      assert.deepEqual(askedAlerts()[1]?.validators, {}, 'the whole file');
      assert.equal(bodies(p).length, 1);
      db.close();
    });

    it('do not make an alert wait for live data that is not being asked for', async () => {
      const p = live();
      answer = (url) => (url === TU ? { kind: 'failed', reason: 'HTTP 429', retryAfterS: 3600 } : url === AL ? { kind: 'unchanged' } : good(url));
      p.ofRoute(ROUTE);
      await run(p, WATCH_S + 200);
      answer = (url) => (url === AL ? new Promise(() => undefined) : good(url));
      p.ofRoute(ROUTE);
      p.tick();
      await new Promise(setImmediate);
      assert.equal(askedAlerts().length, 2, 'under way');
      assert.equal(p.awaits(FEED_KEY), false);
    });

    it('never hold up live data: of the same feed or of another one', async () => {
      let release: () => void = () => undefined;
      answer = (url) => (url === AL ? new Promise((resolve) => { release = () => { resolve(alerts()); }; }) : good(url));
      const p = live();
      p.ofRoute(ROUTE);
      p.tick();
      await new Promise(setImmediate);
      await new Promise(setImmediate);
      assert.equal(p.ofRoute(ROUTE).length, 1, 'the bus is there');
      assert.equal(p.awaits(FEED_KEY), false);
      now = new Date(now.getTime() + 60_000);
      p.tick();
      await new Promise(setImmediate);
      await new Promise(setImmediate);
      assert.deepEqual(asked.filter((a) => a.at === now.getTime()).map((a) => a.url), [TU, VP], 'the host is asked for live data all the same');
      release();
      await p.idle();
      assert.equal(bodies(p).length, 1);
    });
  });

  it('slow alerts files: one at a time per host, two in all, and live data of every feed goes on', async () => {
    const path = join(dir, 'slow.sqlite');
    const keys = Array.from({ length: 5 }, (_, i) => `80000202820${String(10 + i)}-x`);
    const operator = (i: number): string => `00000000-0000-4000-8000-0000000001${String(10 + i)}`;
    // The first three alerts files share a host.
    writeMergedFeeds(path, keys.map((key, i) => ({
      ...spec, key, operatorId: operator(i), realtime: { trip_update_url: `https://live${String(i)}.example/${key}.pb`, alert_url: `https://${i < 3 ? 'one' : `a${String(i)}`}.example/${key}.pb` },
    })), { ...extras, operators: new Map(keys.map((_, i) => [operator(i), { slug: `o${String(i)}`, name: { ja: '町' }, defaultVisibility: 'public' as const }])) });
    db0 = db;
    db = new DatabaseSync(path, { readOnly: true });
    const release: (() => void)[] = [];
    answer = (url) => (url.includes('live') ? { kind: 'unchanged' } : new Promise((r) => { release.push(() => { r({ kind: 'unchanged' }); }); }));
    const p = live();
    const settle = async (): Promise<void> => { for (let i = 0; i < 10; i++) await new Promise(setImmediate); };
    for (const k of keys) p.ofRoute(`${k}:R1`);
    p.tick();
    await settle();
    const alertHosts = () => asked.filter((a) => !a.url.includes('live')).map((a) => new URL(a.url).hostname);
    assert.deepEqual(alertHosts(), ['one.example', 'a3.example']);
    assert.equal(asked.filter((a) => a.url.includes('live')).length, 5);
    now = new Date(now.getTime() + 60_000);
    p.tick();
    await settle();
    assert.equal(asked.filter((a) => a.url.includes('live')).length, 10);
    while (release.length > 0) {
      release.shift()?.();
      await settle();
    }
    assert.equal(alertHosts().length, 5);
    await p.idle();
    db.close();
    db = db0;
  });

  it('many feeds of one host all get their turn', async () => {
    const path = join(dir, 'many.sqlite');
    const keys = Array.from({ length: 12 }, (_, i) => `80000202820${String(10 + i)}-x`);
    const operator = (i: number): string => `00000000-0000-4000-8000-0000000001${String(10 + i)}`;
    writeMergedFeeds(path, keys.map((key, i) => ({
      ...spec, key, operatorId: operator(i), realtime: { trip_update_url: `https://rt.example/${key}.pb`, vehicle_position_url: '' },
    })), { ...extras, operators: new Map(keys.map((_, i) => [operator(i), { slug: `o${String(i)}`, name: { ja: '町' }, defaultVisibility: 'public' as const }])) });
    const many = new DatabaseSync(path, { readOnly: true });
    let open = 0;
    let most = 0;
    const quiet = (): void => undefined;
    const p = new PublisherLive({
      timetable: new PublisherTimetable(() => many), feeds: 'all', clock: { now: () => now }, staleAfterS: 180, onChange: () => undefined,
      log: { debug: quiet, info: quiet, warn: quiet, error: quiet },
      fetch: async (url, validators) => {
        asked.push({ url, at: now.getTime(), validators });
        most = Math.max(most, ++open);
        await new Promise((r) => { setImmediate(r); });
        open--;
        return { kind: 'unchanged' };
      },
    });
    await run(p, 600, () => { for (const k of keys) p.ofRoute(`${k}:R1`); });
    many.close();
    assert.deepEqual(keys.map((k) => asked.filter((a) => a.url.includes(k)).length), keys.map(() => 20));
    assert.equal(most, 1, 'one at a time on one host');
  });
});
