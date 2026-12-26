-- The changeover where it is less simple (server#487): loops, early buses,
-- shifts changed between two drafts, errors with one operator's data.
begin;
create extension if not exists pgtap with schema extensions;
select plan(49);

create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Tokyo')::date $$;
create function pg_temp.at(p_days integer, p_time interval) returns timestamptz language sql stable as $$ select (pg_temp.today() + p_days + p_time) at time zone 'Asia/Tokyo' $$;
create function pg_temp.id(p text) returns uuid language sql immutable as $$ select ('d4880000-0000-4000-8000-' || lpad(p, 12, '0'))::uuid $$;
create or replace function private.timetable_changeover_ready() returns boolean language sql immutable set search_path = '' as $$ select true $$;
insert into public.national_holiday (date, name) values ('2099-01-01', '{"ja": "元日"}') on conflict do nothing;

insert into auth.users (id, is_anonymous) values (pg_temp.id('e1'), false), (pg_temp.id('f1'), true), (pg_temp.id('f2'), true);
insert into public.device (id) values (pg_temp.id('f1')), (pg_temp.id('f2'));
-- Two operators with the same timetable: 1 and 2, IDs with that number in front.
insert into public.operator (id, slug, name, default_visibility) select pg_temp.id(o), 'edges-' || o, '{"ja": "O"}', 'public' from unnest(array['1', '2']) o;
insert into public.staff_role (operator_id, user_id, role) select pg_temp.id(o), pg_temp.id('e1'), 'owner' from unnest(array['1', '2']) o;
insert into public.vehicle (id, operator_id, name) values (pg_temp.id('1b1'), pg_temp.id('1'), 'Bus 1');
insert into public.stop (id, operator_id, name, location)
select pg_temp.id(o || '2' || n), pg_temp.id(o), jsonb_build_object('ja', '停' || n), 'SRID=4326;POINT(135 35)' from unnest(array['1', '2']) o, generate_series(1, 4) n;
insert into public.route (id, operator_id, name) select pg_temp.id(o || '3'), pg_temp.id(o), '{"ja": "循環"}' from unnest(array['1', '2']) o;
-- 4 a loop of an hour: 1, 2, 3, 1. 5 a line: 1, 2, 4.
insert into public.trip_pattern (id, operator_id, route_id, name, direction) select pg_temp.id(o || p), pg_temp.id(o), pg_temp.id(o || '3'), p, p::integer - 4 from unnest(array['1', '2']) o, unnest(array['4', '5']) p;
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select pg_temp.id(o), pg_temp.id(o || p), n, pg_temp.id(o || '2' || s), a, a from unnest(array['1', '2']) o,
  (values ('4', 1, '1', 0), ('4', 2, '2', 1200), ('4', 3, '3', 2400), ('4', 4, '1', 3600), ('5', 1, '1', 0), ('5', 2, '2', 600), ('5', 3, '4', 1200)) v (p, n, s, a);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays)
select pg_temp.id(o || '6'), pg_temp.id(o), 'daily', 127, pg_temp.today() - 50, pg_temp.today() + 300, false from unnest(array['1', '2']) o;
-- 71 loop 8:00, 72 loop 9:00 (stays), 73 line 7:32, 74 line 5:30 (nothing takes over), 75 line 14:00 (stays).
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time)
select pg_temp.id(o || t), pg_temp.id(o), pg_temp.id(o || p), pg_temp.id(o || '6'), s from unnest(array['1', '2']) o,
  (values ('71', '4', 28800), ('72', '4', 32400), ('73', '5', 27120), ('74', '5', 19800), ('75', '5', 50400)) v (t, p, s);
set constraints all immediate;
set constraints all deferred;

create function pg_temp.as_staff() returns void language sql as $$
  select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', pg_temp.id('e1'), 'role', 'authenticated')::text, true) $$;
create function pg_temp.as_rider(p text) returns void language sql as $$
  select set_config('role', 'authenticated', true), set_config('request.jwt.claims', json_build_object('sub', pg_temp.id(p), 'role', 'authenticated', 'is_anonymous', true)::text, true) $$;
