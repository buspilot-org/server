-- Bus screens, part 2 (20270127100000_bus_screen_trips.sql, server#271):
-- today's trips, ending a trip early, and the bus's shift for the picked driver.
--
-- Fixture (operator A, about noon in its time zone; operator O)
--   vehicles: B1, B2 (A), BO (O)
--   staff of A: editor EP (planned on B1 today), driver D (drives B1),
--               driver D2 (drives B2), driver DX (drives nothing);
--               U is owner of O
--   trips today: I1 on B1 (through its timetable trip), I2 on B2, I4 on B1
--   (B2's timetable trip, run by B1), I5 on B2 (B1's, run by B2), I7 live
--   and running on B1, I8 live with no bus; I6 on B1 next week
--   bus accounts: S1 (B1), S2 (B2)
begin;
create extension if not exists pgtap with schema extensions;
select plan(37);

create function pg_temp.noon_tz() returns text language sql as $$
  select case when o > 0 then 'Etc/GMT-' || o when o < 0 then 'Etc/GMT+' || -o else 'Etc/GMT' end
    from (select 12 - extract(hour from now() at time zone 'UTC')::integer as o) x
$$;

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b7000000-0000-4000-8000-0000000000a1', 'ow-bt@example.test', false, '{}'),
  ('b7000000-0000-4000-8000-0000000000e2', 'ep-bt@example.test', false, '{}'),
  ('b7000000-0000-4000-8000-0000000000d1', 'd-bt@example.test', false, '{}'),
  ('b7000000-0000-4000-8000-0000000000d2', 'd2-bt@example.test', false, '{}'),
  ('b7000000-0000-4000-8000-0000000000d3', 'dx-bt@example.test', false, '{}'),
  ('b7000000-0000-4000-8000-0000000000f1', 'u-bt@example.test', false, '{}'),
  ('b7000000-0000-4000-8000-000000000051', 'bus-bt1@bus-screen.buspilot.invalid', false, '{}'),
  ('b7000000-0000-4000-8000-000000000052', 'bus-bt2@bus-screen.buspilot.invalid', false, '{}');

insert into public.operator (id, slug, name, timezone) values
  ('a7000000-0000-4000-8000-000000000001', 'bus-trips-test', '{"en": "A"}', pg_temp.noon_tz()),
  ('a7000000-0000-4000-8000-000000000002', 'bus-trips-other', '{"en": "O"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  ('a7000000-0000-4000-8000-000000000001', 'b7000000-0000-4000-8000-0000000000a1', 'owner'),
  ('a7000000-0000-4000-8000-000000000001', 'b7000000-0000-4000-8000-0000000000e2', 'editor'),
  ('a7000000-0000-4000-8000-000000000001', 'b7000000-0000-4000-8000-0000000000d1', 'driver'),
  ('a7000000-0000-4000-8000-000000000001', 'b7000000-0000-4000-8000-0000000000d2', 'driver'),
  ('a7000000-0000-4000-8000-000000000001', 'b7000000-0000-4000-8000-0000000000d3', 'driver'),
  ('a7000000-0000-4000-8000-000000000002', 'b7000000-0000-4000-8000-0000000000f1', 'owner');
insert into public.vehicle (id, operator_id, name, sign_in_required, active) values
  ('a7100000-0000-4000-8000-000000000001', 'a7000000-0000-4000-8000-000000000001', 'B1', true, true),
  ('a7100000-0000-4000-8000-000000000002', 'a7000000-0000-4000-8000-000000000001', 'B2', true, true),
  ('a7100000-0000-4000-8000-000000000003', 'a7000000-0000-4000-8000-000000000002', 'BO', true, true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('a7000000-0000-4000-8000-000000000001', 'b7000000-0000-4000-8000-0000000000d1', 'a7100000-0000-4000-8000-000000000001'),
  ('a7000000-0000-4000-8000-000000000001', 'b7000000-0000-4000-8000-0000000000d2', 'a7100000-0000-4000-8000-000000000002');
insert into public.planned_shift (operator_id, service_date, user_id, vehicle_id, starts_at, ends_at) values
  ('a7000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date,
   'b7000000-0000-4000-8000-0000000000e2', 'a7100000-0000-4000-8000-000000000001',
   now() - interval '1 hour', now() + interval '3 hours');

insert into public.route (id, operator_id, name) values
  ('a7200000-0000-4000-8000-000000000001', 'a7000000-0000-4000-8000-000000000001', '{"en": "R"}');
insert into public.stop (id, operator_id, name, location) values
  ('a7300000-0000-4000-8000-000000000001', 'a7000000-0000-4000-8000-000000000001', '{"en": "S1"}', 'SRID=4326;POINT(135.7 35.0)'),
  ('a7300000-0000-4000-8000-000000000002', 'a7000000-0000-4000-8000-000000000001', '{"en": "S2"}', 'SRID=4326;POINT(135.71 35.0)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a7400000-0000-4000-8000-000000000001', 'a7000000-0000-4000-8000-000000000001', 'a7200000-0000-4000-8000-000000000001', 'P');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a7000000-0000-4000-8000-000000000001', 'a7400000-0000-4000-8000-000000000001', 1, 'a7300000-0000-4000-8000-000000000001', 0, 0),
  ('a7000000-0000-4000-8000-000000000001', 'a7400000-0000-4000-8000-000000000001', 2, 'a7300000-0000-4000-8000-000000000002', 600, 600);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('a7500000-0000-4000-8000-000000000001', 'a7000000-0000-4000-8000-000000000001', 'all days', 127, '2026-01-01', '2030-12-31');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values
  ('a7600000-0000-4000-8000-000000000001', 'a7000000-0000-4000-8000-000000000001', 'a7400000-0000-4000-8000-000000000001', 'a7500000-0000-4000-8000-000000000001', 18 * 3600, 'a7100000-0000-4000-8000-000000000001'),
  ('a7600000-0000-4000-8000-000000000002', 'a7000000-0000-4000-8000-000000000001', 'a7400000-0000-4000-8000-000000000001', 'a7500000-0000-4000-8000-000000000001', 19 * 3600, 'a7100000-0000-4000-8000-000000000002'),
  ('a7600000-0000-4000-8000-000000000003', 'a7000000-0000-4000-8000-000000000001', 'a7400000-0000-4000-8000-000000000001', 'a7500000-0000-4000-8000-000000000001', 20 * 3600, 'a7100000-0000-4000-8000-000000000002'),
  ('a7600000-0000-4000-8000-000000000004', 'a7000000-0000-4000-8000-000000000001', 'a7400000-0000-4000-8000-000000000001', 'a7500000-0000-4000-8000-000000000001', 21 * 3600, 'a7100000-0000-4000-8000-000000000001');
insert into public.trip_instance (id, operator_id, service_date, kind, trip_id, vehicle_id, status) values
  ('a7700000-0000-4000-8000-000000000001', 'a7000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date, 'scheduled', 'a7600000-0000-4000-8000-000000000001', null, 'planned'),
  ('a7700000-0000-4000-8000-000000000002', 'a7000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date, 'scheduled', 'a7600000-0000-4000-8000-000000000002', null, 'planned'),
  -- I4: B2's timetable trip, run by B1 today; I5: B1's, run by B2.
  ('a7700000-0000-4000-8000-000000000004', 'a7000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date, 'scheduled', 'a7600000-0000-4000-8000-000000000003', 'a7100000-0000-4000-8000-000000000001', 'planned'),
  ('a7700000-0000-4000-8000-000000000005', 'a7000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date, 'scheduled', 'a7600000-0000-4000-8000-000000000004', 'a7100000-0000-4000-8000-000000000002', 'planned'),
  -- I6: B1's trip next week.
  ('a7700000-0000-4000-8000-000000000006', 'a7000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date + 7, 'scheduled', 'a7600000-0000-4000-8000-000000000001', null, 'planned');
-- I7: a live trip running on B1; I8: a live trip with no bus.
insert into public.trip_instance (id, operator_id, service_date, kind, vehicle_id, status, started_by, title) values
  ('a7700000-0000-4000-8000-000000000007', 'a7000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date, 'live', 'a7100000-0000-4000-8000-000000000001', 'active', 'driver', '{"en": "Tour"}'),
  ('a7700000-0000-4000-8000-000000000008', 'a7000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date, 'live', null, 'planned', 'driver', '{"en": "Open"}');

-- The alcohol check at shift start.
select set_config('request.jwt.claims', '{"sub": "b7000000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select public.create_alcohol_check_template('a7000000-0000-4000-8000-000000000001', 'short', 8);
select set_config('request.jwt.claims', '', true);

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated, service_role;

create function pg_temp.as_user(p_id text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_id, 'role', 'authenticated')::text, true);
  select set_config('request.jwt.claim.sub', '', true);
$$;
insert into t
select 'alc', to_jsonb(c.id) from public.checklist c
 where c.operator_id = 'a7000000-0000-4000-8000-000000000001' and c.template = 'alcohol_check' and c.moment = 'shift_start';
insert into t
select 'ans', jsonb_object_agg(i.id::text, case i.kind
         when 'yes_no' then coalesce(i.expected, 'true')
         when 'number' then '0'::jsonb
         when 'choice' then i.options -> 0 -> 'value'
         else '"ok"'::jsonb end)
  from public.checklist_item i
 where i.checklist_id = (select (val #>> '{}')::uuid from t where key = 'alc') and (i.required or i.kind = 'yes_no');
create function pg_temp.alc() returns uuid language sql as $$ select (val #>> '{}')::uuid from t where key = 'alc' $$;
create function pg_temp.ans() returns jsonb language sql as $$ select val from t where key = 'ans' $$;
create function pg_temp.trips(p jsonb, p_vehicle text) returns integer language sql as $$
  select (v ->> 'trips')::integer from jsonb_array_elements(p -> 'vehicles') v where v ->> 'vehicle_name' = p_vehicle
$$;
grant execute on function pg_temp.alc(), pg_temp.ans(), pg_temp.as_user(text), pg_temp.trips(jsonb, text) to authenticated, service_role;

set local role service_role;
select public.attach_bus_screen('b7000000-0000-4000-8000-000000000051', 'a7100000-0000-4000-8000-000000000001', null);
select public.attach_bus_screen('b7000000-0000-4000-8000-000000000052', 'a7100000-0000-4000-8000-000000000002', null);
reset role;

select ok(not has_function_privilege('anon', 'public.bus_trips_today(uuid)', 'execute')
  and not has_function_privilege('anon', 'public.bus_end_trip_early(uuid, public.trip_end_reason)', 'execute'),
  'not for anonymous callers');

set local role authenticated;

-- -----------------------------------------------------------------------------
-- Today's trips for someone on the bus's crew list
-- -----------------------------------------------------------------------------

select pg_temp.as_user('b7000000-0000-4000-8000-0000000000d1');
select throws_ok($$select public.bus_trips_today('b7000000-0000-4000-8000-0000000000d1')$$,
  '42501', 'not a bus screen', 'a person is not a bus screen');

select pg_temp.as_user('b7000000-0000-4000-8000-000000000051');
select throws_ok($$select public.vehicle_trips_today('a7000000-0000-4000-8000-000000000001')$$,
  '42501', null, 'the bus itself still cannot read the operator''s trips');

insert into t values ('d', public.bus_trips_today('b7000000-0000-4000-8000-0000000000d1'));
select is(pg_temp.trips((select val from t where key = 'd'), 'B1'), 3, 'the driver of the bus sees its trips today');
select is(pg_temp.trips((select val from t where key = 'd'), 'B2'), null, 'but nothing of other buses');
select is((select val -> 'planned_shift' from t where key = 'd'), 'null'::jsonb, 'with no planned shift of their own');
select is(auth.uid(), 'b7000000-0000-4000-8000-000000000051'::uuid, 'the call is the bus''s again afterwards');

select is(
  public.bus_trips_today('b7000000-0000-4000-8000-0000000000e2') -> 'planned_shift' ->> 'vehicle_name',
  'B1', 'the editor planned on the bus sees their planned shift');
reset role;
update public.planned_shift set vehicle_id = 'a7100000-0000-4000-8000-000000000002'
 where user_id = 'b7000000-0000-4000-8000-0000000000e2';
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('a7000000-0000-4000-8000-000000000001', 'b7000000-0000-4000-8000-0000000000d1', 'a7100000-0000-4000-8000-000000000002');
insert into public.planned_shift (operator_id, service_date, user_id, vehicle_id, starts_at, ends_at) values
  ('a7000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date,
   'b7000000-0000-4000-8000-0000000000d1', 'a7100000-0000-4000-8000-000000000002',
   now() + interval '4 hours', now() + interval '5 hours');
set local role authenticated;
select is(public.bus_trips_today('b7000000-0000-4000-8000-0000000000d1') -> 'planned_shift', 'null'::jsonb,
  'a planned shift on another bus is not shown');
reset role;
delete from public.planned_shift where user_id = 'b7000000-0000-4000-8000-0000000000d1';
delete from public.driver_vehicle where user_id = 'b7000000-0000-4000-8000-0000000000d1' and vehicle_id = 'a7100000-0000-4000-8000-000000000002';
update public.planned_shift set vehicle_id = 'a7100000-0000-4000-8000-000000000001'
 where user_id = 'b7000000-0000-4000-8000-0000000000e2';
set local role authenticated;

select throws_ok($$select public.bus_trips_today('b7000000-0000-4000-8000-0000000000d2')$$,
  '42501', 'not in this bus''s crew today', 'not for a driver of another bus');
select throws_ok($$select public.bus_trips_today('b7000000-0000-4000-8000-0000000000d3')$$,
  '42501', null, 'nor for a driver of no bus');
select throws_ok($$select public.bus_trips_today('b7000000-0000-4000-8000-0000000000f1')$$,
  '42501', null, 'nor for another operator''s staff');
select throws_ok($$select public.bus_trips_today(null)$$,
  '42501', null, 'nor for nobody');

-- -----------------------------------------------------------------------------
-- Ending a trip early as the shift's driver
-- -----------------------------------------------------------------------------

select throws_ok($$select public.bus_end_trip_early('a7700000-0000-4000-8000-000000000001')$$,
  '42501', 'this bus has no open shift', 'no trip ends while the bus has no open shift');

select public.bus_submit_checklist('b7000000-0000-4000-8000-0000000000d1', pg_temp.alc(), pg_temp.ans());
insert into t values ('start', public.bus_start_shift('b7000000-0000-4000-8000-0000000000d1'));
select is((select val ->> 'status' from t where key = 'start'), 'started', 'the driver starts a shift on the screen');

select throws_ok($$select public.bus_end_trip_early('a7700000-0000-4000-8000-000000000002')$$,
  '42501', 'not a trip of this bus today', 'the screen cannot end another bus''s trip');
select throws_ok($$select public.bus_end_trip_early('a7700000-0000-4000-8000-000000000005')$$,
  '42501', 'not a trip of this bus today', 'nor its timetable trip that another bus runs today');
select throws_ok($$select public.bus_end_trip_early('a7700000-0000-4000-8000-000000000008')$$,
  '42501', 'not a trip of this bus today', 'nor a trip with no bus');
select is(public.bus_end_trip_early('a7700000-0000-4000-8000-000000000004') ->> 'status',
  'cancelled', 'another bus''s timetable trip that this bus runs today ends');
select is(public.bus_end_trip_early('a7700000-0000-4000-8000-000000000007', 'road_closed') ->> 'status',
  'ended', 'the running live trip of this bus ends');
-- Its last stops in any order: S1 is served, S2 not (server#516).
reset role;
insert into public.trip_instance (id, operator_id, service_date, kind, vehicle_id, status, started_by, title) values
  ('a7700000-0000-4000-8000-000000000009', 'a7000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date, 'live',
   'a7100000-0000-4000-8000-000000000001', 'planned', 'driver', '{"en": "Back from the game"}');
insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id, any_order) values
  ('a7000000-0000-4000-8000-000000000001', 'a7700000-0000-4000-8000-000000000009', 1, 'a7300000-0000-4000-8000-000000000001', false),
  ('a7000000-0000-4000-8000-000000000001', 'a7700000-0000-4000-8000-000000000009', 2, 'a7300000-0000-4000-8000-000000000002', true),
  ('a7000000-0000-4000-8000-000000000001', 'a7700000-0000-4000-8000-000000000009', 3, 'a7300000-0000-4000-8000-000000000001', true);
update public.trip_instance set status = 'active', started_at = now() where id = 'a7700000-0000-4000-8000-000000000009';
update public.stop_event set state = 'departed', arrived_at = now(), departed_at = now()
 where trip_instance_id = 'a7700000-0000-4000-8000-000000000009' and stop_sequence in (1, 3);
set local role authenticated;
select is(public.bus_end_trip_early('a7700000-0000-4000-8000-000000000009') ->> 'status',
  'ended', 'a trip with one of its last stops in any order not served ends early, not completed');
select is(auth.uid(), 'b7000000-0000-4000-8000-000000000051'::uuid, 'the call is the bus''s again afterwards');

-- The editor drives instead: as an editor, end_trip_early alone would end any
-- trip of the operator on any day.
reset role;
update public.shift_crew set user_id = 'b7000000-0000-4000-8000-0000000000e2'
 where shift_id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start');
update public.shift set started_by = 'b7000000-0000-4000-8000-0000000000e2'
 where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start');
set local role authenticated;
select throws_ok($$select public.bus_end_trip_early('a7700000-0000-4000-8000-000000000002')$$,
  '42501', 'not a trip of this bus today', 'also not another bus''s trip when an editor drives');
select throws_ok($$select public.bus_end_trip_early('a7700000-0000-4000-8000-000000000006')$$,
  '42501', 'not a trip of this bus today', 'nor this bus''s trip next week');
reset role;
update public.shift_crew set user_id = 'b7000000-0000-4000-8000-0000000000d1'
 where shift_id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start');
update public.shift set started_by = 'b7000000-0000-4000-8000-0000000000d1'
 where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start');
set local role authenticated;

select is(public.bus_end_trip_early('a7700000-0000-4000-8000-000000000001', 'breakdown') ->> 'status',
  'cancelled', 'the bus''s planned trip ends, as the driver');
reset role;
select is(
  (select array[status::text, ended_by::text, end_reason::text] from public.trip_instance where id = 'a7700000-0000-4000-8000-000000000001'),
  array['cancelled', 'b7000000-0000-4000-8000-0000000000d1', 'breakdown'],
  'the trip names the driver who ended it, and why');
select is(
  (select array_agg(status::text order by id) from public.trip_instance
    where id in ('a7700000-0000-4000-8000-000000000002', 'a7700000-0000-4000-8000-000000000005',
                 'a7700000-0000-4000-8000-000000000006', 'a7700000-0000-4000-8000-000000000008')),
  array['planned', 'planned', 'planned', 'planned'], 'the trips it may not end are untouched');

-- The driver leaves the bus's list mid-shift: still on the shift's crew.
delete from public.driver_vehicle
 where user_id = 'b7000000-0000-4000-8000-0000000000d1' and vehicle_id = 'a7100000-0000-4000-8000-000000000001';
set local role authenticated;
select is(public.bus_trips_today('b7000000-0000-4000-8000-0000000000d1') ->> 'service_date' is not null, true,
  'the driver of the open shift still sees today''s trips');
select throws_ok($$select public.bus_trips_today('b7000000-0000-4000-8000-0000000000d2')$$,
  '42501', 'not in this bus''s crew today', 'others still do not');

-- The shift as the screen polls it.
insert into t values ('shift', public.bus_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 'start')));
select is((select val ->> 'ended_at' from t where key = 'shift'), null, 'the screen reads its open shift');
select is((select val -> 'crew' from t where key = 'shift'),
  '[{"user_id": "b7000000-0000-4000-8000-0000000000d1", "role": "driver"}]'::jsonb, 'with its crew');
select is(public.bus_shift('a7700000-0000-4000-8000-000000000001'), null, 'not something else by its ID');

-- Another bus's screen.
select pg_temp.as_user('b7000000-0000-4000-8000-000000000052');
select is(public.bus_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 'start')), null,
  'nor another bus''s shift');
select throws_ok($$select public.bus_end_trip_early('a7700000-0000-4000-8000-000000000002')$$,
  '42501', 'this bus has no open shift', 'a bus with no open shift ends nothing, even its own trip');
select throws_ok($$select public.bus_trips_today('b7000000-0000-4000-8000-0000000000d1')$$,
  '42501', 'not in this bus''s crew today', 'and cannot ask as another bus''s driver');

-- People use the usual functions.
select pg_temp.as_user('b7000000-0000-4000-8000-0000000000d1');
select throws_ok(format('select public.bus_shift(%L)', (select val -> 'shift' ->> 'id' from t where key = 'start')),
  '42501', 'not a bus screen', 'a person reads shifts the usual way');
select throws_ok($$select public.bus_end_trip_early('a7700000-0000-4000-8000-000000000002')$$,
  '42501', 'not a bus screen', 'and ends trips the usual way');

select * from finish();
rollback;
