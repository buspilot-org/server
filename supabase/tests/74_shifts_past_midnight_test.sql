-- Shifts and trips past midnight (20270213100000_shifts_past_midnight.sql,
-- server#368): private.bus_crew and vehicle_trips_today count today's planned
-- shifts and yesterday's that are not over, and trips the same way.
--
-- now() cannot be moved, so the same evening is set up for three operators
-- whose time zones put them at different local hours:
--   1: 23:xx, the evening itself (service day = today)
--   2: 00:xx, just after midnight (service day = yesterday)
--   3: 02:xx, later that night   (service day = yesterday)
--
-- Planned shifts on bus B1, by person (hours of the service day):
--   OW owner   22:00-25:10
--   EL editor  24:30-28:00
--   EF editor  14:00-22:30 (over in all three)
--   EN editor  the next day, 08:00-16:00
--   D  driver  22:00-25:10 and the next day, 08:00-12:00
--   DF driver  14:00-22:30
-- Trips (service day unless said otherwise):
--   B1 22:00-22:10 (over in all three), 25:00 cancelled, next day 08:00-08:10
--   B2 23:30-25:30, B3 25:00-27:00, no bus 25:00-27:00
--   B4 a running live trip without times
--   B5 a live trip without times that never started (operators 1 and 3; its
--      window ends 30 minutes after its service day); for operator 2 one with
--      planned stops 25:00-26:00 instead
--   no bus: a live trip 25:00-26:00 that is no longer visible since 22:00
begin;
create extension if not exists pgtap with schema extensions;
select plan(37);

-- IDs: kind (2 hex digits), operator, number.
create function pg_temp.id(p_kind text, p_op integer, p_n integer) returns uuid language sql immutable as $$
  select format('%s740000-0000-4000-8000-%s%s', p_kind, lpad(p_op::text, 6, '0'), lpad(p_n::text, 6, '0'))::uuid
$$;
-- A time zone where it is p_hour o'clock now (Etc/GMT-N is UTC+N).
create function pg_temp.tz_at(p_hour integer) returns text language sql as $$
  select case when o > 0 then 'Etc/GMT-' || o when o < 0 then 'Etc/GMT+' || -o else 'Etc/GMT' end
    from (select (p_hour - extract(hour from now() at time zone 'UTC')::integer + 36) % 24 - 12 as o) x
$$;

create temporary table op as
  select n, pg_temp.id('a0', n, 0) as id, tz,
         (now() at time zone tz)::date as today,
         (now() at time zone tz)::date - case when n = 1 then 0 else 1 end as evening
    from (values (1, pg_temp.tz_at(23)), (2, pg_temp.tz_at(0)), (3, pg_temp.tz_at(2))) v (n, tz);
grant select on op to authenticated;
-- p_time ('25:10') of the evening's service day of operator p_op.
create function pg_temp.at(p_op integer, p_time text) returns timestamptz language sql as $$
  select (evening::timestamp + p_time::interval) at time zone tz from op where n = p_op
$$;

create temporary table person (k integer, name text, role public.staff_role_kind);
insert into person values (1, 'OW', 'owner'), (2, 'EL', 'editor'), (3, 'EF', 'editor'), (4, 'EN', 'editor'),
  (5, 'D', 'driver'), (6, 'DF', 'driver');

insert into auth.users (id, email, is_anonymous, raw_user_meta_data)
  select pg_temp.id('b0', n, k), format('p%s-%s-midnight@example.test', n, k), false, '{}'::jsonb from op, person
  union all
  select pg_temp.id('b0', n, 9), format('bus-%s-midnight@bus-screen.buspilot.invalid', n), false, '{}'::jsonb from op;
insert into public.operator (id, slug, name, timezone)
  select id, 'midnight-' || n, '{"en": "M"}'::jsonb, tz from op;
insert into public.staff_role (operator_id, user_id, role)
  select id, pg_temp.id('b0', n, k), role from op, person;
insert into public.vehicle (id, operator_id, name, sign_in_required, active)
  select pg_temp.id('c0', n, b), id, 'B' || b, true, true from op, generate_series(1, 5) b;
insert into public.driver_vehicle (operator_id, user_id, vehicle_id)
  select id, pg_temp.id('b0', n, k), pg_temp.id('c0', n, 1) from op, person where role = 'driver';

insert into public.planned_shift (operator_id, service_date, user_id, vehicle_id, starts_at, ends_at)
  select op.id, op.evening + s.day, pg_temp.id('b0', op.n, p.k), pg_temp.id('c0', op.n, 1), pg_temp.at(op.n, s.f), pg_temp.at(op.n, s.t)
    from op,
         (values ('OW', 0, '22:00', '25:10'), ('EL', 0, '24:30', '28:00'), ('EF', 0, '14:00', '22:30'),
                 ('EN', 1, '32:00', '40:00'), ('D', 0, '22:00', '25:10'), ('D', 1, '32:00', '36:00'),
                 ('DF', 0, '14:00', '22:30')) s (name, day, f, t)
    join person p on p.name = s.name;

insert into public.route (id, operator_id, name) select pg_temp.id('d0', n, 1), id, '{"en": "R"}'::jsonb from op;
insert into public.stop (id, operator_id, name, location)
  select pg_temp.id('d1', n, s), id, '{"en": "S"}'::jsonb, format('SRID=4326;POINT(135.7%s 35.0)', s)::extensions.geography
    from op, generate_series(1, 2) s;
-- Pattern 1 takes 10 minutes, pattern 2 two hours.
insert into public.trip_pattern (id, operator_id, route_id, name)
  select pg_temp.id('d2', n, p), id, pg_temp.id('d0', n, 1), 'P' || p from op, generate_series(1, 2) p;
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
  select id, pg_temp.id('d2', n, p), s, pg_temp.id('d1', n, s), o, o
    from op, (values (1, 1, 0), (1, 2, 600), (2, 1, 0), (2, 2, 7200)) v (p, s, o);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date)
  select pg_temp.id('d3', n, 1), id, 'all days', 127, '2026-01-01', '2036-12-31' from op;