create function pg_temp.as_job() returns void language sql as $$ select set_config('role', 'postgres', true), set_config('request.jwt.claims', '', true) $$;
create function pg_temp.draft(p_id text, p_op text, p_trips jsonb) returns void language sql as $$
  insert into public.timetable_draft (id, operator_id, valid_from, valid_until, source, content)
  select pg_temp.id(p_id), pg_temp.id(p_op), pg_temp.today() + 5, pg_temp.today() + 100, 'template', jsonb_build_object('version', 1,
    'stops', (select jsonb_agg(jsonb_build_object('key', n::text, 'name', jsonb_build_object('ja', '停' || n), 'stop_id', pg_temp.id(p_op || '2' || n)) order by n) from generate_series(1, 4) n),
    'routes', jsonb_build_array(jsonb_build_object('key', 'r', 'name', '{"ja": "循環"}'::jsonb, 'route_id', pg_temp.id(p_op || '3'))),
    'days', '[{"key": "d", "name": "毎日", "weekdays": 127, "holidays": "weekday"}]'::jsonb,
    'trips', (select jsonb_agg('{"route": "r", "days": "d"}'::jsonb || jsonb_build_object('stops', t.v, 'direction', case when t.v -> -1 ->> 0 = '4' then 1 else 0 end) order by t.n) from jsonb_array_elements(p_trips) with ordinality t (v, n))) $$;
create function pg_temp.apply(p text) returns jsonb language sql volatile as $$
  update public.timetable_draft set answers = (select coalesce(jsonb_object_agg(c ->> 'id', true), '{}') from jsonb_array_elements(public.preview_timetable_draft(pg_temp.id(p)) -> 'checks') c
    where c ->> 'level' = 'question') where id = pg_temp.id(p);
  select public.apply_timetable_draft(pg_temp.id(p), public.preview_timetable_draft(pg_temp.id(p)) ->> 'fingerprint') $$;
create function pg_temp.trip(p uuid) returns text language sql stable as $$
  select case when c.end_date < pg_temp.today() + 5 then 'x' else '' end || to_char(make_interval(secs => t.start_time), 'HH24:MI')
    from public.trip t join public.service_calendar c on c.id = t.service_calendar_id where t.id = p $$;
create function pg_temp.pairs(p text) returns text language sql volatile as $$
  select string_agg(concat_ws('>', right(x ->> 'trip_id', 2), x ->> 'trip', x ->> 'minutes'), ' ' order by x ->> 'trip_id')
    from jsonb_array_elements(public.preview_timetable_draft(pg_temp.id(p)) -> 'pairs') x $$;
create function pg_temp.day(p integer) returns text language sql stable as $$
  select string_agg(pg_temp.trip(tt.trip_id), ' ' order by pg_temp.trip(tt.trip_id))
    from public.planned_shift ps join public.planned_shift_timetable_trip tt on tt.planned_shift_id = ps.id
   where ps.operator_id = pg_temp.id('1') and ps.service_date = pg_temp.today() + p $$;
create function pg_temp.follow(p_stop text, p_trip text) returns void language sql as $$
  select public.follow_stop(pg_temp.id(p_stop), 'trip', p_trip_id => pg_temp.id(p_trip), p_trigger_value => 30) $$;

-- Pairs at the first stop both serve ------------------------------------------------
select pg_temp.draft('81', '1', '[[["1", "8:10"], ["2", "8:30"], ["3", "8:50"], ["1", "9:10"]], [["1", "9:00"], ["2", "9:20"], ["3", "9:40"], ["1", "10:00"]],
  [["1", "7:52"], ["2", "7:55"], ["4", "8:05"]], [["1", "14:00"], ["2", "14:10"], ["4", "14:20"]]]');
select pg_temp.as_staff();
select is(pg_temp.pairs('81'), '71>0>10', 'a loop goes on with the loop ten minutes later, not with the one that starts where it ends; 20 minutes at the first stop is too far, though the second is near');
select pg_temp.as_job();
update public.timetable_draft set content = jsonb_set(jsonb_set(content, '{trips,2,stops,0,1}', '"7:40"'), '{trips,2,stops,1,1}', '"7:50"') where id = pg_temp.id('81');
select pg_temp.as_staff();
select is(pg_temp.pairs('81'), '71>0>10 73>2>8', 'eight minutes is near enough');
select pg_temp.as_job();

