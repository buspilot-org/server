-- A new timetable takes follows and shifts along (20270324110000_timetable_changeover.sql, server#487).
begin;
create extension if not exists pgtap with schema extensions;
select plan(54);

create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Tokyo')::date $$;
-- A moment: days from today and a clock time there.
create function pg_temp.at(p_days integer, p_time interval) returns timestamptz language sql stable as $$ select (pg_temp.today() + p_days + p_time) at time zone 'Asia/Tokyo' $$;
create function pg_temp.id(p text) returns uuid language sql immutable as $$ select ('d4870000-0000-4000-8000-' || lpad(p, 12, '0'))::uuid $$;
create or replace function private.timetable_changeover_ready() returns boolean language sql immutable set search_path = '' as $$ select true $$;
insert into public.national_holiday (date, name) values ('2099-01-01', '{"ja": "元日"}') on conflict do nothing;

insert into auth.users (id, is_anonymous) values (pg_temp.id('e1'), false), (pg_temp.id('f1'), true), (pg_temp.id('f2'), true);
insert into public.device (id) values (pg_temp.id('f1')), (pg_temp.id('f2'));
insert into public.operator (id, slug, name, default_visibility) values (pg_temp.id('1'), 'changeover', '{"ja": "O"}', 'public');
insert into public.staff_role (operator_id, user_id, role) values (pg_temp.id('1'), pg_temp.id('e1'), 'owner');
insert into public.vehicle (id, operator_id, name) values (pg_temp.id('b1'), pg_temp.id('1'), 'Bus 1'), (pg_temp.id('b2'), pg_temp.id('1'), 'Bus 2');
insert into public.stop (id, operator_id, name, location)
select pg_temp.id('2' || n), pg_temp.id('1'), jsonb_build_object('ja', '停' || n), 'SRID=4326;POINT(135 35)' from generate_series(1, 4) n;
insert into public.route (id, operator_id, name) values (pg_temp.id('31'), pg_temp.id('1'), '{"ja": "本線"}');
insert into public.trip_pattern (id, operator_id, route_id, name) values (pg_temp.id('41'), pg_temp.id('1'), pg_temp.id('31'), 'out'), (pg_temp.id('42'), pg_temp.id('1'), pg_temp.id('31'), 'back');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select pg_temp.id('1'), pg_temp.id(p), n, pg_temp.id(s), (n - 1) * 600, (n - 1) * 600
  from (values ('41', 1, '21'), ('41', 2, '22'), ('41', 3, '23'), ('42', 1, '23'), ('42', 2, '22'), ('42', 3, '21')) v (p, n, s);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays) values
  (pg_temp.id('51'), pg_temp.id('1'), 'daily', 127, pg_temp.today() - 50, pg_temp.today() + 300, false),
  (pg_temp.id('52'), pg_temp.id('1'), 'mon', 1, pg_temp.today() - 50, pg_temp.today() + 300, false);
-- 61 7:32, 62 12:00, 63 18:00, 64 9:00 (stays), 65 back at 7:35, 66 at 7:33 on Mondays, 67 at 23:50.
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values
  (pg_temp.id('61'), pg_temp.id('1'), pg_temp.id('41'), pg_temp.id('51'), 27120, pg_temp.id('b1')), (pg_temp.id('62'), pg_temp.id('1'), pg_temp.id('41'), pg_temp.id('51'), 43200, null),
  (pg_temp.id('63'), pg_temp.id('1'), pg_temp.id('41'), pg_temp.id('51'), 64800, null), (pg_temp.id('64'), pg_temp.id('1'), pg_temp.id('41'), pg_temp.id('51'), 32400, null),
  (pg_temp.id('65'), pg_temp.id('1'), pg_temp.id('42'), pg_temp.id('51'), 27300, null), (pg_temp.id('66'), pg_temp.id('1'), pg_temp.id('41'), pg_temp.id('52'), 27180, null),
  (pg_temp.id('67'), pg_temp.id('1'), pg_temp.id('41'), pg_temp.id('51'), 85800, null);
set constraints all immediate;
set constraints all deferred;

create function pg_temp.as_staff() returns void language sql as $$
  select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', pg_temp.id('e1'), 'role', 'authenticated')::text, true) $$;
create function pg_temp.as_rider(p text) returns void language sql as $$
  select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', pg_temp.id(p), 'role', 'authenticated', 'is_anonymous', true)::text, true) $$;
