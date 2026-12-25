/**
 * Timetable alerts with a publisher's live data (server#47), with the real
 * poller, matcher and dispatcher together, on the ticks of main.ts: the feed
 * is asked only because an alert may be due, so what one decides changes
 * what the other knows.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runId } from '../../src/publisher-rt/match.ts';
import { PublisherLive } from '../../src/publisher-rt/poller.ts';
import type { FileTrip, PublisherTimetable } from '../../src/publisher-rt/timetable.ts';
import { rtFile } from '../publisher-feed.ts';
import type { Subscription } from '../../src/alerts/types.ts';
import { Scenario, subscription } from './harness.ts';
import { exampleRoute } from './routes.ts';
import { timetable } from './timetables.ts';

const FEED = 'feed-1';
const REF = `${FEED}:T0800`;
const at = (local: string): Date => new Date(`2026-12-02T${local}+09:00`);
type Entry = Record<string, unknown>;

const T = timetable();
const startOf = (tripId: string): number => Number(tripId.slice(1, 3)) * 3600 + Number(tripId.slice(3)) * 60;
const trip: FileTrip = {
  ref: REF, startTimeS: 8 * 3600, runs: (d) => d === '2026-12-02' || d === '2026-12-01',
  pattern: {
    id: 'P1', routeId: `${FEED}:R`,
    stops: T.patternStops.filter((x) => x.patternId === 'P1').sort((a, b) => a.sequence - b.sequence)
      .map((x) => ({ sequence: x.sequence, stopId: `${FEED}:S${String(x.sequence)}`, gtfsId: `S${String(x.sequence)}`, arrivalOffsetS: x.arrivalOffsetS, departureOffsetS: x.departureOffsetS })),
  },
};
const file = {
  feeds: () => new Map([[FEED, { key: FEED, timezone: 'Asia/Tokyo', tripUpdates: 'https://rt.example/tu', vehiclePositions: 'https://rt.example/vp', alerts: null, intervalS: 30 }]]),
  trip: (_feed: string, id: string) => (/^T\d{4}$/.test(id) ? { ...trip, ref: `${FEED}:${id}`, startTimeS: startOf(id) } : undefined),
} as unknown as PublisherTimetable;

const late = (delay: number, tripId = 'T0800'): Entry => ({ trip: { tripId }, stopTimeUpdate: [{ stopSequence: 2, arrival: { delay } }] });
const CANCELLED: Entry = { trip: { tripId: 'T0800', scheduleRelationship: 3 } };

interface Sim {
  /** Trip updates and vehicles the publisher gives at a time; null: it does not answer. */
  tu: (now: Date) => Entry[] | null;
  vp?: (now: Date) => Entry[];
  /** Its clock is ahead (s). */
  aheadS?: number;
  restartAt?: string;
  /** How long the vehicle file takes (s): the evaluations of that time run while it is asked. */
  vpTakesS?: number;
  /** Told of each request of the trip updates. */
  asked?: (now: Date) => void;
  /** The follows, else one of the stop. */
  follows?: Subscription[];
  /** Changes of the follows, by time; read again at once. */
  edits?: Record<string, (follows: Subscription[]) => Subscription[]>;
  /** Trips by start (`T0830`), else T0800 only. */
  trips?: string[];
  until?: string;
}