-- Shifts changed after a timetable was applied --------------------------------------
select pg_temp.as_staff();
select public.save_weekly_shift(pg_temp.id('1'), 127, 18000, 68400, p_user_id => pg_temp.id('e1'), p_vehicle_id => pg_temp.id('1b1'), p_trip_ids => array[pg_temp.id('171'), pg_temp.id('173')]);
select isnt(pg_temp.apply('81'), null, 'applied');
select is(pg_temp.day(7), '07:40 08:10', 'the shift has the new trips');
update public.planned_shift set note = 'changed since' where operator_id = pg_temp.id('1') and service_date = pg_temp.today() + 7;
select public.save_weekly_shift(pg_temp.id('1'), 127, 25200, 36000, p_trip_ids => array[(select id from public.trip where operator_id = pg_temp.id('1') and start_time = 27600)]);
select pg_temp.as_job();
create temp table made as select w.id from public.weekly_shift w where w.operator_id = pg_temp.id('1') order by w.created_at desc, w.start_time desc limit 1;
create function pg_temp.weekly(p uuid) returns text language sql stable as $$
  select string_agg(pg_temp.trip(trip_id), ' ' order by pg_temp.trip(trip_id)) from public.weekly_shift_trip where weekly_shift_id = p $$;
savepoint applied_once;
select pg_temp.as_staff();
select public.take_back_timetable_draft(pg_temp.id('81'));
select pg_temp.as_job();
select is(pg_temp.day(7), '07:32 08:00', 'taken back: a day changed since has its old trips again');
select is((select note from public.planned_shift where operator_id = pg_temp.id('1') and service_date = pg_temp.today() + 7 and note is not null), 'changed since', 'and stays as changed');
rollback to applied_once;
-- A corrected draft: 7:42 for 7:40, the rest as before.
select pg_temp.draft('82', '1', '[[["1", "8:10"], ["2", "8:30"], ["3", "8:50"], ["1", "9:10"]], [["1", "9:00"], ["2", "9:20"], ["3", "9:40"], ["1", "10:00"]],
  [["1", "7:42"], ["2", "7:52"], ["4", "8:02"]], [["1", "14:00"], ["2", "14:10"], ["4", "14:20"]]]');
select pg_temp.as_staff();
select is(public.preview_timetable_draft(pg_temp.id('82')) -> 'shifts' -> 'lost', '[]'::jsonb, 'no shift loses a trip');
select is(jsonb_array_length(pg_temp.apply('82') -> 'taken_back'), 1, 'corrected');
select pg_temp.as_job();
select is(pg_temp.day(7), '07:42 07:42 08:10', 'the day changed since has the corrected trips, and the other shift of that day');
select is((select count(*) from public.weekly_shift_trip wt join public.trip t on t.id = wt.trip_id where wt.operator_id = pg_temp.id('1') and t.start_time = 27720), 2::bigint,
  'also the weekly shift made for the new timetable');
rollback to applied_once;
select pg_temp.draft('83', '1', '[[["1", "8:10"], ["2", "8:30"], ["3", "8:50"], ["1", "9:10"]], [["1", "9:00"], ["2", "9:20"], ["3", "9:40"], ["1", "10:00"]],
  [["1", "14:00"], ["2", "14:10"], ["4", "14:20"]]]');
select pg_temp.as_staff();
select is(jsonb_path_query_array(public.preview_timetable_draft(pg_temp.id('83')), '$.shifts.lost[*].start_time'), '[27600]'::jsonb, 'a shift whose new trip is gone again is said in the preview');
select pg_temp.as_job();
rollback to applied_once;

-- The 7:40 is taken from the first weekly shift, which keeps the old 7:32: it is the other shift's now.
delete from public.weekly_shift_trip wt using public.trip t where t.id = wt.trip_id and t.operator_id = pg_temp.id('1') and t.start_time = 27600 and wt.weekly_shift_id <> (select id from made);
select private.fill_planned_shifts(pg_temp.id('1'));
select pg_temp.draft('84', '1', '[[["1", "8:10"], ["2", "8:30"], ["3", "8:50"], ["1", "9:10"]], [["1", "9:00"], ["2", "9:20"], ["3", "9:40"], ["1", "10:00"]],
  [["1", "7:42"], ["2", "7:52"], ["4", "8:02"]], [["1", "14:00"], ["2", "14:10"], ["4", "14:20"]]]');