create function pg_temp.as_job() returns void language sql as $$ select set_config('request.jwt.claims', '', true) $$;
create function pg_temp.apply(p text) returns jsonb language sql volatile as $$
  select public.apply_timetable_draft(pg_temp.id(p), public.preview_timetable_draft(pg_temp.id(p)) ->> 'fingerprint') $$;
-- Trips of a shift or follow by their clock time, old ones marked with "x".
create function pg_temp.trip(p uuid) returns text language sql stable as $$
  select case when c.end_date < pg_temp.today() + 5 then 'x' else '' end || to_char(make_interval(secs => t.start_time), 'HH24:MI')
    from public.trip t join public.service_calendar c on c.id = t.service_calendar_id where t.id = p $$;
create function pg_temp.weekly() returns text language sql stable as $$
  select string_agg(pg_temp.trip(trip_id), ' ' order by pg_temp.trip(trip_id)) from public.weekly_shift_trip where operator_id = pg_temp.id('1') $$;
create function pg_temp.day(p integer) returns text language sql stable as $$
  select string_agg(pg_temp.trip(tt.trip_id), ' ' order by pg_temp.trip(tt.trip_id))
    from public.planned_shift ps join public.planned_shift_timetable_trip tt on tt.planned_shift_id = ps.id
   where ps.operator_id = pg_temp.id('1') and ps.service_date = pg_temp.today() + p $$;
create function pg_temp.follows(p text) returns text language sql stable as $$
  select string_agg(concat_ws('/', pg_temp.trip(s.trip_id), right(s.stop_id::text, 2), s.trigger_value), ' ' order by pg_temp.trip(s.trip_id), s.stop_id)
    from public.subscription s where s.device_id = pg_temp.id(p) $$;

-- The new timetable, daily: 7:35 (without stop 3), 9:00 as before, 12:10, 23:55, and back at 7:36.
insert into public.timetable_draft (id, operator_id, valid_from, valid_until, source, content)
select pg_temp.id('71'), pg_temp.id('1'), pg_temp.today() + 5, pg_temp.today() + 100, 'template', jsonb_build_object('version', 1,
  'stops', (select jsonb_agg(jsonb_build_object('key', n::text, 'name', jsonb_build_object('ja', '停' || n), 'stop_id', pg_temp.id('2' || n)) order by n) from generate_series(1, 4) n),
  'routes', jsonb_build_array(jsonb_build_object('key', 'r', 'name', '{"ja": "本線"}'::jsonb, 'route_id', pg_temp.id('31'))),
  'days', '[{"key": "d", "name": "毎日", "weekdays": 127, "holidays": "weekday"}]'::jsonb,
  'trips', '[{"route": "r", "days": "d", "stops": [["1", "7:35"], ["2", "7:46"], ["4", "7:55"]]}, {"route": "r", "days": "d", "stops": [["1", "9:00"], ["2", "9:10"], ["3", "9:20"]]},
             {"route": "r", "days": "d", "stops": [["1", "12:10"], ["2", "12:20"], ["3", "12:30"]]}, {"route": "r", "days": "d", "stops": [["1", "23:55"], ["2", "24:05"], ["3", "24:15"]]},
             {"route": "r", "days": "d", "stops": [["3", "7:36"], ["2", "7:46"], ["1", "7:56"]]}]'::jsonb);

-- Shifts: every day with 7:32 (bus 1) and 18:00; day 6 changed by hand; day 4 too, under the old timetable.
select pg_temp.as_staff();
select public.save_weekly_shift(pg_temp.id('1'), 127, 25200, 68400, p_user_id => pg_temp.id('e1'), p_vehicle_id => pg_temp.id('b1'), p_trip_ids => array[pg_temp.id('61'), pg_temp.id('63')]);
update public.planned_shift set note = 'by hand' where operator_id = pg_temp.id('1') and service_date in (pg_temp.today() + 4, pg_temp.today() + 6);

-- Preview --------------------------------------------------------------------------
create temp table pv as select public.preview_timetable_draft(pg_temp.id('71')) as p;
create function pg_temp.pairs() returns text language sql stable as $$
  select string_agg(concat_ws('>', right(x ->> 'trip_id', 2), x ->> 'trip', x ->> 'minutes'), ' ' order by x ->> 'trip_id') from pv cross join jsonb_array_elements(p -> 'pairs') x $$;