/** T0800, due at the followed stop at 08:05, "5 minutes before", from 07:30 to 08:40: `<time> <kind> <source>` of each alert. */
async function sim(o: Sim): Promise<string[]> {
  const s = await Scenario.create(exampleRoute([]), {}, { subscriptions: o.follows ?? [subscription('A', 2, { feedKey: FEED })] });
  const quiet = (): void => undefined;
  const held: { until: number; resolve: () => void }[] = [];
  const connect = (): PublisherLive => {
    const p = new PublisherLive({
      timetable: file, feeds: 'all', clock: s.clock, staleAfterS: 180, onChange: quiet, waiting: () => s.alerts.feedsWanted(),
      log: { debug: quiet, info: quiet, warn: quiet, error: (m: string) => { throw new Error(m); } },
      fetch: (url) => {
        const now = s.clock.now();
        const tu = url.endsWith('tu');
        if (tu) o.asked?.(now);
        const list = tu ? o.tu(now) : o.vp?.(now) ?? [];
        if (list === null) return Promise.resolve({ kind: 'failed', reason: 'timeout' });
        const wait = tu || o.vpTakesS === undefined ? Promise.resolve() : new Promise<void>((resolve) => { held.push({ until: now.getTime() + (o.vpTakesS ?? 0) * 1000, resolve }); });
        return wait.then(() => ({ kind: 'body', validators: {}, body: rtFile(new Date(now.getTime() + (o.aheadS ?? 0) * 1000), list.map((e) => (tu ? { tripUpdate: e } : { vehicle: e }))) }));
      },
    });
    s.alerts.useTimetables(() => [{ ...T, trips: T.trips.filter((x) => x.id === 'T0800').flatMap((x) => (o.trips ?? ['T0800']).map((id) => ({ ...x, id, startTimeS: startOf(id), ref: `${FEED}:${id}` }))) }]);
    s.alerts.usePublisher((ref, date) => p.run(runId(ref, date)), p);
    return p;
  };
  s.clock.set(at('07:30:00'));
  await s.engine.reload();
  let p = connect();
  const out: string[] = [];
  for (let ms = at('07:30:00').getTime(), tick = 0; ms <= at(o.until ?? '08:40:00').getTime(); ms += 5000, tick++) {
    s.clock.set(new Date(ms));
    if (o.restartAt !== undefined && ms === at(o.restartAt).getTime()) {
      p.close();
      await s.restart();
      p = connect();
      tick = 0;
    }
    const edit = Object.entries(o.edits ?? {}).find(([t]) => at(t).getTime() === ms)?.[1];
    if (edit) {
      s.store.subscriptions = edit(s.store.subscriptions);
      await s.alerts.reloadSubscriptions();
    }
    for (const h of held) if (h.until <= ms) h.resolve();
    if (o.vpTakesS !== undefined) await new Promise(setImmediate);
    if (tick % 6 === 0) s.alerts.evaluateTimetables();
    p.tick();
    if (o.vpTakesS === undefined) await p.idle();
    else await new Promise(setImmediate);
    await s.alerts.idle();
    for (const m of s.sender.sent.slice(out.length)) out.push(`${new Date(ms + 9 * 3600_000).toISOString().slice(11, 16)} ${String(m.payload.data.kind)} ${String(m.payload.data.source)}`);
  }
  return out;
}