select pg_temp.draft('85', '1', '[[["1", "8:10"], ["2", "8:30"], ["3", "8:50"], ["1", "9:10"]], [["1", "9:00"], ["2", "9:20"], ["3", "9:40"], ["1", "10:00"]],
  [["1", "7:43"], ["2", "7:53"], ["4", "8:03"]], [["1", "14:00"], ["2", "14:10"], ["4", "14:20"]]]');
select pg_temp.as_staff();
select isnt(pg_temp.apply('84'), null, 'corrected after a trip was given to another shift');
select pg_temp.as_job();
select is(pg_temp.weekly((select id from made)), '07:42', 'the other shift has the corrected trip');
select is((select count(*) from public.weekly_shift_trip wt join public.trip t on t.id = wt.trip_id where t.operator_id = pg_temp.id('1') and t.start_time = 27720), 1::bigint, 'and only that one');
savepoint corrected;
-- Given back to the first shift: a further correction keeps it there.
insert into public.weekly_shift_trip (operator_id, weekly_shift_id, trip_id)
select w.operator_id, w.id, t.id from public.weekly_shift w join public.trip t on t.operator_id = w.operator_id and t.start_time = 27720 where w.operator_id = pg_temp.id('1') and w.id <> (select id from made);
select pg_temp.as_staff();
select isnt(pg_temp.apply('85'), null, 'corrected after it was given back');
select pg_temp.as_job();
select is((select count(*) from public.weekly_shift_trip wt join public.trip t on t.id = wt.trip_id where t.operator_id = pg_temp.id('1') and t.start_time = 27780), 2::bigint, 'the first shift has it again');
rollback to corrected;
select pg_temp.as_staff();
select isnt(pg_temp.apply('85'), null, 'corrected once more');
select pg_temp.as_job();
select is((select array_agg(wt.weekly_shift_id) from public.weekly_shift_trip wt join public.trip t on t.id = wt.trip_id where t.operator_id = pg_temp.id('1') and t.start_time = 27780), array[(select id from made)],
  'still only that one');
rollback to applied_once;
-- A day of the shift made for the new timetable, changed by hand: the same trip as the shift, though 7:33 is nearer to the old one.
update public.planned_shift set note = 'by hand' where operator_id = pg_temp.id('1') and service_date = pg_temp.today() + 9 and weekly_shift_id = (select id from made);
select pg_temp.draft('86', '1', '[[["1", "8:10"], ["2", "8:30"], ["3", "8:50"], ["1", "9:10"]], [["1", "9:00"], ["2", "9:20"], ["3", "9:40"], ["1", "10:00"]],
  [["1", "7:40"], ["2", "7:50"], ["4", "8:05"]], [["1", "7:33"], ["2", "7:43"], ["4", "7:53"]], [["1", "14:00"], ["2", "14:10"], ["4", "14:20"]]]');
create function pg_temp.made_day() returns text language sql stable as $$
  select string_agg(pg_temp.trip(tt.trip_id), ' ' order by pg_temp.trip(tt.trip_id)) from public.planned_shift ps join public.planned_shift_timetable_trip tt on tt.planned_shift_id = ps.id
   where ps.weekly_shift_id = (select id from made) and ps.service_date = pg_temp.today() + 9 $$;
savepoint by_hand;
select pg_temp.as_staff();
select isnt(pg_temp.apply('86'), null, 'corrected with a trip in between');
select pg_temp.as_job();
select is(pg_temp.made_day() || ', ' || pg_temp.weekly((select id from made)), '07:40, 07:40', 'the day and its shift have the same trip');
rollback to by_hand;
select pg_temp.as_staff();
select public.take_back_timetable_draft(pg_temp.id('81'));
select pg_temp.as_job();
select is(pg_temp.made_day(), null, 'taken back: it doesn''t get an old trip that another shift has');
rollback to applied_once;