select is(pg_temp.pairs(), '61>0>3 62>2>10 65>4>1 67>3>5', 'the nearest trip of the same weekdays and way: not 18:00, not the Monday one, and the way back with the way back');
select is(p -> 'shifts' -> 'by_hand', jsonb_build_array(
    jsonb_build_object('planned_shift_id', ps.id, 'service_date', ps.service_date, 'trip_id', pg_temp.id('61'), 'trip', 0),
    jsonb_build_object('planned_shift_id', ps.id, 'service_date', ps.service_date, 'trip_id', pg_temp.id('63'), 'trip', null)), 'the changed day is listed, not the one before the first day')
  from pv, public.planned_shift ps where ps.operator_id = pg_temp.id('1') and ps.service_date = pg_temp.today() + 6;
select is(jsonb_path_query_array(p, '$.shifts.without_replacement[*].trip_id'), jsonb_build_array(pg_temp.id('63')), 'and the shift that loses a trip') from pv;
select ok(p::text !~ 'follow|subscri|device', 'nothing about followers') from pv;

-- Pairs changed by an editor
update public.timetable_draft set answers = jsonb_build_object('trip_far_from_others:r:d:86100', true, 'pair:' || pg_temp.id('62'), 1, 'pair:' || pg_temp.id('65'), null, 'pair:' || pg_temp.id('67'), 99) where id = pg_temp.id('71');
update pv set p = public.preview_timetable_draft(pg_temp.id('71'));
select is(pg_temp.pairs(), '61>0>3 62>1>-180 67>3>5', 'another trip, none, and a number that is no trip is ignored');

-- Follows, all made before the changeover -------------------------------------------
select pg_temp.as_rider('f1');
select public.follow_stop(pg_temp.id('22'), 'trip', p_trip_id => pg_temp.id('61'), p_trigger_value => 10, p_notify_passed => true, p_schedule => 'weekdays', p_weekdays => 3::smallint);
select public.follow_stop(pg_temp.id('23'), 'trip', p_trip_id => pg_temp.id('61'));
select public.follow_stop(pg_temp.id('21'), 'trip', p_trip_id => pg_temp.id('63'));
select public.follow_stop(pg_temp.id('21'), 'trip', p_trip_id => pg_temp.id('64'), p_trigger_value => 7);
select public.follow_stop(pg_temp.id('21'), 'trip', p_trip_id => pg_temp.id('67'));
update public.subscription set muted_until = now() + interval '20 days' where stop_id = pg_temp.id('22');
select pg_temp.as_rider('f2');
-- Both of these become the same follow.
select public.follow_stop(pg_temp.id('21'), 'trip', p_trip_id => pg_temp.id('62'));
select public.follow_stop(pg_temp.id('21'), 'trip', p_trip_id => pg_temp.id('64'));
select public.follow_stop(pg_temp.id('22'), 'trip', p_trip_id => pg_temp.id('62'), p_schedule => 'once', p_on_date => pg_temp.today() + 1);

-- Apply, take back, apply ------------------------------------------------------------
select pg_temp.as_staff();
create temp table applied as select pg_temp.apply('71') as a;
reset role;
select is(a ->> 'new', '4', 'applied') from applied;
select is(pg_temp.weekly(), '07:35 x07:32 x18:00', 'the weekly shift has both, the calendars decide');
select is(pg_temp.day(3), 'x07:32 x18:00', 'before the first day a shift has the old trips');
select is(pg_temp.day(4), 'x07:32 x18:00', 'also one changed by hand');
select is(pg_temp.day(5), '07:35', 'from the first day on the new one');
select is(pg_temp.day(6), '07:35', 'also the day changed by hand');
select is((select note from public.planned_shift where operator_id = pg_temp.id('1') and service_date = pg_temp.today() + 6), 'by hand', 'which stays as it was otherwise');
select is((select vehicle_id from public.trip where operator_id = pg_temp.id('1') and start_time = 27300 and id <> pg_temp.id('65')), pg_temp.id('b1'), 'the usual bus moves along');
select is(pg_temp.follows('f1'), '09:00/21/7 x07:32/22/10 x07:32/23/5 x18:00/21/5 x23:50/21/5', 'follows stay for now');