create temporary table trip_fixture (k integer, pattern integer, start_time integer, bus integer, day integer, status public.trip_instance_status);
insert into trip_fixture values
  (1, 1, 22 * 3600, 1, 0, 'planned'),
  (2, 2, 25 * 3600, 1, 0, 'cancelled'),
  (3, 1, 8 * 3600, 1, 1, 'planned'),
  (4, 2, 23 * 3600 + 1800, 2, 0, 'planned'),
  (5, 2, 25 * 3600, 3, 0, 'planned'),
  (6, 2, 25 * 3600, null, 0, 'planned');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id)
  select pg_temp.id('e0', n, k), id, pg_temp.id('d2', n, pattern), pg_temp.id('d3', n, 1), start_time,
         case when bus is not null then pg_temp.id('c0', n, bus) end
    from op, trip_fixture;
insert into public.trip_instance (operator_id, service_date, kind, trip_id, status)
  select id, evening + day, 'scheduled', pg_temp.id('e0', n, k), status from op, trip_fixture;
insert into public.trip_instance (operator_id, service_date, kind, vehicle_id, status, started_by, title)
  select id, evening, 'live', pg_temp.id('c0', n, 4), 'active', 'driver', '{"en": "Tour"}' from op;
insert into public.trip_instance (operator_id, service_date, kind, vehicle_id, status, title)
  select id, evening, 'live', pg_temp.id('c0', n, 5), 'planned', '{"en": "Never started"}' from op where n <> 2;

insert into public.trip_instance (id, operator_id, service_date, kind, vehicle_id, status, title, visible_until)
  select pg_temp.id('f0', n, 1), id, evening, 'live'::public.trip_instance_kind, pg_temp.id('c0', n, 5), 'planned'::public.trip_instance_status, '{"en": "Timed"}'::jsonb, null::timestamptz from op where n = 2
  union all
  select pg_temp.id('f0', n, 2), id, evening, 'live', null, 'planned', '{"en": "Hidden"}'::jsonb, pg_temp.at(n, '22:00') from op;
insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id, planned_arrival, planned_departure)
  select ti.operator_id, ti.id, s, pg_temp.id('d1', op.n, s), pg_temp.at(op.n, (24 + s) || ':00'), pg_temp.at(op.n, (24 + s) || ':00')
    from public.trip_instance ti join op on ti.id in (pg_temp.id('f0', op.n, 1), pg_temp.id('f0', op.n, 2)), generate_series(1, 2) s;

select public.attach_bus_screen(pg_temp.id('b0', n, 9), pg_temp.id('c0', n, 1), pg_temp.id('b0', n, 1)) from op;

create function pg_temp.as_user(p_op integer, p_k integer) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', pg_temp.id('b0', p_op, p_k), 'role', 'authenticated')::text, true);
  select set_config('request.jwt.claim.sub', '', true);
$$;