-- Pairs: trips that only meet, and a loop the other way round -------------------------
select pg_temp.as_staff();
select public.take_back_timetable_draft(pg_temp.id('81'));
select pg_temp.as_job();
select pg_temp.draft('87', '1', '[[["2", "7:44"], ["4", "7:54"]], [["1", "7:40"], ["2", "7:50"], ["4", "8:00"]]]');
select pg_temp.as_staff();
select is((select x ->> 'trip' from jsonb_array_elements(public.preview_timetable_draft(pg_temp.id('87')) -> 'pairs') x where x ->> 'trip_id' = pg_temp.id('173')::text), '0', 'the nearest at the first shared stop, if they go on together');
select pg_temp.as_job();
update public.timetable_draft set content = jsonb_set(jsonb_set(content, '{trips,0,stops}', '[["2", "7:44"], ["3", "7:54"]]'), '{trips,0,direction}', '1') where id = pg_temp.id('87');
select pg_temp.as_staff();
select is((select x ->> 'trip' from jsonb_array_elements(public.preview_timetable_draft(pg_temp.id('87')) -> 'pairs') x where x ->> 'trip_id' = pg_temp.id('173')::text), '1', 'not trips that only meet at one stop');
select pg_temp.as_job();
select pg_temp.draft('88', '1', '[[["1", "8:02"], ["3", "8:22"], ["2", "8:42"], ["1", "9:02"]], [["1", "8:05"], ["2", "8:25"], ["3", "8:45"], ["1", "9:05"]]]');
update public.timetable_draft set content = jsonb_set(jsonb_set(content, '{trips,0,direction}', 'null'), '{trips,1,direction}', 'null') where id = pg_temp.id('88');
select pg_temp.as_staff();
select is((select x ->> 'trip' from jsonb_array_elements(public.preview_timetable_draft(pg_temp.id('88')) -> 'pairs') x where x ->> 'trip_id' = pg_temp.id('171')::text), '1', 'without directions: the loop the same way round');
select pg_temp.as_job();
rollback to applied_once;

-- Riders -----------------------------------------------------------------------------
select pg_temp.as_rider('f1');
select pg_temp.follow('121', '174');
select pg_temp.follow('121', '173');
select public.follow_stop(pg_temp.id('122'), 'trip', p_trip_id => pg_temp.id('174'), p_trigger_value => 30, p_schedule => 'weekdays',
  p_weekdays => (127 - (1 << (extract(isodow from pg_temp.today() + 5)::integer - 1)))::smallint);
select pg_temp.as_job();
savepoint riders;
select is(private.move_timetable_follows(pg_temp.at(5, '0:05')), 3, 'moved or ended in the night');
select is((select to_char(send_at at time zone 'Asia/Tokyo', 'HH24:MI') from private.follow_notice_later where notice ->> 'trip_id' = pg_temp.id('174')::text and notice ->> 'stop_id' = pg_temp.id('121')::text),
  '04:45', 'a 5:30 bus that is gone: the rider hears 15 minutes before the alert that doesn''t come');
select is((select to_char(send_at at time zone 'Asia/Tokyo', 'HH24:MI') from private.follow_notice_later where notice ->> 'stop_id' = pg_temp.id('122')::text),
  '07:00', 'but not for a day they don''t follow');
rollback to riders;
-- An editor pairs the 5:30 with the 8:10: the alert for the old one was due first.
update public.timetable_draft set changes = jsonb_set(changes, '{pairs}', changes -> 'pairs' || jsonb_build_array(jsonb_build_object('from', pg_temp.id('174'), 'trip', 0, 'minutes', 160,
  'to', (select t.id from public.trip t where t.operator_id = pg_temp.id('1') and t.start_time = 29400)))) where id = pg_temp.id('81');
select private.move_timetable_follows(pg_temp.at(5, '0:05'));
select is((select concat_ws(' ', notice ->> 'kind', to_char(send_at at time zone 'Asia/Tokyo', 'HH24:MI')) from private.follow_notice_later where notice ->> 'trip_id' = pg_temp.id('174')::text and notice ->> 'stop_id' = pg_temp.id('121')::text),
  'moved 04:45', 'a much later bus takes over: told before the alert of the old one');