update public.trip set vehicle_id = pg_temp.id('b2') where operator_id = pg_temp.id('1') and start_time = 43800;
savepoint applied_once;
select pg_temp.as_staff();
select lives_ok($$ select public.take_back_timetable_draft(pg_temp.id('71')) $$, 'taken back');
reset role;
select is(pg_temp.weekly(), '07:32 18:00', 'the weekly shift is as before');
select is(pg_temp.day(5) || ', ' || pg_temp.day(6), '07:32 18:00, 07:32 18:00', 'and the days, also the one changed by hand');
rollback to applied_once;
-- A corrected draft for the same day takes the first one back by itself.
insert into public.timetable_draft (id, operator_id, valid_from, valid_until, source, content, answers)
select pg_temp.id('72'), operator_id, valid_from, valid_until, source, jsonb_set(content, '{trips,0,stops,1,1}', '"7:47"'), answers from public.timetable_draft where id = pg_temp.id('71');
select pg_temp.as_staff();
select is(jsonb_array_length(pg_temp.apply('72') -> 'taken_back'), 1, 'a corrected one takes it back');
reset role;
select is(pg_temp.weekly() || ', ' || pg_temp.day(5) || ', ' || pg_temp.day(6), '07:35 x07:32 x18:00, 07:35, 07:35', 'shifts have the corrected trip');
select is((select array_agg(vehicle_id order by start_time) from public.trip where operator_id = pg_temp.id('1') and start_time in (27300, 43800) and id <> pg_temp.id('65')),
  array[pg_temp.id('b1'), pg_temp.id('b2')], 'a usual bus set meanwhile is kept');
select is((select count(*) from public.timetable_draft where operator_id = pg_temp.id('1') and status = 'applied'), 1::bigint, 'one draft is applied');

-- The changeover -----------------------------------------------------------------------
select pg_temp.as_job();
create function pg_temp.notices(p text) returns text language sql stable as $$
  select string_agg(concat_ws('/', kind, reason, right(stop_id::text, 2), trip_stop_time, new_trip_stop_time), ' ' order by kind, stop_id, trip_stop_time)
    from public.follow_notice where device_id = pg_temp.id(p) $$;
select is(private.move_timetable_follows(pg_temp.at(4, '20:00')), 0, 'nothing moves the evening before');
-- The last evening's 23:50 runs until 0:10 and an hour is left for it.
insert into public.trip_instance (id, operator_id, service_date, kind, trip_id) values (pg_temp.id('81'), pg_temp.id('1'), pg_temp.today() + 4, 'scheduled', pg_temp.id('67')),
  (pg_temp.id('82'), pg_temp.id('1'), pg_temp.today() + 4, 'scheduled', pg_temp.id('61'));
savepoint night;
select is(private.move_timetable_follows(pg_temp.at(5, '0:05')), 4, 'at midnight the follows move, except of the trip that may still be on its way');
select is(pg_temp.follows('f1'), '07:35/22/10 09:00/21/7 x23:50/21/5', 'moved, ended where the new trip does not stop or none takes over');
select results_eq($$ select trigger::text, notify_passed, schedule::text, weekdays::integer, muted_until > now() from public.subscription where device_id = pg_temp.id('f1') and stop_id = pg_temp.id('22') $$,
  $$ values ('minutes', true, 'weekdays', 3, true) $$, 'with the same settings');
select is(pg_temp.follows('f2'), '09:00/21/5 x12:00/22/5', 'one that is there already stays one; a single day before is left alone');
select is(pg_temp.notices('f1'), null, 'no notice at night');
select is((select array_agg(distinct to_char(send_at at time zone 'Asia/Tokyo', 'HH24:MI')) from private.follow_notice_later where device_id = pg_temp.id('f1')), array['07:00'], 'they wait for the morning');
select is(private.move_timetable_follows(pg_temp.at(5, '1:05')), 0, 'the late trip is given an hour');
select is(private.move_timetable_follows(pg_temp.at(5, '1:15')), 1, 'then its follow moves, though it never began');
select is(pg_temp.follows('f1'), '07:35/22/10 09:00/21/7 23:55/21/5', 'to 23:55');
select is(private.move_timetable_follows(pg_temp.at(5, '6:55')), 0, 'nothing more to move');
select is(pg_temp.notices('f1'), null, 'still quiet');
select is(private.move_timetable_follows(pg_temp.at(5, '7:00')), 0, 'at seven');
select is(pg_temp.notices('f1'), 'ended/trip_removed/21/64800 ended/trip_removed/23/28320 moved/trip_removed/21/85800/86100 moved/trip_removed/22/27720/28020', 'the rider is told, with both times at the stop');
select is((select count(*) from public.follow_notice n join public.subscription s on s.id = n.new_subscription_id and s.trip_id = n.new_trip_id where n.device_id = pg_temp.id('f1')), 2::bigint,
  'and which follow it is now');