-- A planned time as local hours of the evening's service day.
create function pg_temp.span(p_op integer, p_from timestamptz, p_to timestamptz) returns text language sql as $$
  select case when p_from is null then '-' else
           (extract(epoch from p_from - pg_temp.at(p_op, '0:00')) / 3600)::numeric(6, 2) || '-'
           || (extract(epoch from p_to - pg_temp.at(p_op, '0:00')) / 3600)::numeric(6, 2) end
$$;

-- -----------------------------------------------------------------------------
-- The crew of a bus screen
-- -----------------------------------------------------------------------------

create temporary table crew as
  select op.n, p.name, pg_temp.span(op.n, c.starts_at, c.ends_at) as span
    from op
    join public.bus_screen s on s.operator_id = op.id
    cross join lateral private.bus_crew(s) c
    join person p on c.user_id = pg_temp.id('b0', op.n, p.k);
create function pg_temp.crew(p_op integer, p_name text) returns text language sql as $$
  select span from crew where n = p_op and name = p_name
$$;

select is((select count(*)::int from crew where n = 1), 5, 'each person is listed once');
select is(pg_temp.crew(1, 'OW'), '22.00-25.17', 'before midnight: 22:00-25:10 is listed');
select is(pg_temp.crew(2, 'OW'), '22.00-25.17', 'after midnight: 22:00-25:10 still is');
select is(pg_temp.crew(3, 'OW'), null, 'after its end: not any more');
select is(pg_temp.crew(1, 'EL'), '24.50-28.00', 'before midnight: 24:30-28:00 is listed');
select is(pg_temp.crew(2, 'EL'), '24.50-28.00', 'after midnight: 24:30-28:00 still is');
select is(pg_temp.crew(3, 'EL'), '24.50-28.00', 'and while it runs');
select is(pg_temp.crew(1, 'EF'), '14.00-22.50', 'today''s shift that is over stays listed, as before');
select is(pg_temp.crew(2, 'EF'), null, 'yesterday''s shift that is over is not');
select is(pg_temp.crew(1, 'EN'), null, 'tomorrow''s day shift is not listed yet');
select is(pg_temp.crew(2, 'EN'), '32.00-40.00', 'today''s day shift is');
select is(pg_temp.crew(1, 'D'), '22.00-25.17', 'a driver with two shifts, in the evening: the evening one');
select is(pg_temp.crew(2, 'D'), '22.00-25.17', 'after midnight: yesterday''s while it runs');
select is(pg_temp.crew(3, 'D'), '32.00-36.00', 'then today''s');
select is(pg_temp.crew(2, 'DF'), '-', 'a driver of the bus stays listed without a planned time');

-- The screen itself: an editor or owner planned past midnight can sign in.
select pg_temp.as_user(2, 9);
set local role authenticated;
select is(
  (select (c ->> 'ends_at')::timestamptz from jsonb_array_elements(public.bus_screen_status() -> 'crew') c
    where c ->> 'user_id' = pg_temp.id('b0', 2, 1)::text),
  pg_temp.at(2, '25:10'), 'the screen shows the owner''s planned time after midnight'
);
select is(public.bus_trips_today(pg_temp.id('b0', 2, 1)) -> 'planned_shift' ->> 'vehicle_name', 'B1',
  'and gives them the bus''s trips and their planned shift');
select is(public.bus_start_shift(pg_temp.id('b0', 2, 1), (select (c ->> 'planned_shift_id')::uuid
    from jsonb_array_elements(public.bus_screen_status() -> 'crew') c where c ->> 'user_id' = pg_temp.id('b0', 2, 1)::text)) ->> 'status', 'started', 'and they can start that planned shift');
select throws_ok(format($$select public.bus_trips_today(%L)$$, pg_temp.id('b0', 2, 3)),
  '42501', null, 'the editor whose shift is over is refused');
reset role;

-- -----------------------------------------------------------------------------
-- vehicle_trips_today: the caller's planned shift
-- -----------------------------------------------------------------------------

create temporary table today (n integer, name text, val jsonb);
do $$
declare
  r record;
begin
  for r in select op.n, op.id, p.k, p.name from op, person p loop
    perform pg_temp.as_user(r.n, r.k);
    insert into today values (r.n, r.name, public.vehicle_trips_today(r.id));
  end loop;
end;
$$;
create function pg_temp.plan_of(p_op integer, p_name text) returns text language sql as $$
  select pg_temp.span(n, (val -> 'planned_shift' ->> 'starts_at')::timestamptz, (val -> 'planned_shift' ->> 'ends_at')::timestamptz)
    from today where n = p_op and name = p_name
$$;

