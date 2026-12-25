-- Weekly plan (20270305100000_weekly_shifts.sql, server#429). An operator of
-- its own in Japan; most checks run the job at a fixed moment, Monday
-- 2026-11-16 06:00 JST, so the filled days are 16 to 29 November. Monday the
-- 23rd is a national holiday.
begin;
create extension if not exists pgtap with schema extensions;
select plan(82);

create function pg_temp.i(n integer) returns uuid language sql immutable as
  $$ select ('a9000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid $$;
create function pg_temp.at(t text) returns timestamptz language sql immutable as
  $$ select (t || '+09')::timestamptz $$;
create function pg_temp.fill(t text default '2026-11-16 06:00') returns void language sql as
  $$ select private.fill_planned_shifts(pg_temp.i(1), pg_temp.at(t)) $$;
-- The filled days of a weekly shift, as day numbers.
create function pg_temp.days(n integer) returns integer[] language sql stable as
  $$ select array_agg(extract(day from service_date)::integer order by service_date) from public.planned_shift where weekly_shift_id = pg_temp.i(n) $$;
create function pg_temp.ps(n integer, d date) returns public.planned_shift language sql stable as
  $$ select ps from public.planned_shift ps where weekly_shift_id = pg_temp.i(n) and service_date = d $$;
-- Trips of a filled day: linked ones and those still to come, by number.
create function pg_temp.linked(n integer, d date) returns integer[] language sql stable as $$
  select array_agg(right(ti.trip_id::text, 3)::integer order by ti.trip_id)
    from public.planned_shift ps join public.planned_shift_trip x on x.planned_shift_id = ps.id
    join public.trip_instance ti on ti.id = x.trip_instance_id
   where ps.weekly_shift_id = pg_temp.i(n) and ps.service_date = d $$;
create function pg_temp.waiting(n integer, d date) returns integer[] language sql stable as $$
  select array_agg(right(x.trip_id::text, 3)::integer order by x.trip_id)
    from public.planned_shift ps join public.planned_shift_timetable_trip x on x.planned_shift_id = ps.id
   where ps.weekly_shift_id = pg_temp.i(n) and ps.service_date = d $$;
create function pg_temp.bus(n integer, d date) returns uuid language sql stable as
  $$ select vehicle_id from public.trip_instance where trip_id = pg_temp.i(n) and service_date = d $$;
create function pg_temp.as_user(n integer) returns void language sql as
  $$ select set_config('request.jwt.claims', json_build_object('sub', pg_temp.i(n), 'role', 'authenticated')::text, true) $$;

insert into auth.users (id, email) values
  (pg_temp.i(91), 'editor-90@example.test'), (pg_temp.i(92), 'driver-90@example.test'),
  (pg_temp.i(93), 'driver2-90@example.test'), (pg_temp.i(94), 'other-90@example.test');
insert into public.operator (id, slug, name, timezone) values
  (pg_temp.i(1), 'weekly-test', '{"ja": "週"}', 'Asia/Tokyo'), (pg_temp.i(2), 'weekly-other', '{"ja": "他"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  (pg_temp.i(1), pg_temp.i(91), 'editor'), (pg_temp.i(1), pg_temp.i(92), 'driver'), (pg_temp.i(1), pg_temp.i(93), 'driver'),
  (pg_temp.i(2), pg_temp.i(94), 'owner');
insert into public.vehicle (id, operator_id, name) values
  (pg_temp.i(701), pg_temp.i(1), 'B1'), (pg_temp.i(702), pg_temp.i(1), 'B2'), (pg_temp.i(709), pg_temp.i(2), 'X');
insert into public.route (id, operator_id, name) values (pg_temp.i(101), pg_temp.i(1), '{"ja": "線"}');
insert into public.trip_pattern (id, operator_id, route_id, name) values (pg_temp.i(301), pg_temp.i(1), pg_temp.i(101), 'p');
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays) values
  (pg_temp.i(501), pg_temp.i(1), 'school', 31, '2026-04-01', '2028-03-31', true),
  (pg_temp.i(502), pg_temp.i(1), 'daily', 127, '2026-04-01', '2028-03-31', false);
-- The 19th is off for the school; it runs on Saturday the 21st.
insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type) values
  (pg_temp.i(1), pg_temp.i(501), '2026-11-19', '2026-11-19', 'removed'),
  (pg_temp.i(1), pg_temp.i(501), '2026-11-21', '2026-11-21', 'added');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values
  (pg_temp.i(801), pg_temp.i(1), pg_temp.i(301), pg_temp.i(501), 27000, pg_temp.i(701)),
  (pg_temp.i(802), pg_temp.i(1), pg_temp.i(301), pg_temp.i(502), 30000, null),
  (pg_temp.i(803), pg_temp.i(1), pg_temp.i(301), pg_temp.i(501), 88200, null);

-- 1: Mon–Fri with the school trip. 2: Mon–Fri with a school trip and a daily
-- one. 3: every day without trips. 4: Mondays past midnight, holidays too.
-- 5: three days only.
insert into public.weekly_shift (id, operator_id, weekdays, user_id, vehicle_id, start_time, end_time, with_trips, note, created_at) values
  (pg_temp.i(1), pg_temp.i(1), 31, pg_temp.i(92), pg_temp.i(702), 25200, 43200, true, 'n1', '2026-01-01'),
  (pg_temp.i(2), pg_temp.i(1), 31, pg_temp.i(93), null, 25200, 43200, true, null, '2026-01-02'),
  (pg_temp.i(3), pg_temp.i(1), 127, null, pg_temp.i(701), 46800, 50400, false, null, '2026-01-03');
insert into public.weekly_shift (id, operator_id, weekdays, start_time, end_time, skip_national_holidays, start_date, end_date) values
  (pg_temp.i(4), pg_temp.i(1), 1, 88200, 100800, false, null, null),
  (pg_temp.i(5), pg_temp.i(1), 127, 36000, 39600, true, '2026-11-18', '2026-11-20');
insert into public.weekly_shift_trip (operator_id, weekly_shift_id, trip_id) values
  (pg_temp.i(1), pg_temp.i(1), pg_temp.i(801)),
  (pg_temp.i(1), pg_temp.i(2), pg_temp.i(803)), (pg_temp.i(1), pg_temp.i(2), pg_temp.i(802));

-- ---------------------------------------------------------------------------
-- Which days
-- ---------------------------------------------------------------------------
select private.create_trip_instances('2026-11-16', '2026-11-17', pg_temp.i(1));
select pg_temp.fill();
select is(pg_temp.days(1), array[16, 17, 18, 20, 24, 25, 26, 27], 'with a trip: not on its day off nor the holiday, and not on the extra Saturday');
select is(pg_temp.days(2), array[16, 17, 18, 19, 20, 23, 24, 25, 26, 27], 'as long as one trip runs there is a shift');
select is(pg_temp.days(3), array[16, 17, 18, 19, 20, 21, 22, 24, 25, 26, 27, 28, 29], 'without trips: every chosen day but the holiday');
select is(pg_temp.days(4), array[16, 23], 'holidays too when asked');
select is(pg_temp.days(5), array[18, 19, 20], 'between the first and last day');
select is((select (p.user_id, p.vehicle_id, p.starts_at, p.ends_at, p.note, p.changed_by_hand)::text from pg_temp.ps(1, '2026-11-18') p),
  (select (pg_temp.i(92), pg_temp.i(702), pg_temp.at('2026-11-18 07:00'), pg_temp.at('2026-11-18 12:00'), 'n1'::text, false)::text),
  'person, bus, hours and note come along');
select is((select (p.starts_at, p.ends_at)::text from pg_temp.ps(4, '2026-11-16') p),
  (select (pg_temp.at('2026-11-17 00:30'), pg_temp.at('2026-11-17 04:00'))::text), 'past midnight: the day it starts on');

-- ---------------------------------------------------------------------------
-- Trips
-- ---------------------------------------------------------------------------
select is(pg_temp.linked(1, '2026-11-17'), array[801], 'tomorrow: the trip is linked');
select is(pg_temp.waiting(1, '2026-11-17'), null, '… and no longer waiting');
select is(pg_temp.linked(1, '2026-11-18'), null, 'later: not yet');
select is(pg_temp.waiting(1, '2026-11-18'), array[801], '… it waits');
select is(pg_temp.waiting(2, '2026-11-23'), array[802], 'on the holiday only the daily trip');
select is(pg_temp.bus(801, '2026-11-17'), pg_temp.i(702), 'a trip that usually runs with another bus runs with the one of the shift');
select is(pg_temp.bus(802, '2026-11-17'), null, 'one without a bus stays open to any');

create temporary table before as select * from public.planned_shift where operator_id = pg_temp.i(1);
select pg_temp.fill();
select is_empty('(select * from public.planned_shift where operator_id = pg_temp.i(1)) except (select * from before)', 'again: nothing changes');
select is((select count(*) from public.planned_shift where operator_id = pg_temp.i(1)), (select count(*) from before), '… and nothing is added');

-- The next day through the scheduler job.
select private.create_upcoming_trip_instances(pg_temp.at('2026-11-17 06:00'));
select is(pg_temp.linked(1, '2026-11-18'), array[801], 'the scheduler links the trips of the new day');
select is(pg_temp.days(3), array[16, 17, 18, 19, 20, 21, 22, 24, 25, 26, 27, 28, 29, 30], '… and fills one more day');

-- ---------------------------------------------------------------------------
-- By hand
-- ---------------------------------------------------------------------------
select pg_temp.as_user(91);
set local role authenticated;
update public.planned_shift set user_id = pg_temp.i(93) where weekly_shift_id = pg_temp.i(1) and service_date = '2026-11-20';
delete from public.planned_shift where weekly_shift_id = pg_temp.i(1) and service_date = '2026-11-24';
update public.planned_shift set weekly_shift_id = null, changed_by_hand = false where weekly_shift_id = pg_temp.i(1) and service_date = '2026-11-25';
delete from public.planned_shift_trip x using public.planned_shift ps
 where ps.id = x.planned_shift_id and ps.weekly_shift_id = pg_temp.i(1) and ps.service_date = '2026-11-18';
insert into public.planned_shift (id, operator_id, service_date, starts_at, ends_at, weekly_shift_id, changed_by_hand) values
  (pg_temp.i(601), pg_temp.i(1), '2026-11-27', pg_temp.at('2026-11-27 07:00'), pg_temp.at('2026-11-27 08:00'), pg_temp.i(3), true);
reset role;
select ok((pg_temp.ps(1, '2026-11-20')).changed_by_hand, 'a changed day is marked');
select ok((pg_temp.ps(1, '2026-11-18')).changed_by_hand, 'taking a trip out is a change too');
select ok((pg_temp.ps(1, '2026-11-25')).changed_by_hand, 'the apps cannot take the mark or the origin away');
select is((select weekly_shift_id from public.planned_shift where id = pg_temp.i(601)), null, '… nor claim one');

update public.weekly_shift set vehicle_id = pg_temp.i(701), start_time = 21600 where id = pg_temp.i(1);
select pg_temp.fill('2026-11-17 06:10');
select is((select (p.user_id, p.vehicle_id, p.starts_at)::text from pg_temp.ps(1, '2026-11-20') p),
  (select (pg_temp.i(93), pg_temp.i(702), pg_temp.at('2026-11-20 07:00'))::text), 'the weekly plan does not overwrite a day changed by hand');
select is(pg_temp.linked(1, '2026-11-18'), null, '… nor put the trip back');
select is(pg_temp.days(1), array[16, 17, 18, 20, 25, 26, 27, 30], 'a deleted day does not come back');
select is((select (p.vehicle_id, p.starts_at)::text from pg_temp.ps(1, '2026-11-26') p),
  (select (pg_temp.i(701), pg_temp.at('2026-11-26 06:00'))::text), 'an untouched day follows');
select is((pg_temp.ps(1, '2026-11-16')).vehicle_id, pg_temp.i(702), 'a day that is over does not');

select private.create_upcoming_trip_instances(pg_temp.at('2026-11-19 06:00'));
select is(pg_temp.linked(1, '2026-11-20'), array[801], 'a changed day still gets the trips it was waiting for');
select is(pg_temp.bus(801, '2026-11-20'), pg_temp.i(702), '… on the bus chosen by hand');

-- A driver who began early, before the planned start.
insert into public.shift (operator_id, vehicle_id, vehicle_name, planned_shift_id) values
  (pg_temp.i(1), pg_temp.i(702), 'B2', (pg_temp.ps(2, '2026-11-20')).id);
update public.weekly_shift set vehicle_id = pg_temp.i(701) where id = pg_temp.i(2);
select pg_temp.fill('2026-11-20 06:00');
select is((pg_temp.ps(2, '2026-11-20')).vehicle_id, null, 'a shift somebody has started stays as it is');
select is((pg_temp.ps(2, '2026-11-24')).vehicle_id, pg_temp.i(701), 'the next one follows');

-- ---------------------------------------------------------------------------
-- Timetable changes
-- ---------------------------------------------------------------------------
insert into public.calendar_exception (operator_id, calendar_id, start_date, end_date, type) values
  (pg_temp.i(1), pg_temp.i(501), '2026-11-26', '2026-11-26', 'removed');
select pg_temp.fill('2026-11-20 06:00');
select ok(not (26 = any (pg_temp.days(1))), 'a new day off: no shift any more');
select is(pg_temp.waiting(2, '2026-11-26'), array[802], '… and only the trip that runs');
delete from public.calendar_exception where calendar_id = pg_temp.i(501) and start_date = '2026-11-26';
select pg_temp.fill('2026-11-20 06:00');
select is(pg_temp.waiting(1, '2026-11-26'), array[801], 'day off cancelled: planned again');
delete from public.trip where id = pg_temp.i(801);
select pg_temp.fill('2026-11-20 06:00');
select is(pg_temp.days(1), array[16, 17, 18, 20, 25], 'all its trips are gone from the timetable: no empty shifts');

-- The same trip in two weekly shifts: the older one gets it.
insert into public.weekly_shift (id, operator_id, weekdays, start_time, end_time, with_trips, created_at) values
  (pg_temp.i(6), pg_temp.i(1), 127, 25200, 43200, true, '2026-02-01');
insert into public.weekly_shift_trip (operator_id, weekly_shift_id, trip_id) values (pg_temp.i(1), pg_temp.i(6), pg_temp.i(802));
select private.create_upcoming_trip_instances(pg_temp.at('2026-11-23 06:00'));
select is(pg_temp.linked(2, '2026-11-24'), array[802, 803], 'a trip in two weekly shifts goes to the older one');
select is(pg_temp.linked(6, '2026-11-24'), null, '… and not to the other');
select is(pg_temp.waiting(6, '2026-11-24'), null, '… which does not wait for it');

-- Not begun is what counts, past midnight too.
update public.weekly_shift set note = 'late' where id = pg_temp.i(4);
select pg_temp.fill('2026-11-24 00:10');
select is((pg_temp.ps(4, '2026-11-23')).note, 'late', 'after midnight, yesterday''s shift from 24:30 still follows');
update public.weekly_shift set note = 'too late' where id = pg_temp.i(4);
select pg_temp.fill('2026-11-24 00:40');
select is((pg_temp.ps(4, '2026-11-23')).note, 'late', '… until it begins');
insert into public.weekly_shift (id, operator_id, weekdays, start_time, end_time) values (pg_temp.i(7), pg_temp.i(1), 127, 25200, 43200);
select pg_temp.fill('2026-11-24 09:00');
select is((pg_temp.days(7))[1], 25, 'a day that has begun is not filled, the next one is');

delete from public.staff_role where user_id = pg_temp.i(93);
select is((select user_id from public.weekly_shift where id = pg_temp.i(2)), null, 'a person who left leaves the weekly plan');
select ok(not (pg_temp.ps(2, '2026-11-27')).changed_by_hand, '… and that is no change by hand');

-- One operator's error does not stop the job.
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values
  (pg_temp.i(804), pg_temp.i(1), pg_temp.i(301), pg_temp.i(502), 40000);
alter table public.planned_shift add constraint test_break check (service_date <> '2026-12-08') not valid;
set local client_min_messages = error;
select lives_ok($$ select private.create_upcoming_trip_instances(pg_temp.at('2026-11-25 06:00')) $$, 'a plan that cannot be filled does not stop the scheduler');
set local client_min_messages = notice;
select is((select count(*)::int from public.trip_instance where trip_id = pg_temp.i(804) and service_date = '2026-11-26'), 1, '… which still makes the trips');
select ok(not (8 = any (pg_temp.days(7))), '… (the plan was really not filled)');
alter table public.planned_shift drop constraint test_break;

-- ---------------------------------------------------------------------------
-- What the review found (an operator of its own, same Monday 06:00)
-- ---------------------------------------------------------------------------
insert into public.operator (id, slug, name, timezone) values (pg_temp.i(3), 'weekly-review', '{"ja": "R"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values (pg_temp.i(3), pg_temp.i(91), 'editor');
insert into public.vehicle (id, operator_id, name) values
  (pg_temp.i(731), pg_temp.i(3), 'B1'), (pg_temp.i(732), pg_temp.i(3), 'B2'), (pg_temp.i(733), pg_temp.i(3), 'B3');
insert into public.route (id, operator_id, name) values (pg_temp.i(131), pg_temp.i(3), '{"ja": "線"}');
insert into public.trip_pattern (id, operator_id, route_id, name) values (pg_temp.i(331), pg_temp.i(3), pg_temp.i(131), 'p');
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays) values
  (pg_temp.i(531), pg_temp.i(3), 'daily', 127, '2026-04-01', '2028-03-31', false);
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values
  (pg_temp.i(831), pg_temp.i(3), pg_temp.i(331), pg_temp.i(531), 45000, pg_temp.i(731)),
  (pg_temp.i(832), pg_temp.i(3), pg_temp.i(331), pg_temp.i(531), 50000, pg_temp.i(731));
insert into public.weekly_shift (id, operator_id, weekdays, start_time, end_time, vehicle_id, with_trips) values
  (pg_temp.i(31), pg_temp.i(3), 127, 43200, 64800, null, true), (pg_temp.i(32), pg_temp.i(3), 127, 43200, 64800, pg_temp.i(731), true);
insert into public.weekly_shift_trip (operator_id, weekly_shift_id, trip_id) values
  (pg_temp.i(3), pg_temp.i(31), pg_temp.i(831)), (pg_temp.i(3), pg_temp.i(32), pg_temp.i(832));
create function pg_temp.fill3(t text default '2026-11-16 06:00') returns void language sql as
  $$ select private.fill_planned_shifts(pg_temp.i(3), pg_temp.at(t)) $$;
select private.create_trip_instances('2026-11-16', '2026-11-17', pg_temp.i(3));
select pg_temp.fill3();
select is(pg_temp.bus(831, '2026-11-16'), null, 'no bus in the weekly plan yet: the usual one');
update public.weekly_shift set vehicle_id = pg_temp.i(732) where id = pg_temp.i(31);
select pg_temp.fill3();
select is(array[pg_temp.bus(831, '2026-11-16'), pg_temp.bus(831, '2026-11-17')], array[pg_temp.i(732), pg_temp.i(732)],
  'the weekly plan gets a bus: trips linked before run on it too');

update public.trip set vehicle_id = pg_temp.i(733) where id = pg_temp.i(832);
select pg_temp.fill3();
select is(pg_temp.bus(832, '2026-11-17'), pg_temp.i(731), 'the usual bus changed in the timetable: the trip stays with its shift');
update public.trip_instance set vehicle_id = null where trip_id = pg_temp.i(832) and service_date = '2026-11-17';
select pg_temp.fill3();
select is(pg_temp.bus(832, '2026-11-17'), null, 'a person gives it back to the usual bus: the job does not insist');

update public.trip_instance set vehicle_id = pg_temp.i(733) where trip_id = pg_temp.i(831) and service_date = '2026-11-17';
update public.weekly_shift set weekdays = 127 - 2 where id = pg_temp.i(31);
select pg_temp.fill3();
select is((pg_temp.ps(31, '2026-11-17')).id, null, 'no longer on Tuesdays');
select is(pg_temp.bus(831, '2026-11-17'), pg_temp.i(733), '… and the bus a person gave the trip stays');

-- Today at 11:00: from 12–18 to 6–10 and back.
update public.weekly_shift set start_time = 21600, end_time = 36000 where id = pg_temp.i(31);
select pg_temp.fill3('2026-11-16 11:00');
select is((pg_temp.ps(31, '2026-11-16')).starts_at, pg_temp.at('2026-11-16 12:00'), 'hours that have passed do not replace today''s shift');
select is(pg_temp.linked(31, '2026-11-16'), array[831], '… nor its trips');
select is((pg_temp.ps(31, '2026-11-18')).starts_at, pg_temp.at('2026-11-18 06:00'), '… later days get them');

-- Moved to another day by hand.
create temporary table moved as select (pg_temp.ps(31, '2026-11-20')).id as id;
grant select on moved to authenticated;
select pg_temp.as_user(91);
set local role authenticated;
select lives_ok($$ update public.planned_shift set service_date = '2026-11-21', starts_at = pg_temp.at('2026-11-21 06:00'), ends_at = pg_temp.at('2026-11-21 10:00')
  where id = (select id from moved) $$, 'a filled day can move to one that is filled too');
reset role;
select pg_temp.fill3();
select is((pg_temp.ps(31, '2026-11-20')).id, null, 'the day it left does not fill again');
select is((select weekly_shift_id from public.planned_shift where id = (select id from moved)), null, '… it is an ordinary shift now');
select isnt((pg_temp.ps(31, '2026-11-21')).id, null, '… next to the one of the weekly plan');

-- ---------------------------------------------------------------------------
-- The RPCs, at the real time
-- ---------------------------------------------------------------------------
create temporary table r (key text primary key, val jsonb);
grant all on r to authenticated;
create function pg_temp.today() returns date language sql stable as $$ select (now() at time zone 'Asia/Tokyo')::date $$;
set local role authenticated;
select throws_ok($$ insert into public.weekly_shift (operator_id, weekdays, start_time, end_time) values (pg_temp.i(1), 1, 0, 3600) $$,
  '42501', null, 'written through the RPC only');

insert into r select 'new', public.save_weekly_shift(pg_temp.i(1), 127, 36000, 43200, p_user_id => pg_temp.i(92), p_vehicle_id => pg_temp.i(702),
  p_trip_ids => array[pg_temp.i(804), pg_temp.i(804)], p_note => 'rpc');
select is((select val -> 'kept_days' from r where key = 'new'), '[]'::jsonb, 'saved, nothing changed by hand yet');
select is((select count(*)::int from public.weekly_shift_trip where weekly_shift_id = (select (val ->> 'id')::uuid from r where key = 'new')), 1, 'with its trip, once');
select ok((select count(*) between 13 and 14 from public.planned_shift where note = 'rpc'), 'the days are filled at once');
update public.planned_shift set note = 'rpc hand' where note = 'rpc' and service_date = pg_temp.today() + 3;
delete from public.planned_shift where note = 'rpc' and service_date = pg_temp.today() + 5;

select throws_ok($$ select public.save_weekly_shift(pg_temp.i(1), 127, 36000, 43200, p_id => (select (val ->> 'id')::uuid from r where key = 'new'), p_updated_at => now() - interval '1 day') $$,
  'BP409', null, 'not over a version the person did not see');
insert into r select 'changed', public.save_weekly_shift(pg_temp.i(1), 127, 36000, 46800,
  p_id => (val ->> 'id')::uuid, p_updated_at => (val ->> 'updated_at')::timestamptz, p_skip_national_holidays => false, p_note => 'rpc 2') from r where key = 'new';
select is((select val -> 'kept_days' from r where key = 'changed'),
  jsonb_build_array(pg_temp.today() + 3, pg_temp.today() + 5), 'says which days stay as they are');
select is((select with_trips from public.weekly_shift where id = (select (val ->> 'id')::uuid from r where key = 'changed')), false, 'now without trips');
select is((select count(*)::int from public.planned_shift where note = 'rpc'), 0, 'the other days follow');
select throws_ok($$ select public.save_weekly_shift(pg_temp.i(1), 1, 3600, 3600) $$, '23514', null, 'the end is after the start');
select throws_ok($$ select public.save_weekly_shift(pg_temp.i(1), 0, 3600, 7200) $$, '23514', null, 'at least one weekday');
select throws_ok($$ select public.save_weekly_shift(pg_temp.i(1), 1, 3600, 7200, p_vehicle_id => pg_temp.i(709)) $$, '23503', null, 'not with a bus of someone else');
select throws_ok($$ select public.save_weekly_shift(pg_temp.i(2), 1, 3600, 7200) $$, '42501', null, 'not for another operator');

-- A driver sees their own days and the trips to come, not the weekly plan.
select pg_temp.as_user(92);
select is((select count(*)::int from public.weekly_shift) + (select count(*)::int from public.weekly_shift_trip), 0, 'a driver does not see the weekly plan');
select throws_ok($$ select public.save_weekly_shift(pg_temp.i(1), 1, 3600, 7200) $$, '42501', null, '… and does not change it');
select throws_ok($$ select public.delete_weekly_shift((select (val ->> 'id')::uuid from r where key = 'changed'), now()) $$, 'BP409', null, '… nor delete it');
select pg_temp.as_user(94);
select is((select count(*)::int from public.weekly_shift) + (select count(*)::int from public.planned_shift_timetable_trip), 0, 'another operator sees nothing');

select pg_temp.as_user(91);
insert into r select 'deleted', public.delete_weekly_shift((val ->> 'id')::uuid, (val ->> 'updated_at')::timestamptz) from r where key = 'changed';
select is((select val -> 'kept_days' from r where key = 'deleted'), jsonb_build_array(pg_temp.today() + 3), 'deleting says which day stays');
select is((select count(*)::int from public.planned_shift where note = 'rpc 2'), 0, 'the days ahead are gone');
select is((select (weekly_shift_id, changed_by_hand)::text from public.planned_shift where note = 'rpc hand'), '(,t)', 'the one changed by hand stays as an ordinary one');
reset role;

select ok(not has_function_privilege('anon', 'public.delete_weekly_shift(uuid, timestamptz)', 'execute')
      and not has_function_privilege('authenticated', 'private.fill_planned_shifts(uuid, timestamptz)', 'execute'), 'not for riders, and the job is not callable');
select is((select count(*)::int from pg_trigger where tgname = 'z_support_change' and tgrelid in ('public.weekly_shift'::regclass, 'public.weekly_shift_trip'::regclass)), 2,
  'what support changes is logged');
-- ---------------------------------------------------------------------------
-- A calendar that runs on national holidays (土日祝, server#484)
-- ---------------------------------------------------------------------------
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date, skip_national_holidays, run_on_national_holidays) values
  (pg_temp.i(590), pg_temp.i(1), '土日祝', 96, '2026-04-01', '2028-03-31', false, true);
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time) values
  (pg_temp.i(890), pg_temp.i(1), pg_temp.i(301), pg_temp.i(590), 30000);
insert into public.weekly_shift (id, operator_id, weekdays, start_time, end_time, with_trips) values
  (pg_temp.i(990), pg_temp.i(1), 1, 25200, 43200, true);
insert into public.weekly_shift_trip (operator_id, weekly_shift_id, trip_id) values (pg_temp.i(1), pg_temp.i(990), pg_temp.i(890));
select is(
  (select array_agg(to_jsonb(d) ->> 'service_date' order by to_jsonb(d) ->> 'service_date')
     from private.weekly_shift_days(pg_temp.i(1), '2026-11-16', '2026-11-29') d
    where to_jsonb(d)::text like '%' || pg_temp.i(990) || '%'),
  array['2026-11-23'], 'a Monday shift with a 土日祝 trip: only on the Monday that is a holiday');

select lives_ok($$ delete from public.operator where id = pg_temp.i(1) $$, 'an operator with a weekly plan can be deleted');

select * from finish();
rollback;
