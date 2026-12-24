/**
 * Timetable-based alerts (server#94) through the engine and the alert
 * dispatcher: the engine hands the cached timetables to the dispatcher on
 * each reload; `evaluateTimetables` (every 30 s in main.ts) sends each due
 * pass once, labelled as from the timetable.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { PublisherTrip } from '../../src/publisher-rt/match.ts';
import { OPERATOR, Scenario, hhmm, subscription } from './harness.ts';
import { exampleRoute } from './routes.ts';
import { timetable } from './timetables.ts';

const at = (local: string): Date => new Date(`${local}+09:00`);
const unavailable = { ok: false as const, code: 'UNAVAILABLE', retryable: true, invalidTarget: false };

/** An imported operator only: no vehicles' trips, the timetable from the timetable file (here a stand-in). */
async function imported(subs = [subscription('A', 2)]): Promise<Scenario> {
  const s = await Scenario.create(exampleRoute([]), {}, { subscriptions: subs });
  s.alerts.useTimetables(() => [timetable()]);
  s.clock.set(at('2026-12-02T07:50:00'));
  await s.engine.reload();
  return s;
}

async function evaluate(s: Scenario, local: string): Promise<void> {
  s.clock.set(at(local));
  s.alerts.evaluateTimetables();
  await s.alerts.idle();
}