select is(array[pg_temp.plan_of(1, 'OW'), pg_temp.plan_of(2, 'OW'), pg_temp.plan_of(3, 'OW')],
  array['22.00-25.17', '22.00-25.17', '-'], '22:00-25:10: before and after midnight, until its end');
select is(array[pg_temp.plan_of(1, 'EL'), pg_temp.plan_of(2, 'EL'), pg_temp.plan_of(3, 'EL')],
  array['24.50-28.00', '24.50-28.00', '24.50-28.00'], '24:30-28:00: before and after midnight');
select is(array[pg_temp.plan_of(1, 'EF'), pg_temp.plan_of(2, 'EF')], array['-', '-'], 'a shift that is over is no plan');
select is(array[pg_temp.plan_of(1, 'EN'), pg_temp.plan_of(2, 'EN')], array['-', '32.00-40.00'], 'a day shift: on its own day only');
select is(array[pg_temp.plan_of(1, 'D'), pg_temp.plan_of(2, 'D'), pg_temp.plan_of(3, 'D')],
  array['22.00-25.17', '22.00-25.17', '32.00-36.00'], 'two shifts: yesterday''s while it runs, then today''s');

-- -----------------------------------------------------------------------------
-- vehicle_trips_today: the trips
-- -----------------------------------------------------------------------------

create function pg_temp.buses(p_op integer) returns text[] language sql as $$
  select array_agg(v ->> 'vehicle_name' order by o)
    from today, jsonb_array_elements(val -> 'vehicles') with ordinality x (v, o) where n = p_op and name = 'OW'
$$;
create function pg_temp.bus(p_op integer, p_bus text) returns text language sql as $$
  select (v ->> 'trips') || ' from ' || (extract(epoch from (v ->> 'next_start')::timestamptz - pg_temp.at(p_op, '0:00')) / 3600)::numeric(6, 2)
    from today, jsonb_array_elements(val -> 'vehicles') v where n = p_op and name = 'OW' and v ->> 'vehicle_name' = p_bus
$$;

select is((select array_agg((val ->> 'service_date')::date order by n) from today where name = 'OW'),
  (select array_agg(today order by n) from op), 'service_date stays today''s date');
select is(pg_temp.buses(1), array['B2', 'B3', 'B4', 'B5'], 'in the evening: the buses with trips left');
select is(pg_temp.buses(2), array['B2', 'B3', 'B5', 'B1', 'B4'], 'after midnight: also those with yesterday''s trips left');
select is(pg_temp.buses(3), array['B3', 'B1', 'B4'],
  'at 02:xx: not the trip that ended 25:30, nor yesterday''s live trip that never started');
select is(pg_temp.bus(2, 'B2'), '1 from 23.50', 'a trip that began before midnight and is not over');
select is(pg_temp.bus(2, 'B3'), '1 from 25.00', 'a trip that begins after midnight');
select is(pg_temp.bus(2, 'B5'), '1 from 25.00', 'a live trip of yesterday with planned times');
select is(pg_temp.bus(2, 'B1'), '1 from 32.00', 'today''s trip; yesterday''s finished and cancelled ones do not count');
select is((select array_agg((val ->> 'unassigned_trips')::int order by n) from today where name = 'OW'), array[1, 1, 1],
  'a trip any bus may run counts past midnight too, one no longer visible does not');

-- -----------------------------------------------------------------------------
-- Grants and settings stay
-- -----------------------------------------------------------------------------

select ok(not has_function_privilege('anon', 'private.bus_crew(public.bus_screen)', 'execute')
  and not has_function_privilege('authenticated', 'private.bus_crew(public.bus_screen)', 'execute'),
  'bus_crew is not for the API roles');
select ok(not has_function_privilege('anon', 'public.vehicle_trips_today(uuid)', 'execute')
  and has_function_privilege('authenticated', 'public.vehicle_trips_today(uuid)', 'execute'),
  'vehicle_trips_today is for signed-in people only');
select is(
  (select array_agg(p.proname || ' ' || p.prosecdef::text || ' ' || p.provolatile::text || ' ' || array_to_string(p.proconfig, ',') order by p.proname)
     from pg_proc p where p.oid in ('private.bus_crew(public.bus_screen)'::regprocedure, 'public.vehicle_trips_today(uuid)'::regprocedure)),
  array['bus_crew true s search_path=""', 'vehicle_trips_today true s search_path=""'],
  'both stay stable security definer functions with an empty search path');
select pg_temp.as_user(1, 1);
select throws_ok(format($$select public.vehicle_trips_today(%L)$$, pg_temp.id('a0', 2, 0)),
  '42501', null, 'staff of another operator are refused');

select * from finish();
rollback;