select is(pg_temp.notices('f2'), 'moved/trip_removed/21/43200/32400', 'also the rider who has it already');
select is((select count(*) from private.follow_notice_later), 0::bigint, 'nothing waits any more');
select is(private.move_timetable_follows(pg_temp.at(5, '7:05')), 0, 'told once');
select is((select count(*) from public.follow_notice where operator_id = pg_temp.id('1')), 5::bigint, 'five notices in all');
-- A phone that was offline still sends a follow of the old trip.
select pg_temp.as_rider('f2');
select public.follow_stop(pg_temp.id('22'), 'trip', p_trip_id => pg_temp.id('61'));
reset role;
select pg_temp.as_job();
select is(private.move_timetable_follows(pg_temp.at(6, '12:00')), 1, 'a late follow of an old trip moves too');
select is(pg_temp.notices('f2'), 'moved/trip_removed/21/43200/32400 moved/trip_removed/22/27720/28020', 'and by day the rider is told at once');
select is((select follows_moved_at from public.timetable_draft where id = pg_temp.id('72')), null, 'it is not over yet');
select private.move_timetable_follows(pg_temp.at(9, '0:05'));
select ok((select follows_moved_at is not null from public.timetable_draft where id = pg_temp.id('72')), 'after three more days it is');
select is(pg_temp.weekly(), '07:35', 'and the weekly shift lets go of the old trips');
rollback to night;

-- A rider of an early bus hears before the first alert; a bus still on its way holds up its follows only until the new one is near.
savepoint early;
select private.move_timetable_follows(pg_temp.at(5, '1:55'));
select is((select count(*) from private.follow_notice_later where send_at <> pg_temp.at(5, '7:00')), 0::bigint, 'nobody is told earlier than the first alert of that day needs');
rollback to early;
update public.subscription set schedule = 'service_days', weekdays = null where stop_id = pg_temp.id('22') and device_id = pg_temp.id('f1');
update public.trip_instance set status = 'active', started_at = pg_temp.at(5, '0:01') where id = pg_temp.id('82');
update public.trip set start_time = 15000 where operator_id = pg_temp.id('1') and start_time = 27300 and id <> pg_temp.id('65');
select private.move_timetable_follows(pg_temp.at(5, '1:20'));
select is((select count(*) from public.subscription where trip_id = pg_temp.id('61')), 2::bigint, 'the bus is still on its way');
select private.move_timetable_follows(pg_temp.at(5, '1:55'));
select is((select count(*) from public.subscription where trip_id = pg_temp.id('61')), 0::bigint, 'the new one leaves at 4:10: its follows move from 1:50 on');
select is((select to_char(send_at at time zone 'Asia/Tokyo', 'HH24:MI') from private.follow_notice_later where device_id = pg_temp.id('f1') and notice ->> 'kind' = 'moved' and notice ->> 'stop_id' = pg_temp.id('22')::text),
  '03:57', '15 minutes before the first alert');
delete from public.subscription where device_id = pg_temp.id('f1') and stop_id = pg_temp.id('22');
select private.move_timetable_follows(pg_temp.at(5, '7:00'));
select is((select count(*) from public.follow_notice where device_id = pg_temp.id('f1') and stop_id = pg_temp.id('22')), 0::bigint, 'no word about a follow the rider removed since');
rollback to night;

-- A trip that somebody lets run on keeps its follows.
update public.service_calendar set end_date = pg_temp.today() + 50 where id = (select service_calendar_id from public.trip where id = pg_temp.id('61'));
select is(private.move_timetable_follows(pg_temp.at(5, '12:00')), 0, 'the old trips were extended by hand: nothing moves');
rollback to night;
-- A phone with as many follows as it may have
insert into public.subscription (operator_id, device_id, scope, stop_id, trip_id) select pg_temp.id('1'), pg_temp.id('f1'), 'stop', pg_temp.id('21'), null from generate_series(1, 95);
select lives_ok($$ select private.move_timetable_follows(pg_temp.at(5, '12:00')) $$, 'a full list of follows is no problem');
select is(private.timetable_plan_limits(pg_temp.id('1'), jsonb_build_object('stops', '[]'::jsonb, 'routes', '[]'::jsonb, 'trips', '[]'::jsonb, 'patterns', '[]'::jsonb, 'days', '[]'::jsonb, 'calendars', '[]'::jsonb,
    'pairs', (select jsonb_agg(jsonb_build_object('trip_id', pg_temp.id('61'), 'trip', n)) from generate_series(1, 198) n))) -> 0 ->> 'limit', 'trips_per_weekly_shift', 'a weekly shift with too many trips is said in the preview');
select ok(not has_function_privilege('authenticated', 'private.move_timetable_follows(timestamptz)', 'execute') and not has_function_privilege('authenticated', 'private.move_follow(uuid, uuid)', 'execute')
      and not has_table_privilege('authenticated', 'private.follow_notice_later', 'select'), 'the parts are not for clients');

select * from finish();
rollback;