describe('timetable alerts (server#94)', () => {
  it('sends "approaching" once per pass, labelled as from the timetable, and nothing live', async () => {
    const s = await imported();
    assert.equal(s.alerts.metrics.timetableOperators, 1);
    await evaluate(s, '2026-12-02T07:59:30');
    assert.deepEqual(s.sender.kinds(), []);
    await evaluate(s, '2026-12-02T08:00:10');
    assert.deepEqual(s.sender.kinds(), ['approaching@2']);
    const msg = s.sender.sent[0];
    assert.ok(msg);
    assert.equal(msg.target, 'fid-A');
    assert.equal(msg.payload.data.source, 'timetable');
    assert.equal(msg.payload.data.eta, '');
    assert.equal(msg.payload.data.scheduled_arrival, at('2026-12-02T08:05:00').toISOString());
    assert.equal(msg.payload.data.trip_id, 'T0800');
    assert.equal(msg.payload.data.trip_instance_id, '');
    assert.equal(msg.payload.data.service_date, '2026-12-02');
    assert.equal(msg.payload.notification.title, 'Morning route A (timetable)');
    assert.equal(msg.payload.notification.body, 'By the timetable, the bus is due at Stop 2 in 5 min (08:05).');
    assert.deepEqual(s.store.deliveries.map((d) => [d.tripInstanceId, d.timetable?.tripId, d.timetable?.serviceDate, d.stopSequence, d.kind, d.result]),
      [[null, 'T0800', '2026-12-02', 2, 'approaching', 'sent']]);
    assert.equal(s.alerts.metrics.timetableAlertsClaimed, 1);

    // Later evaluations, a cache reload and a restart do not send it again.
    await evaluate(s, '2026-12-02T08:00:40');
    await s.engine.reload();
    await evaluate(s, '2026-12-02T08:02:00');
    await s.restart();
    // As main.ts does on every start: the timetables come from the file again.
    s.alerts.useTimetables(() => [timetable()]);
    await evaluate(s, '2026-12-02T08:03:00');
    assert.deepEqual(s.sender.kinds(), ['approaching@2']);
    assert.equal(s.store.deliveries.length, 1);

    // The next trip, and nothing once the bus is due.
    await evaluate(s, '2026-12-02T09:05:00');
    await evaluate(s, '2026-12-02T09:01:00');
    assert.equal(s.sender.sent.length, 2);
    assert.equal(s.sender.sent[1]?.payload.data.trip_id, 'T0900');
  });

  it('the trip\'s first stop (server#123): counts to the departure and says 出発', async () => {
    // A follow of stop 1, where T0800 starts; here the bus waits there from 07:58 to 08:00.
    const s = await imported([subscription('A', 1, { language: 'ja' })]);
    const t = timetable();
    s.alerts.useTimetables(() => [{
      ...t, patternStops: t.patternStops.map((x) => (x.patternId === 'P1' && x.sequence === 1 ? { ...x, arrivalOffsetS: -120 } : x)),
    }]);
    await s.engine.reload();
    await evaluate(s, '2026-12-02T07:54:30');
    assert.deepEqual(s.sender.kinds(), [], 'not 5 min before the arrival (07:58)');
    await evaluate(s, '2026-12-02T07:55:10');
    assert.deepEqual(s.sender.kinds(), ['approaching@1']);
    const msg = s.sender.sent[0];
    assert.equal(msg?.payload.notification.title, '朝便A（時刻表）');
    assert.equal(msg.payload.notification.body, '時刻表では5分後（08:00）に停留所1を出発する予定です。');
    assert.equal(msg.payload.data.scheduled_departure, at('2026-12-02T08:00:00').toISOString());
    assert.equal(msg.payload.data.scheduled_arrival, at('2026-12-02T07:58:00').toISOString());
  });

  it('an engine that was down at the trigger still sends while the bus is not due', async () => {
    const s = await imported();
    await evaluate(s, '2026-12-02T08:04:30');
    assert.equal(s.sender.sent[0]?.payload.notification.body, 'By the timetable, the bus is due at Stop 2 in 1 min (08:05).');
  });

  it('two engines: one sends', async () => {
    const s = await imported();
    const first = s.alerts;
    await s.restart();
    s.clock.set(at('2026-12-02T08:01:00'));
    first.evaluateTimetables();
    s.alerts.evaluateTimetables();
    await Promise.all([first.idle(), s.alerts.idle()]);
    assert.deepEqual(s.sender.kinds(), ['approaching@2']);
  });

  it('a new timetable that moved the trip before the send: not sent', async () => {
    const s = await imported();
    const t = timetable();
    s.clock.set(at('2026-12-02T08:01:00'));
    s.alerts.evaluateTimetables();
    // Applied while the alert is being claimed.
    s.alerts.timetablesReloaded([{ ...t, trips: t.trips.map((x) => (x.id === 'T0800' ? { ...x, startTimeS: hhmm('08:30') } : x)) }]);
    await s.alerts.idle();
    assert.deepEqual(s.sender.kinds(), []);
    assert.deepEqual(s.store.deliveries.map((d) => d.result), ['expired']);
  });

  it('a failed send is retried while the bus is not due', async () => {
    const s = await imported();
    s.sender.script = [unavailable];
    await evaluate(s, '2026-12-02T08:01:00');
    assert.deepEqual(s.sender.kinds(), ['approaching@2']);
    assert.equal(s.sender.attempts.length, 2);
  });

  it('muted follows and follows of another operator get nothing', async () => {
    const s = await imported([
      subscription('M', 2, { mutedUntil: at('2026-12-02T12:00:00') }),
      subscription('O', 2, { operatorId: 'op-office' }),
    ]);
    await evaluate(s, '2026-12-02T08:01:00');
    assert.deepEqual(s.sender.kinds(), []);
  });

  it('an operator that is no longer imported: no more timetable alerts', async () => {
    const s = await imported();
    s.alerts.useTimetables(() => []);
    await s.engine.reload();
    await evaluate(s, '2026-12-02T08:01:00');
    assert.deepEqual(s.sender.kinds(), []);
    assert.equal(s.alerts.metrics.timetableOperators, 0);
  });

  it('an operator claimed since the file was built: its own timetable wins, the imported one is ignored (server#173)', async () => {
    const s = await imported();
    s.alerts.useTimetables(() => [timetable()], (id) => id === OPERATOR);
    await evaluate(s, '2026-12-02T08:01:00');
    assert.deepEqual(s.sender.kinds(), []);
  });

  it('asks the file again only when the followed stops change, or when forced (server#173)', async () => {
    const asked: string[][] = [];
    let fail = false;
    const s = await imported();
    s.alerts.useTimetables((stops) => {
      asked.push([...stops]);
      if (fail) throw new Error('file closed');
      return [timetable()];
    });
    assert.deepEqual(asked, [['stop-2']]);
    await s.alerts.reloadSubscriptions();
    assert.equal(asked.length, 1, 'same stops: not asked again');
    s.store.subscriptions.push(subscription('B', 3), subscription('L', 4, { scope: 'live_trip' }));
    await s.alerts.reloadSubscriptions();
    assert.deepEqual(asked.at(-1), ['stop-2', 'stop-3'], 'live_trip follows need no timetable');
    s.alerts.refreshTimetables(true);
    assert.equal(asked.length, 3);

    // A failing file: the previous timetables were let go before loading (server#211), so
    // no timetable alerts until the next subscription reload loads them again.
    fail = true;
    s.clock.set(at('2026-12-02T07:54:30'));
    s.alerts.refreshTimetables(true);
    assert.equal(s.alerts.metrics.timetableOperators, 0);
    await evaluate(s, '2026-12-02T08:00:10');
    assert.deepEqual(s.sender.kinds(), []);
    fail = false;
    await s.alerts.reloadSubscriptions();
    assert.equal(asked.length, 4, 'same stops, failed just now: not asked again at every reload');
    s.clock.set(at('2026-12-02T08:04:40'));
    await s.alerts.reloadSubscriptions();
    assert.equal(asked.length, 5, 'asked again after the retry wait');
    assert.equal(s.alerts.metrics.timetableOperators, 1);
    s.alerts.refreshTimetables(true);
    assert.equal(asked.length, 6, 'a changed file (forced) is always asked');
    await evaluate(s, '2026-12-02T08:04:50');
    assert.deepEqual(s.sender.kinds(), ['approaching@2']);
  });

  it('a trip with a trip instance that day is left to live alerts', async () => {
    // The office scenario's trip T1 (trip_id trip-T1, 07:30) has a trip
    // instance on 2026-11-24, as a trip GTFS-RT matches would; trip X at the
    // same time has none.
    const s = await Scenario.create(exampleRoute([{ id: 'T1', serviceDate: '2026-11-24', start: '07:30' }]), {}, { subscriptions: [subscription('A', 2)] });
    const t = timetable();
    s.alerts.useTimetables(() => [{
      ...t,
      trips: [
        { id: 'trip-T1', patternId: 'P1', startTimeS: hhmm('07:30'), calendarId: 'daily' },
        { id: 'X', patternId: 'P1', startTimeS: hhmm('07:30'), calendarId: 'daily' },
      ],
    }]);
    await s.engine.reload();
    await evaluate(s, '2026-11-24T07:31:00');
    assert.deepEqual(s.sender.sent.map((m) => m.payload.data.trip_id), ['X']);
    // One key for both: a pass alerted from the timetable is not alerted live, nor the other way round.
    const claim = { operatorId: OPERATOR, subscriptionId: 'A', stopSequence: 2, kind: 'approaching' as const };
    assert.ok(await s.store.claimDelivery({ ...claim, tripInstanceId: null, timetable: { tripId: 'trip-T1', serviceDate: '2026-11-24' } }));
    assert.equal(await s.store.claimDelivery({ ...claim, tripInstanceId: 'T1' }), null);
    assert.ok(await s.store.claimDelivery({ ...claim, tripInstanceId: 'T1', kind: 'passed' }));
  });
});