rollback to riders;
-- Late, in the second night.
select private.move_timetable_follows(pg_temp.at(5, '12:00'));
select pg_temp.as_rider('f2');
select pg_temp.follow('124', '173');
select pg_temp.as_job();
select private.move_timetable_follows(pg_temp.at(6, '2:00'));
select is((select send_at from private.follow_notice_later where device_id = pg_temp.id('f2')), pg_temp.at(6, '7:00'), 'a late follow waits for the next morning too');
rollback to riders;

-- Two follows become one: what either would have told still comes.
create temp table target as select t.id from public.trip t where t.operator_id = pg_temp.id('1') and t.start_time = 27600;
grant select on target to authenticated;
select pg_temp.as_rider('f1');
select public.follow_stop(pg_temp.id('121'), 'trip', p_trip_id => (select id from target), p_trigger_value => 30);
select pg_temp.as_job();
update public.subscription set muted_until = now() + interval '30 days' where trip_id = (select id from target);
update public.subscription set notify_passed = true where trip_id = pg_temp.id('173') and device_id = pg_temp.id('f1');
savepoint two;
select private.move_timetable_follows(pg_temp.at(5, '12:00'));
select results_eq($$ select muted_until, notify_passed from public.subscription where device_id = pg_temp.id('f1') and stop_id = pg_temp.id('121') $$,
  $$ values (null::timestamptz, true) $$, 'one paused, one not: not paused, with word when the bus has passed');
rollback to two;
update public.subscription set muted_until = now() + interval '20 days' where trip_id = pg_temp.id('173') and device_id = pg_temp.id('f1');
select private.move_timetable_follows(pg_temp.at(5, '12:00'));
select is((select muted_until from public.subscription where device_id = pg_temp.id('f1') and stop_id = pg_temp.id('121')), now() + interval '20 days', 'both paused: until the earlier end');
rollback to riders;

-- An error with one operator's data --------------------------------------------------
select pg_temp.draft('91', '2', (select jsonb_agg(t -> 'stops') from public.timetable_draft d, jsonb_array_elements(d.content -> 'trips') t where d.id = pg_temp.id('81')));
select pg_temp.as_staff();
select isnt(pg_temp.apply('91'), null, 'the other operator applies the same');
select pg_temp.as_rider('f2');
select pg_temp.follow('221', '273');
select pg_temp.as_job();
create function pg_temp.fail() returns trigger language plpgsql as $$ begin if new.operator_id = pg_temp.id('1') then raise exception 'broken'; end if; return new; end $$;
create trigger fail before insert on public.subscription for each row execute function pg_temp.fail();
set local client_min_messages = error;
select is(private.move_timetable_follows(pg_temp.at(5, '12:00')), 1, 'the first operator''s data fails, the second one''s follow moves');
select is((select pg_temp.trip(trip_id) from public.subscription where device_id = pg_temp.id('f2')), '07:40', 'to the new trip');
select is((select count(*) from public.subscription where device_id = pg_temp.id('f1')), 3::bigint, 'and the first one''s are all still there');
drop trigger fail on public.subscription;
select is(private.move_timetable_follows(pg_temp.at(5, '12:05')), 3, 'they follow when it works again');
rollback to riders;
-- Notices: one that can't be written doesn't hold up the rest.
select private.move_timetable_follows(pg_temp.at(5, '0:05'));
create function pg_temp.fail_notice() returns trigger language plpgsql as $$ begin if new.trip_id = pg_temp.id('173') then raise exception 'broken'; end if; return new; end $$;
create trigger fail before insert on public.follow_notice for each row execute function pg_temp.fail_notice();
set local client_min_messages = error;
select private.move_timetable_follows(pg_temp.at(5, '7:00'));
select is((select count(*) from public.follow_notice where device_id = pg_temp.id('f1')), 2::bigint, 'the others are told');
select is((select count(*) from private.follow_notice_later), 1::bigint, 'and that one is tried again');
drop trigger fail on public.follow_notice;
select private.move_timetable_follows(pg_temp.at(5, '7:05'));
select is((select count(*) from public.follow_notice where device_id = pg_temp.id('f1')), 3::bigint, 'until it works');
rollback to riders;