describe('timetable alerts and the poller together (server#47)', () => {
  it('a late bus is announced by its delay, however late, and never by the timetable', async () => {
    for (const [delayS, told] of [[0, '08:00'], [300, '08:05'], [360, '08:06'], [900, '08:15'], [1800, '08:30']] as const) {
      assert.deepEqual(await sim({ tu: () => [late(delayS)] }), [`${told} approaching live`], `${String(delayS)} s late`);
    }
  });

  it('a feed that does not answer: the timetable, on time', async () => {
    assert.deepEqual(await sim({ tu: () => null }), ['08:00 approaching timetable']);
  });

  it('a bus still listed from last night, or named at a wrong stop for a moment, does not cost the alert', async () => {
    const last = trip.pattern.stops[trip.pattern.stops.length - 1]?.sequence;
    const vehicle = (t: Date): Entry => ({ trip: { tripId: 'T0800' }, currentStopSequence: last, position: { latitude: 36, longitude: 137 }, timestamp: Math.floor(t.getTime() / 1000) });
    assert.deepEqual(await sim({ tu: () => [late(600)], vp: () => [vehicle(new Date(at('19:00:00').getTime() - 24 * 3600_000))] }), ['08:10 approaching live']);
    assert.deepEqual(await sim({ tu: () => [late(600)], vp: (now) => (now < at('07:56:00') ? [vehicle(now)] : []) }), ['08:10 approaching live']);
  });

  it('the same with vehicles only, or trip updates that do not list the trip', async () => {
    const last = trip.pattern.stops[trip.pattern.stops.length - 1]?.sequence;
    const vp = (now: Date): Entry[] => [{ trip: { tripId: 'T0800' }, currentStopSequence: now < at('07:57:00') ? last : 1, position: { latitude: 36, longitude: 137 }, timestamp: Math.floor(now.getTime() / 1000) }];
    assert.deepEqual(await sim({ tu: () => [], vp }), ['08:00 approaching timetable']);
    assert.deepEqual(await sim({ tu: () => null, vp }), ['08:00 approaching timetable']);
  });

  it('a stop left out, then served after all, is announced', async () => {
    const skipped: Entry = { trip: { tripId: 'T0800' }, stopTimeUpdate: [{ stopSequence: 2, scheduleRelationship: 1 }] };
    assert.deepEqual(await sim({ tu: (now) => (now < at('07:57:00') ? [skipped] : [late(0)]) }), ['08:00 approaching live']);
    assert.deepEqual(await sim({ tu: () => [skipped] }), []);
    // Left out stays so, also when the vehicle named a later stop meanwhile and is then seen before this one.
    const last = trip.pattern.stops[trip.pattern.stops.length - 1]?.sequence;
    const vp = (now: Date): Entry[] => [{ trip: { tripId: 'T0800' }, currentStopSequence: now < at('07:57:00') ? last : 1, position: { latitude: 36, longitude: 137 }, timestamp: Math.floor(now.getTime() / 1000) }];
    assert.deepEqual(await sim({ tu: (now) => (now < at('07:57:00') ? [skipped] : []), vp }), []);
  });

  it('a cancellation taken back is not told, whether the entry goes or the trip is listed again', async () => {
    for (const after of [[], [{ trip: { tripId: 'T0800' } }]]) {
      assert.deepEqual(await sim({ tu: (now) => (now < at('07:57:00') ? [CANCELLED] : after) }), ['08:00 approaching timetable']);
    }
    // A feed that only falls silent takes nothing back.
    assert.deepEqual(await sim({ tu: (now) => (now < at('07:57:00') ? [CANCELLED] : null) }), ['08:00 cancelled live']);
  });

  it('a late bus cancelled after its scheduled time: told at once', async () => {
    assert.deepEqual(await sim({ tu: (now) => (now < at('08:10:00') ? [late(1200)] : [CANCELLED]) }), ['08:10 cancelled live']);
  });

  it('a feed whose clock is hours ahead is not used', async () => {
    assert.deepEqual(await sim({ tu: () => [CANCELLED], aheadS: 9 * 3600 }), ['08:00 approaching timetable']);
  });

  it('after a restart the timetable waits for the first answer', async () => {
    assert.deepEqual(await sim({ tu: () => [CANCELLED], restartAt: '08:01:00' }), ['08:00 cancelled live']);
    assert.deepEqual(await sim({ tu: () => [late(1200)], restartAt: '08:01:00' }), ['08:20 approaching live']);
    assert.deepEqual(await sim({ tu: () => null, restartAt: '07:59:55' }), ['08:00 approaching timetable']);
  });

  it('a restart after the planned time does not lose a late bus (server#501)', async () => {
    for (const restartAt of ['08:05:00', '08:06:00', '08:10:00', '08:19:00']) {
      assert.deepEqual(await sim({ tu: () => [late(1200)], restartAt }), ['08:20 approaching live'], restartAt);
    }
    assert.deepEqual(await sim({ tu: (now) => (now < at('08:12:00') ? null : [late(1200)]), restartAt: '08:10:00' }), ['08:00 approaching timetable'], 'told before: not again');
    assert.deepEqual(await sim({ tu: () => [late(1200)], restartAt: '08:22:00' }), ['08:20 approaching live'], 'not twice');
    assert.deepEqual(await sim({ tu: () => [CANCELLED], restartAt: '08:10:00' }), ['08:00 cancelled live']);
  });

  it('a feed that is silent for a while around the planned time does not lose a late bus (server#501)', async () => {
    const silent = (from: string, to: string) => (now: Date): Entry[] | null => (now >= at(from) && now < at(to) ? null : [late(1200)]);
    assert.deepEqual(await sim({ tu: silent('08:06:00', '08:13:00') }), ['08:20 approaching live']);
    // It got later meanwhile.
    assert.deepEqual(await sim({ tu: (now) => (now >= at('08:09:00') && now < at('08:16:15') ? null : [late(now < at('08:09:00') ? 600 : 2100)]) }), ['08:35 approaching live']);
    // Two follow the same bus, and one of them stops meanwhile.
    const follows = [subscription('A', 2, { feedKey: FEED }), subscription('B', 2, { feedKey: FEED })];
    assert.deepEqual(await sim({ tu: silent('08:06:00', '08:13:00'), follows, edits: { '08:10:00': (f) => f.slice(1) } }), ['08:20 approaching live']);
  });

  it('a late bus is not lost by a mute that ends, or a follow changed after its planned time (server#501)', async () => {
    const A = subscription('A', 2, { feedKey: FEED });
    const tu = (): Entry[] => [late(1200)];
    assert.deepEqual(await sim({ tu, edits: { '07:50:00': (f) => f.map((x) => ({ ...x, mutedUntil: at('08:10:00') })) } }), ['08:20 approaching live'], 'muted');
    // Muted while its feed was asked for an earlier bus, for longer than a feed is asked.
    const edits = { '07:30:05': (f: Subscription[]) => f.map((x) => ({ ...x, mutedUntil: at('08:10:00') })) };
    assert.deepEqual(await sim({ trips: ['T0700', 'T0800'], tu: (now) => (now < at('07:31:00') ? null : tu()), edits }), ['08:20 approaching live'], 'muted while asked');
    const weekend = { ...A, schedule: 'weekdays' as const, weekdays: 0b1100000 };
    assert.deepEqual(await sim({ tu, follows: [weekend], edits: { '08:10:00': () => [A] } }), ['08:20 approaching live'], 'today added');
    const other = { ...A, scope: 'routes' as const, routeIds: new Set(['route-other']) };
    assert.deepEqual(await sim({ tu, follows: [other], edits: { '08:10:00': () => [{ ...other, routeIds: new Set([...A.routeIds, 'route-other']) }] } }), ['08:20 approaching live'], 'route added');
  });

  it('buses on time: a feed is asked only around the alerts, also after a restart (server#501)', async () => {
    const trips = ['T0800', 'T0830', 'T0900', 'T0930', 'T1000', 'T1030'];
    const run = async (restartAt?: string): Promise<{ told: string[]; asked: number }> => {
      let asked = 0;
      const told = await sim({
        trips, until: '10:59:00', ...(restartAt === undefined ? {} : { restartAt }), asked: () => { asked++; },
        // As feeds do: the buses of the next hour, until they are past the stop.
        tu: (now) => trips.filter((id) => { const s = (now.getTime() - at('00:00:00').getTime()) / 1000 - startOf(id); return s < 300 && s > -3600; }).map((id) => late(0, id)),
      });
      return { told, asked };
    };
    const told = ['08:00', '08:30', '09:00', '09:30', '10:00', '10:30'].map((t) => `${t} approaching live`);
    const plain = await run();
    assert.deepEqual(plain.told, told);
    // Six alerts, each with 5 minutes before it: 12 rounds at most, and a little after.
    assert.ok(plain.asked <= 6 * 15, String(plain.asked));
    const restarted = await run('09:10:00');
    assert.deepEqual(restarted.told, told);
    assert.ok(restarted.asked <= plain.asked + 6, `${String(restarted.asked)} after a restart, ${String(plain.asked)} without`);
  });

  it('after a restart a feed is asked only until it answers, or for half an hour', async () => {
    const after = async (tu: Sim['tu']): Promise<string[]> => {
      const asked: string[] = [];
      await sim({ tu, restartAt: '08:06:00', asked: (now) => { if (now >= at('08:06:00')) asked.push(new Date(now.getTime() + 9 * 3600_000).toISOString().slice(11, 16)); } });
      return asked;
    };
    const gone = await after(() => []);
    assert.ok(gone.length > 0 && gone.length <= 4 && (gone.at(-1) ?? '') < '08:09', String(gone));
    const failing = await after(() => null);
    assert.ok(failing.length <= 8 && (failing.at(-1) ?? '') < '08:38', String(failing));
  });

  it('what is read counts only once the whole round is in: a slow vehicle file opens no gap', async () => {
    assert.deepEqual(await sim({ tu: () => [CANCELLED], restartAt: '08:01:00', vpTakesS: 33 }), ['08:00 cancelled live']);
    assert.deepEqual(await sim({ tu: () => [late(1200)], restartAt: '08:01:00', vpTakesS: 33 }), ['08:20 approaching live']);
  });
});