describe('timetable alerts with the publisher\'s live data (server#47)', () => {
  const REF = 'feed-1:T0800';
  /** T0800 as its publisher sees it: `delay` at stop 2, or cancelled, or stop 2 passed. */
  const run = (o: { delayS?: number; cancelled?: boolean; passed?: boolean }): PublisherTrip => {
    const stops = timetable().patternStops.filter((x) => x.patternId === 'P1').sort((a, b) => a.sequence - b.sequence);
    return {
      ref: REF, serviceDate: '2026-12-02', startTimeS: 8 * 3600, dayStartMs: at('2026-12-02T00:00:00').getTime(), cancelled: o.cancelled ?? false,
      pattern: { id: 'P1', routeId: 'R', stops: stops.map((x) => ({ sequence: x.sequence, stopId: '', gtfsId: '', arrivalOffsetS: x.arrivalOffsetS, departureOffsetS: x.departureOffsetS })) },
      stops: stops.map((x) => ({ arrivalDelayS: o.delayS ?? null, departureDelayS: o.delayS ?? null, skipped: false, passed: o.passed === true && x.sequence <= 2 })),
      predicted: o.delayS !== undefined, position: null, vehiclePlace: null, predictedAt: new Date(0),
    };
  };
  async function withLive(sub: Parameters<typeof subscription>[2] = {}, stop = 2): Promise<{ s: Scenario; say: (r: PublisherTrip | undefined) => void }> {
    const s = await imported([subscription('A', stop, { feedKey: 'feed-1', ...sub })]);
    const t = timetable();
    s.alerts.useTimetables(() => [{ ...t, trips: t.trips.map((x) => (x.id === 'T0800' ? { ...x, ref: REF } : x)) }]);
    let now: PublisherTrip | undefined;
    s.alerts.usePublisher((ref, date) => (ref === REF && date === '2026-12-02' ? now : undefined));
    return { s, say: (r) => { now = r; } };
  }

  it('a late bus: the alert counts to when it is expected, and is a live one', async () => {
    const { s, say } = await withLive({ language: 'ja' });
    say(run({ delayS: 600 }));
    await evaluate(s, '2026-12-02T08:01:00');
    await evaluate(s, '2026-12-02T08:09:30');
    assert.deepEqual(s.sender.kinds(), [], 'not by the timetable');
    await evaluate(s, '2026-12-02T08:10:00');
    assert.deepEqual(s.sender.kinds(), ['approaching@2'], 'after its scheduled time');
    const msg = s.sender.sent[0]?.payload;
    assert.equal(msg?.data.source, 'live');
    assert.equal(msg.data.eta, at('2026-12-02T08:15:00').toISOString());
    assert.equal(msg.data.trip_ref, REF);
    assert.equal(msg.notification.title, '朝便A');
    assert.equal(msg.notification.body, 'バスはあと約5分で停留所2に到着します。');
    // Even later: not told again.
    say(run({ delayS: 1500 }));
    await evaluate(s, '2026-12-02T08:26:00');
    assert.equal(s.sender.sent.length, 1);
  });

  it('an early bus: told earlier', async () => {
    const { s, say } = await withLive();
    say(run({ delayS: -120 }));
    await evaluate(s, '2026-12-02T07:58:10');
    assert.deepEqual(s.sender.kinds(), ['approaching@2']);
  });

  it('at the first stop never earlier than the timetable: the bus waits', async () => {
    const { s, say } = await withLive({}, 1);
    say(run({ delayS: -300 }));
    await evaluate(s, '2026-12-02T07:54:00');
    assert.deepEqual(s.sender.kinds(), []);
    await evaluate(s, '2026-12-02T07:55:10');
    assert.equal(s.sender.sent[0]?.payload.notification.body, 'The bus leaves Stop 1 in about 5 min.');
  });

  it('a cancelled run says so instead of "approaching"; a bus already past gives nothing', async () => {
    const { s, say } = await withLive();
    say(run({ cancelled: true }));
    await evaluate(s, '2026-12-02T08:00:10');
    await evaluate(s, '2026-12-02T08:01:10');
    assert.deepEqual(s.sender.kinds(), ['cancelled@2']);
    assert.equal(s.sender.sent[0]?.payload.notification.body, 'The 08:00 trip on 2/12 is cancelled.');
    const other = await withLive();
    other.say(run({ passed: true }));
    await evaluate(other.s, '2026-12-02T08:01:00');
    assert.deepEqual(other.s.sender.kinds(), []);
  });

  it('once cancelled, passed or left out, the timetable does not announce it when the data stops', async () => {
    for (const [said, sent] of [[{ cancelled: true }, ['cancelled@2']], [{ passed: true }, []]] as const) {
      const { s, say } = await withLive();
      say(run(said));
      await evaluate(s, '2026-12-02T08:00:10');
      say(undefined);
      await evaluate(s, '2026-12-02T08:01:40');
      await evaluate(s, '2026-12-02T08:04:00');
      assert.deepEqual(s.sender.kinds(), sent);
    }
  });

  it('a cancellation taken back: the bus is announced after all', async () => {
    const { s, say } = await withLive();
    say(run({ cancelled: true }));
    await evaluate(s, '2026-12-02T08:00:10');
    assert.deepEqual([...s.alerts.feedsWanted()], ['feed-1']);
    say(run({ delayS: 60 }));
    await evaluate(s, '2026-12-02T08:02:00');
    assert.deepEqual(s.sender.kinds(), ['cancelled@2', 'approaching@2']);
  });

  it('a cancelled loop is told once, though it passes the stop twice', async () => {
    const s = await imported([subscription('A', 2, { feedKey: 'feed-1' })]);
    const t = timetable();
    s.alerts.useTimetables(() => [{ ...t, trips: t.trips.map((x) => (x.id === 'L1000' ? { ...x, ref: 'feed-1:L' } : x)) }]);
    const stops = t.patternStops.filter((x) => x.patternId === 'LOOP');
    const loop: PublisherTrip = {
      ...run({ cancelled: true }), ref: 'feed-1:L', pattern: { id: 'LOOP', routeId: 'R', stops: stops.map((x) => ({ ...x, stopId: x.stopId ?? '', gtfsId: '' })) },
      stops: stops.map(() => ({ arrivalDelayS: null, departureDelayS: null, skipped: false, passed: false })),
    };
    s.alerts.usePublisher((ref) => (ref === 'feed-1:L' ? loop : undefined));
    await evaluate(s, '2026-12-02T09:56:00');
    await evaluate(s, '2026-12-02T10:16:00');
    assert.deepEqual(s.sender.kinds(), ['cancelled@1']);
  });

  it('a bus that became later between two attempts is still announced', async () => {
    const { s, say } = await withLive();
    say(run({ delayS: 0 }));
    s.clock.set(at('2026-12-02T08:04:58'));
    s.alerts.evaluateTimetables();
    say(run({ delayS: 300 }));
    s.clock.set(at('2026-12-02T08:05:02'));
    await s.alerts.idle();
    assert.equal(s.sender.sent[0]?.payload.data.eta, at('2026-12-02T08:10:00').toISOString());
  });

  it('without data the timetable counts, and says so', async () => {
    const { s, say } = await withLive();
    say(undefined);
    await evaluate(s, '2026-12-02T08:00:10');
    assert.equal(s.sender.sent[0]?.payload.data.source, 'timetable');
  });

  it('wants the feed from 5 minutes before an alert may be due until it is told', async () => {
    const { s, say } = await withLive();
    const wanted = async (local: string): Promise<string[]> => { await evaluate(s, local); return [...s.alerts.feedsWanted()]; };
    assert.deepEqual(await wanted('2026-12-02T07:54:00'), []);
    assert.deepEqual(await wanted('2026-12-02T07:55:30'), ['feed-1']);
    say(run({ delayS: 600 }));
    assert.deepEqual(await wanted('2026-12-02T08:06:00'), ['feed-1'], 'late: still waiting for it');
    await evaluate(s, '2026-12-02T08:10:30');
    assert.deepEqual(await wanted('2026-12-02T08:11:00'), []);
  });

  it('a retry says what is known then', async () => {
    const { s, say } = await withLive();
    say(run({ delayS: 60 }));
    s.sender.script = [unavailable];
    s.clock.set(at('2026-12-02T08:01:10'));
    s.alerts.evaluateTimetables();
    say(run({ passed: true }));
    await s.alerts.idle();
    assert.ok(s.sender.sent.every((m) => m.payload.data.source === 'live'));
    assert.equal(s.store.deliveries[0]?.result, 'expired');
  });
});