-- A first timetable: nothing before it --------------------------------------------------
delete from public.weekly_shift where operator_id = pg_temp.id('2');
delete from public.trip where operator_id = pg_temp.id('2');
select pg_temp.draft('92', '2', '[[["1", "8:10"], ["2", "8:30"], ["3", "8:50"]]]');
select pg_temp.draft('93', '2', '[[["1", "8:15"], ["2", "8:35"], ["3", "8:55"]]]');
select pg_temp.as_staff();
select isnt(pg_temp.apply('92'), null, 'a first timetable');
select public.save_weekly_shift(pg_temp.id('2'), 127, 25200, 36000, p_trip_ids => array[(select id from public.trip where operator_id = pg_temp.id('2'))]);
select pg_temp.as_job();
create function pg_temp.days2() returns bigint language sql stable as $$ select count(*) from public.planned_shift_timetable_trip tt join public.trip t on t.id = tt.trip_id where t.operator_id = pg_temp.id('2') $$;
create temp table before as select pg_temp.days2() as n;
select cmp_ok((select n from before), '>', 0::bigint, 'with shifts');
select pg_temp.as_staff();
select isnt(pg_temp.apply('93'), null, 'corrected');
select pg_temp.as_job();
select is(pg_temp.days2(), (select n from before), 'the shifts have the corrected trip on as many days');
select is((select pg_temp.trip(trip_id) from public.weekly_shift_trip where operator_id = pg_temp.id('2')), '08:15', 'and the weekly shift too');

-- Kinds of day with single dates only: a shift stays with its own.
select pg_temp.as_staff();
select public.take_back_timetable_draft(pg_temp.id('93'));
select pg_temp.as_job();
delete from public.weekly_shift where operator_id = pg_temp.id('2');
select pg_temp.draft(d, '2', '[[["1", "16:00"], ["2", "16:20"], ["3", "16:40"]], [["1", "16:00"], ["2", "16:20"], ["3", "16:40"]]]') from unnest(array['94', '95']) d;
update public.timetable_draft set content = jsonb_set(jsonb_set(jsonb_set(content, '{trips,1,days}', '"e"'), '{trips,1,stops,2,1}', case id when pg_temp.id('95') then '"16:42"' else '"16:40"' end::jsonb), '{days}', jsonb_build_array(
    jsonb_build_object('key', 'd', 'name', 'お盆', 'weekdays', 0, 'holidays', 'weekday', 'extra', jsonb_build_array(jsonb_build_object('from', pg_temp.today() + 7, 'to', pg_temp.today() + 7))),
    jsonb_build_object('key', 'e', 'name', '年末', 'weekdays', 0, 'holidays', 'weekday', 'extra', jsonb_build_array(jsonb_build_object('from', pg_temp.today() + 8, 'to', pg_temp.today() + 8)))))
 where id in (pg_temp.id('94'), pg_temp.id('95'));
create function pg_temp.dates2() returns text language sql stable as $$ select string_agg((ps.service_date - pg_temp.today())::text, ' ') from public.planned_shift ps join public.planned_shift_timetable_trip tt on tt.planned_shift_id = ps.id where ps.operator_id = pg_temp.id('2') $$;
select pg_temp.as_staff();
select isnt(pg_temp.apply('94'), null, 'two kinds of day with single dates');
select public.save_weekly_shift(pg_temp.id('2'), 127, 50400, 64800, p_trip_ids => array[(select t.id from public.trip t join public.service_calendar c on c.id = t.service_calendar_id where t.operator_id = pg_temp.id('2') and c.name = '年末')]);
select pg_temp.as_job();
select is(pg_temp.dates2(), '8', 'the shift has the trip of the second one');
select pg_temp.as_staff();
select isnt(pg_temp.apply('95'), null, 'corrected');
select pg_temp.as_job();
select is(pg_temp.dates2(), '8', 'and still that one');

select ok(not has_function_privilege('authenticated', 'private.timetable_remembered(public.timetable_draft, uuid[])', 'execute'), 'not for clients');

select * from finish();
rollback;
