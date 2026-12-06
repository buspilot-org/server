/**
 * Timetable-based alerts (server#94) against the local Supabase database
 * (`npx supabase start` and `npx supabase db reset` first): the imported
 * operator's trips and calendars come from the timetable file (server#173,
 * written here with the gtfs service's writer), a follow of its stop gets one alert from the
 * timetable, keyed by trip and service date, and live alerts of a trip
 * instance for the same trip and date do not repeat it.
 *
 * Uses its own imported operator and anonymous device on 2027-03-03 (a
 * Wednesday). Removes what it created.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, it } from 'node:test';
import postgres from 'postgres';
import { AlertDispatcher, defaultAlertConfig } from '../../src/alerts/dispatcher.ts';
import { silentLogger } from '../../src/log.ts';
import { PgStore } from '../../src/store/pg.ts';
import { operatorTimetables, timetablesForStops } from '../../src/timetables/alerts.ts';
import { writeTimetableFile } from '../timetable-file.ts';
import { FakeClock, FakeSender } from '../replay/harness.ts';

const DATABASE_URL = process.env.DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:55322/postgres';
const store = new PgStore(DATABASE_URL, { max: 3 });
const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => undefined });

const id = (n: string): string => `e0940000-0000-4000-8000-${n.padStart(12, '0')}`;
const OP = id('1');
const SOURCE = id('2');
const ROUTE = id('101');
const STOP_2 = id('202');
const PATTERN = id('301');
const CALENDAR = id('501');
const TRIP = id('801');
const DEVICE = id('d1');
const SUB = id('e1');
const DATE = '2027-03-03';
const at = (local: string): Date => new Date(`${DATE}T${local}+09:00`);
const dir = mkdtempSync(join(tmpdir(), 'e094-'));
let file: DatabaseSync;

async function cleanup(): Promise<void> {
  await sql`delete from public.gtfs_source where id = ${SOURCE}`;
  await sql`delete from public.operator where id = ${OP}`;
  await sql`delete from public.operator_slug_history where slug = 'e094-import'`;
  await sql`delete from auth.users where id = ${DEVICE}`;
}

function dispatcher(clock: FakeClock, sender: FakeSender): AlertDispatcher {
  return new AlertDispatcher({ store, sender, clock, log: silentLogger, config: { ...defaultAlertConfig, staleAfterS: 120 } });
}

describe('timetable alerts against the database (server#94)', () => {
  before(async () => {
    await cleanup();
    await sql`insert into public.operator (id, slug, name, default_visibility, source)
              values (${OP}, 'e094-import', ${sql.json({ ja: '取込' })}, 'public', 'import')`;
    await sql`insert into public.gtfs_source (id, organization_id, feed_id, operator_id, status)
              values (${SOURCE}, 'e094-town', 'feed', ${OP}, 'ok')`;
    await sql`insert into public.gtfs_source_version (source_id, file_uid, rid, status, storage_key, sha256, applied_at)
              values (${SOURCE}, 'e094-v1', 'current', 'active', 'e094-v1', ${'a'.repeat(64)}, now())`;
    await sql`insert into public.route (id, operator_id, name, short_name) values (${ROUTE}, ${OP}, ${sql.json({ ja: '本線', en: 'Main line' })}, '1')`;
    await sql`insert into public.stop (id, operator_id, name, location) values
                (${id('201')}, ${OP}, ${sql.json({ ja: '駅前' })}, 'SRID=4326;POINT(135.20 34.70)'),
                (${STOP_2}, ${OP}, ${sql.json({ ja: '病院前', en: 'Hospital' })}, 'SRID=4326;POINT(135.21 34.70)')`;
    await sql`insert into public.trip_pattern (id, operator_id, route_id, name) values (${PATTERN}, ${OP}, ${ROUTE}, 'p')`;
    await sql`insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
                (${OP}, ${PATTERN}, 1, ${id('201')}, 0, 0),
                (${OP}, ${PATTERN}, 2, ${STOP_2}, 600, 600)`;
    // Weekdays; not on 2027-03-04; also on Sunday 2027-03-07.
    await sql`insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays)
              values (${CALENDAR}, ${OP}, 'weekdays', 31, '2027-01-01', '2027-12-31', false)`;
    await sql`insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type) values
                (${OP}, ${CALENDAR}, '2027-03-04', '2027-03-04', 'removed'),
                (${OP}, ${CALENDAR}, '2027-03-07', '2027-03-07', 'added')`;
    await sql`insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time)
              values (${TRIP}, ${OP}, ${PATTERN}, ${CALENDAR}, ${8 * 3600})`;
    await sql`insert into auth.users (id, is_anonymous) values (${DEVICE}, true)`;
    await sql`insert into public.device (id, push_token, platform, language) values (${DEVICE}, 'fid-e094', 'android', 'ja')`;
    await sql`insert into public.subscription (id, operator_id, device_id, scope, stop_id) values (${SUB}, ${OP}, ${DEVICE}, 'stop', ${STOP_2})`;
    // The same timetable as the gtfs service would write it, with these rows' ids.
    const path = join(dir, 'feed.sqlite');
    writeTimetableFile(path, {
      key: '9000020282031-e094', operatorId: OP,
      stops: [
        { gtfsId: 'S1', pgId: id('201'), name: { ja: '駅前' }, lat: 34.70, lon: 135.20 },
        { gtfsId: 'S2', pgId: STOP_2, name: { ja: '病院前', en: 'Hospital' }, lat: 34.70, lon: 135.21 },
      ],
      route: { gtfsId: 'R1', pgId: ROUTE, name: { ja: '本線', en: 'Main line' }, shortName: '1' },
      calendar: { gtfsId: 'weekdays', pgId: CALENDAR, weekdays: 31, startDate: '2027-01-01', endDate: '2027-12-31', added: [['2027-03-07', '2027-03-07']], removed: [['2027-03-04', '2027-03-04']] },
      pattern: { key: 'p', pgId: PATTERN, stops: [{ seq: 1, stop: 'S1', arrival: 0, departure: 0 }, { seq: 2, stop: 'S2', arrival: 600, departure: 600 }] },
      trips: [{ gtfsId: 'T1', pgId: TRIP, startTime: 8 * 3600 }],
    });
    file = new DatabaseSync(path, { readOnly: true });
  });

  after(async () => {
    file.close();
    rmSync(dir, { recursive: true, force: true });
    await cleanup();
    await store.close();
    await sql.end();
  });

  it('the timetable file gives the followed stop\'s trips and calendars with their Postgres ids (server#173)', async () => {
    const t = timetablesForStops(file, [STOP_2]).get(OP);
    assert.ok(t, 'the imported operator has a timetable');
    assert.equal(t.timezone, 'Asia/Tokyo');
    assert.deepEqual(t.patterns, [{ id: PATTERN, routeId: ROUTE, routeRef: '9000020282031-e094:R1' }]);
    assert.deepEqual(t.patternStops.map((p) => [p.sequence, p.stopId]), [[1, undefined], [2, STOP_2]], 'a stop id for the followed stop only; the stop before gives its times (server#211)');
    assert.deepEqual(t.trips.map((x) => ({ id: x.id, patternId: x.patternId, startTimeS: x.startTimeS, calendarId: x.calendarId })), [{ id: TRIP, patternId: PATTERN, startTimeS: 8 * 3600, calendarId: CALENDAR }]);
    assert.match(t.trips[0]?.ref ?? '', /^9000020282031-e094:/, 'the trip\'s ref (server#174)');
    assert.deepEqual(t.calendars.map((c) => ({ ...c, added: c.added, removed: c.removed })), [{
      id: CALENDAR, weekdays: 31, startDate: '2027-01-01', endDate: '2027-12-31', skipNationalHolidays: false,
      added: [{ start: '2027-03-07', end: '2027-03-07' }], removed: [{ start: '2027-03-04', end: '2027-03-04' }],
    }]);
    assert.deepEqual(t.holidays, [], 'imports list holidays themselves');
    assert.equal(timetablesForStops(file, [id('999')]).size, 0, 'nothing for a stop not in the file');
    const rows = await store.loadSnapshot(at('07:00'));
    assert.equal(rows.instances.filter((i) => i.operatorId === OP).length, 0, 'no trip instances (server#93)');
    assert.equal(rows.operators.some((o) => o.id === OP), false, 'imported operators are not in the vehicle-tracking cache');
  });

  it('a follow gets one alert from the timetable, in two engines, recorded by trip and service date', async () => {
    const clock = new FakeClock(at('08:06'));
    const sender = new FakeSender(clock);
    const engines = [dispatcher(clock, sender), dispatcher(clock, sender)];
    for (const d of engines) {
      d.useTimetables((stops) => operatorTimetables(file, stops));
      await d.reloadSubscriptions();
      d.tripsReloaded([]);
    }
    for (const d of engines) d.evaluateTimetables();
    await Promise.all(engines.map((d) => d.idle()));
    assert.equal(sender.sent.length, 1);
    const msg = sender.sent[0];
    assert.ok(msg);
    assert.equal(msg.target, 'fid-e094');
    assert.equal(msg.payload.notification.title, '1 本線（時刻表）');
    assert.equal(msg.payload.notification.body, '時刻表では4分後（08:10）に病院前に着く予定です。');
    assert.equal(msg.payload.data.source, 'timetable');
    const stored = await sql<{ trip_instance_id: string | null; trip_id: string; service_date: string; stop_sequence: number; kind: string; result: string }[]>`
      select trip_instance_id, trip_id, service_date::text as service_date, stop_sequence, kind::text as kind, result
        from public.alert_delivery where subscription_id = ${SUB}`;
    assert.deepEqual(stored.map((r) => ({ ...r })), [
      { trip_instance_id: null, trip_id: TRIP, service_date: DATE, stop_sequence: 2, kind: 'approaching', result: 'sent' },
    ]);
  });

  it('live alerts of a trip instance for the same trip and date do not repeat it; other dates do', async () => {
    const live = id('a01');
    const other = id('a02');
    await sql`insert into public.trip_instance (id, operator_id, service_date, kind, trip_id) values
                (${live}, ${OP}, ${DATE}, 'scheduled', ${TRIP}),
                (${other}, ${OP}, '2027-03-05', 'scheduled', ${TRIP})`;
    const claim = (tripInstanceId: string, kind: 'approaching' | 'passed') =>
      store.claimDelivery({ operatorId: OP, subscriptionId: SUB, tripInstanceId, stopSequence: 2, kind });
    assert.equal(await claim(live, 'approaching'), null, 'the pass was alerted from the timetable');
    assert.ok(await claim(live, 'passed'), 'other kinds still go out');
    assert.ok(await claim(other, 'approaching'), 'another date');
    assert.equal(await store.claimDelivery({
      operatorId: OP, subscriptionId: SUB, tripInstanceId: null, timetable: { tripId: TRIP, serviceDate: '2027-03-05' }, stopSequence: 2, kind: 'approaching',
    }), null, 'and the timetable does not repeat a pass alerted live');
    assert.equal(await store.claimDelivery({
      operatorId: OP, subscriptionId: SUB, tripInstanceId: null, timetable: { tripId: id('899'), serviceDate: DATE }, stopSequence: 2, kind: 'approaching',
    }), null, 'a trip deleted meanwhile: nothing to send');
  });
});
