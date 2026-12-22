-- Bus screens (20270126100000_bus_screen.sql, server#269): Office's one-time
-- code, the bus account, and shifts the screen runs for a picked driver.
--
-- Fixture (operator A, about noon in its time zone; operator O)
--   vehicles: B1, B2 (A, sign-in), BO (O)
--   staff of A: owner OW, editor E, editor EP (planned on B1 today),
--               driver D ("Sato", drives B1), driver D2 (drives B2),
--               driver DX (drives nothing); U is owner of O
--   route R with trip T1 on B1 and T2 on B2
--   bus accounts: S1 then S1b (B1), S2 (B2), SO (BO)
begin;
create extension if not exists pgtap with schema extensions;
select plan(88);

create function pg_temp.noon_tz() returns text language sql as $$
  select case when o > 0 then 'Etc/GMT-' || o when o < 0 then 'Etc/GMT+' || -o else 'Etc/GMT' end
    from (select 12 - extract(hour from now() at time zone 'UTC')::integer as o) x
$$;

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b6000000-0000-4000-8000-0000000000a1', 'ow-bus@example.test', false, '{}'),
  ('b6000000-0000-4000-8000-0000000000e1', 'e-bus@example.test', false, '{}'),
  ('b6000000-0000-4000-8000-0000000000e2', 'ep-bus@example.test', false, '{}'),
  ('b6000000-0000-4000-8000-0000000000d1', 'd-bus@example.test', false, '{}'),
  ('b6000000-0000-4000-8000-0000000000d2', 'd2-bus@example.test', false, '{}'),
  ('b6000000-0000-4000-8000-0000000000d3', 'dx-bus@example.test', false, '{}'),
  ('b6000000-0000-4000-8000-0000000000f1', 'u-bus@example.test', false, '{}'),
  -- Made by the Edge Function in real life.
  ('b6000000-0000-4000-8000-000000000051', 'bus-1@bus-screen.buspilot.invalid', false, '{}'),
  ('b6000000-0000-4000-8000-000000000052', 'bus-2@bus-screen.buspilot.invalid', false, '{}'),
  ('b6000000-0000-4000-8000-000000000053', 'bus-3@bus-screen.buspilot.invalid', false, '{}'),
  ('b6000000-0000-4000-8000-000000000054', 'bus-4@bus-screen.buspilot.invalid', false, '{}');

insert into public.operator (id, slug, name, timezone) values
  ('a6000000-0000-4000-8000-000000000001', 'bus-screen-test', '{"en": "A"}', pg_temp.noon_tz()),
  ('a6000000-0000-4000-8000-000000000002', 'bus-screen-other', '{"en": "O"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  ('a6000000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-0000000000a1', 'owner'),
  ('a6000000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-0000000000e1', 'editor'),
  ('a6000000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-0000000000e2', 'editor'),
  ('a6000000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-0000000000d1', 'driver'),
  ('a6000000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-0000000000d2', 'driver'),
  ('a6000000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-0000000000d3', 'driver'),
  ('a6000000-0000-4000-8000-000000000002', 'b6000000-0000-4000-8000-0000000000f1', 'owner');
insert into public.staff_profile (user_id, display_name) values
  ('b6000000-0000-4000-8000-0000000000d1', 'Sato'),
  ('b6000000-0000-4000-8000-0000000000e2', 'Ito');
-- Names show to others once the person has used the operator.
update public.staff_role set seen_at = now() where operator_id = 'a6000000-0000-4000-8000-000000000001';
insert into public.vehicle (id, operator_id, name, sign_in_required, active) values
  ('a6100000-0000-4000-8000-000000000001', 'a6000000-0000-4000-8000-000000000001', 'B1', true, true),
  ('a6100000-0000-4000-8000-000000000002', 'a6000000-0000-4000-8000-000000000001', 'B2', true, true),
  ('a6100000-0000-4000-8000-000000000003', 'a6000000-0000-4000-8000-000000000002', 'BO', true, true);
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('a6000000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-0000000000d1', 'a6100000-0000-4000-8000-000000000001'),
  ('a6000000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-0000000000d2', 'a6100000-0000-4000-8000-000000000002');
insert into public.planned_shift (operator_id, service_date, user_id, vehicle_id, starts_at, ends_at) values
  ('a6000000-0000-4000-8000-000000000001',
   (now() at time zone pg_temp.noon_tz())::date,
   'b6000000-0000-4000-8000-0000000000e2', 'a6100000-0000-4000-8000-000000000001',
   now() - interval '1 hour', now() + interval '3 hours');

insert into public.route (id, operator_id, name) values
  ('a6200000-0000-4000-8000-000000000001', 'a6000000-0000-4000-8000-000000000001', '{"en": "R"}');
insert into public.stop (id, operator_id, name, location) values
  ('a6300000-0000-4000-8000-000000000001', 'a6000000-0000-4000-8000-000000000001', '{"en": "S1"}', 'SRID=4326;POINT(135.7 35.0)'),
  ('a6300000-0000-4000-8000-000000000002', 'a6000000-0000-4000-8000-000000000001', '{"en": "S2"}', 'SRID=4326;POINT(135.71 35.0)'),
  -- On no route.
  ('a6300000-0000-4000-8000-000000000003', 'a6000000-0000-4000-8000-000000000001', '{"en": "Depot"}', 'SRID=4326;POINT(135.72 35.0)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a6400000-0000-4000-8000-000000000001', 'a6000000-0000-4000-8000-000000000001', 'a6200000-0000-4000-8000-000000000001', 'P');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a6000000-0000-4000-8000-000000000001', 'a6400000-0000-4000-8000-000000000001', 1, 'a6300000-0000-4000-8000-000000000001', 0, 0),
  ('a6000000-0000-4000-8000-000000000001', 'a6400000-0000-4000-8000-000000000001', 2, 'a6300000-0000-4000-8000-000000000002', 600, 600);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('a6500000-0000-4000-8000-000000000001', 'a6000000-0000-4000-8000-000000000001', 'all days', 127, '2026-01-01', '2030-12-31');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values
  ('a6600000-0000-4000-8000-000000000001', 'a6000000-0000-4000-8000-000000000001', 'a6400000-0000-4000-8000-000000000001', 'a6500000-0000-4000-8000-000000000001', 18 * 3600, 'a6100000-0000-4000-8000-000000000001'),
  ('a6600000-0000-4000-8000-000000000002', 'a6000000-0000-4000-8000-000000000001', 'a6400000-0000-4000-8000-000000000001', 'a6500000-0000-4000-8000-000000000001', 19 * 3600, 'a6100000-0000-4000-8000-000000000002');

-- The alcohol check at shift start.
select set_config('request.jwt.claims', '{"sub": "b6000000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select public.create_alcohol_check_template('a6000000-0000-4000-8000-000000000001', 'short', 8);
select set_config('request.jwt.claims', '', true);

-- Today's trips: I1 on B1, I2 on B2, I3 with no bus.
insert into public.trip_instance (id, operator_id, service_date, kind, trip_id, vehicle_id, status) values
  ('a6700000-0000-4000-8000-000000000001', 'a6000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date, 'scheduled', 'a6600000-0000-4000-8000-000000000001', null, 'planned'),
  ('a6700000-0000-4000-8000-000000000002', 'a6000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date, 'scheduled', 'a6600000-0000-4000-8000-000000000002', null, 'planned');
insert into public.trip_instance (id, operator_id, service_date, kind, vehicle_id, status, started_by, title) values
  ('a6700000-0000-4000-8000-000000000003', 'a6000000-0000-4000-8000-000000000001', (now() at time zone pg_temp.noon_tz())::date, 'live', null, 'active', 'driver', '{"en": "Tour"}');

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated, service_role;

create function pg_temp.alcohol() returns uuid language sql as $$
  select id from public.checklist
   where operator_id = 'a6000000-0000-4000-8000-000000000001' and template = 'alcohol_check' and moment = 'shift_start'
$$;
create function pg_temp.answers(p_checklist uuid) returns jsonb language sql as $$
  select jsonb_object_agg(i.id::text, case i.kind
           when 'yes_no' then coalesce(i.expected, 'true')
           when 'number' then '0'::jsonb
           when 'choice' then i.options -> 0 -> 'value'
           else '"ok"'::jsonb end)
    from public.checklist_item i
   where i.checklist_id = p_checklist and (i.required or i.kind = 'yes_no')
$$;
create function pg_temp.as_user(p_id text) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_id, 'role', 'authenticated')::text, true);
  select set_config('request.jwt.claim.sub', '', true);
$$;
-- Kept before anyone signs in: the bus cannot read checklists itself.
insert into t values ('alc', to_jsonb(pg_temp.alcohol())), ('ans', pg_temp.answers(pg_temp.alcohol()));
create function pg_temp.alc() returns uuid language sql as $$ select (val #>> '{}')::uuid from t where key = 'alc' $$;
create function pg_temp.ans() returns jsonb language sql as $$ select val from t where key = 'ans' $$;
grant execute on function pg_temp.alc(), pg_temp.ans(), pg_temp.as_user(text) to authenticated, service_role;

select ok(not has_function_privilege('authenticated', 'private.bus_act_as(uuid)', 'execute')
  and not has_function_privilege('authenticated', 'private.bus_act_end(text)', 'execute')
  and not has_function_privilege('anon', 'private.bus_act_as(uuid)', 'execute'),
  'nobody but the bus functions acts as someone else');
select ok(not has_function_privilege('anon', 'public.claim_bus_screen_code(text)', 'execute')
  and not has_function_privilege('authenticated', 'public.attach_bus_screen(uuid, uuid, uuid)', 'execute')
  and not has_function_privilege('authenticated', 'private.is_bus_account(uuid)', 'execute'),
  'claiming and attaching are the service role''s');

-- -----------------------------------------------------------------------------
-- Office issues a code (owners and editors of the bus's operator)
-- -----------------------------------------------------------------------------

set local role authenticated;

select pg_temp.as_user('b6000000-0000-4000-8000-0000000000d1');
select throws_ok($$select public.issue_bus_screen_code('a6100000-0000-4000-8000-000000000001')$$,
  '42501', null, 'a driver cannot issue a code');
select pg_temp.as_user('b6000000-0000-4000-8000-0000000000f1');
select throws_ok($$select public.issue_bus_screen_code('a6100000-0000-4000-8000-000000000001')$$,
  '42501', null, 'another operator''s owner cannot issue a code');
select pg_temp.as_user('b6000000-0000-4000-8000-0000000000e1');
insert into t values ('code_old', public.issue_bus_screen_code('a6100000-0000-4000-8000-000000000001'));
insert into t values ('code1', public.issue_bus_screen_code('a6100000-0000-4000-8000-000000000001'));
select matches((select val ->> 'code' from t where key = 'code1'), '^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$',
  'an editor gets a code as XXXX-XXXX-XXXX');
select ok((select (val ->> 'expires_at')::timestamptz between now() + interval '29 minutes' and now() + interval '31 minutes' from t where key = 'code1'),
  'it is valid for 30 minutes');
select throws_ok($$select * from private.bus_screen_code$$, '42501', null, 'staff cannot read the codes');
select is((select count(*)::int from public.bus_screen), 0, 'no screen yet');

-- -----------------------------------------------------------------------------
-- The Edge Function redeems it (service role)
-- -----------------------------------------------------------------------------

select throws_ok($$select public.claim_bus_screen_code('x')$$, '42501', null, 'signed-in users cannot claim codes');
select throws_ok($$select public.attach_bus_screen('b6000000-0000-4000-8000-000000000051', 'a6100000-0000-4000-8000-000000000001', null)$$,
  '42501', null, 'signed-in users cannot attach screens');

reset role;
set local role service_role;

select is(public.claim_bus_screen_code((select val ->> 'code' from t where key = 'code_old')), null,
  'a new code replaces the bus''s open one');
select is(public.claim_bus_screen_code('AAAA-AAAA-AAAA'), null, 'a wrong code: nothing');
select is(
  public.claim_bus_screen_code(lower(replace((select val ->> 'code' from t where key = 'code1'), '-', ' '))) ->> 'vehicle_id',
  'a6100000-0000-4000-8000-000000000001', 'the code (any case, spaces for dashes): the bus it is for');
select is(public.claim_bus_screen_code((select val ->> 'code' from t where key = 'code1')), null, 'a code works once');

reset role;
select pg_temp.as_user('b6000000-0000-4000-8000-0000000000e1');
set local role authenticated;
insert into t values ('code_exp', public.issue_bus_screen_code('a6100000-0000-4000-8000-000000000002'));
reset role;
update private.bus_screen_code set expires_at = now() - interval '1 second' where vehicle_id = 'a6100000-0000-4000-8000-000000000002';
set local role service_role;
select is(public.claim_bus_screen_code((select val ->> 'code' from t where key = 'code_exp')), null, 'an expired code: nothing');

insert into t values ('s1', public.attach_bus_screen('b6000000-0000-4000-8000-000000000051', 'a6100000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-0000000000e1'));
select matches((select val ->> 'device_id' from t where key = 's1'), '^bps-[0-9a-f]{32}$', 'the screen gets a fixed device ID');
select is((select val -> 'vehicle' ->> 'name' from t where key = 's1'), 'B1', 'and its bus');

reset role;
select is(
  (select array[sr.role::text, sr.can_book::text] from public.staff_role sr where sr.user_id = 'b6000000-0000-4000-8000-000000000051'),
  array['driver', 'false'], 'the bus account is a driver of the operator, not booking');
select is(
  (select array_agg(vehicle_id) from public.driver_vehicle where user_id = 'b6000000-0000-4000-8000-000000000051'),
  array['a6100000-0000-4000-8000-000000000001'::uuid], 'that drives only its bus');
select is((select operator_id from public.tracking_device where device_id = (select val ->> 'device_id' from t where key = 's1')),
  'a6000000-0000-4000-8000-000000000001'::uuid, 'its device belongs to the operator');

select throws_ok($$update public.staff_role set role = 'editor' where user_id = 'b6000000-0000-4000-8000-000000000051'$$,
  '42501', null, 'a bus account cannot become an editor');
select throws_ok($$update public.staff_role set can_book = true where user_id = 'b6000000-0000-4000-8000-000000000051'$$,
  '42501', null, 'or book vehicles');
select throws_ok($$insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values ('a6000000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-000000000051', 'a6100000-0000-4000-8000-000000000002')$$,
  '42501', null, 'or drive another bus');
select throws_ok($$insert into public.staff_role (operator_id, user_id, role) values ('a6000000-0000-4000-8000-000000000002', 'b6000000-0000-4000-8000-000000000051', 'driver')$$,
  '42501', null, 'or be staff of another operator');

set local role service_role;
select throws_ok($$select public.attach_bus_screen('b6000000-0000-4000-8000-0000000000d1', 'a6100000-0000-4000-8000-000000000002', null)$$,
  '22023', null, 'a staff member''s account cannot become a bus screen');

-- A new code for B1 again: the new screen replaces the old one.
select public.attach_bus_screen('b6000000-0000-4000-8000-000000000052', 'a6100000-0000-4000-8000-000000000001', null);
select public.attach_bus_screen('b6000000-0000-4000-8000-000000000053', 'a6100000-0000-4000-8000-000000000002', null);
select public.attach_bus_screen('b6000000-0000-4000-8000-000000000054', 'a6100000-0000-4000-8000-000000000003', null);
reset role;
select ok(not exists (select 1 from auth.users where id = 'b6000000-0000-4000-8000-000000000051'),
  'the bus''s previous screen account is deleted (its sessions with it)');
select is((select user_id from public.bus_screen where vehicle_id = 'a6100000-0000-4000-8000-000000000001'),
  'b6000000-0000-4000-8000-000000000052'::uuid, 'the new screen is the bus''s screen');

-- -----------------------------------------------------------------------------
-- The bus account is never staff
-- -----------------------------------------------------------------------------

select pg_temp.as_user('b6000000-0000-4000-8000-000000000052');
set local role authenticated;

-- Private helpers: called as the database owner, with the bus's claims.
reset role;
select is(private.is_staff('a6000000-0000-4000-8000-000000000001'), false, 'not staff (is_staff)');
select is(private.can_book('a6000000-0000-4000-8000-000000000001'), false, 'it cannot book vehicles');
select is(private.route_access('a6200000-0000-4000-8000-000000000001'), 3::smallint, 'it reads the operator''s routes like a driver');
select is(private.trip_instance_access('a6700000-0000-4000-8000-000000000001'), 2::smallint,
  'its own bus''s trip: with the map, not as staff');
select is(private.trip_instance_access('a6700000-0000-4000-8000-000000000003'), 2::smallint, 'a trip with no bus too');
select is(private.trip_instance_access('a6700000-0000-4000-8000-000000000002'), 0::smallint, 'not another bus''s');
select is(private.staff_trip_access('a6000000-0000-4000-8000-000000000001', 'a6100000-0000-4000-8000-000000000001', null), false,
  'it may write no trip, not even its own bus''s (staff_trip_access)');
select is(private.stop_access('a6300000-0000-4000-8000-000000000003'), 0::smallint, 'a stop on no route: not as staff');
select is(private.can_drive('a6000000-0000-4000-8000-000000000001', 'a6100000-0000-4000-8000-000000000001'), false,
  'cannot drive its own bus as itself');
set local role authenticated;
select throws_ok($$select public.start_shift('a6100000-0000-4000-8000-000000000001', (select device_id from public.bus_screen where vehicle_id = 'a6100000-0000-4000-8000-000000000001'))$$,
  '42501', null, 'start_shift as itself is refused');
select throws_ok($$select public.submit_checklist(pg_temp.alc(), 'a6100000-0000-4000-8000-000000000001', pg_temp.ans())$$,
  null, null, 'submit_checklist as itself is refused');
select throws_ok($$select public.vehicle_trips_today('a6000000-0000-4000-8000-000000000001')$$,
  '42501', null, 'it cannot see the operator''s day');
select throws_ok($$select * from public.list_staff('a6000000-0000-4000-8000-000000000001')$$,
  '42501', null, 'or the staff list');
select throws_ok($$select public.issue_bus_screen_code('a6100000-0000-4000-8000-000000000001')$$,
  '42501', null, 'or issue codes');
select is((select count(*)::int from public.vehicle), 0, 'it reads no vehicles');
select is((select array_agg(user_id) from public.staff_role), array['b6000000-0000-4000-8000-000000000052'::uuid],
  'and no staff roles but its own');
select is((select count(*)::int from public.bus_screen), 1, 'only its own screen');

-- Reading trips: its own bus's, like a driver.
select is((select count(*)::int from public.trip), 2, 'it reads the timetable like a driver');
select is((select array_agg(id order by id) from public.trip_instance where operator_id = 'a6000000-0000-4000-8000-000000000001'),
  array['a6700000-0000-4000-8000-000000000001', 'a6700000-0000-4000-8000-000000000003']::uuid[], 'today''s trips: its bus''s and the one with no bus');
select throws_ok($$insert into public.trip_instance (operator_id, service_date, kind, vehicle_id, status, started_by, title)
  values ('a6000000-0000-4000-8000-000000000001', current_date, 'live', null, 'active', 'driver', '{"en": "X"}')$$,
  '42501', null, 'it cannot start a trip itself');
update public.trip_instance set status = 'cancelled' where id = 'a6700000-0000-4000-8000-000000000001';
select throws_ok($$insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id)
  values ('a6000000-0000-4000-8000-000000000001', 'a6700000-0000-4000-8000-000000000003', 1, 'a6300000-0000-4000-8000-000000000001')$$,
  '42501', null, 'or plan stops of a trip');
select throws_ok($$select public.save_live_trip(p_operator_id => 'a6000000-0000-4000-8000-000000000001', p_title => '{"en": "X"}')$$,
  null, null, 'or save a live trip');
reset role;
select is((select status::text from public.trip_instance where id = 'a6700000-0000-4000-8000-000000000001'), 'planned',
  'or change its own bus''s trip');
set local role authenticated;

-- -----------------------------------------------------------------------------
-- The screen and today's crew
-- -----------------------------------------------------------------------------

insert into t values ('status', public.bus_screen_status());
select is((select val -> 'vehicle' ->> 'name' from t where key = 'status'), 'B1', 'the screen knows its bus');
select is(
  (select array_agg(c ->> 'user_id' order by c ->> 'user_id') from t, jsonb_array_elements(val -> 'crew') c where key = 'status'),
  array['b6000000-0000-4000-8000-0000000000d1', 'b6000000-0000-4000-8000-0000000000e2'],
  'today''s crew: the driver of this bus and the editor planned on it (not other drivers, not bus accounts)');
select is(
  (select c ->> 'name' from t, jsonb_array_elements(val -> 'crew') c where key = 'status' and c ->> 'user_id' = 'b6000000-0000-4000-8000-0000000000d1'),
  'Sato', 'names only');

select throws_ok($$select public.bus_start_shift('b6000000-0000-4000-8000-0000000000d2')$$,
  '42501', null, 'a driver of another bus cannot be picked');
select throws_ok($$select public.bus_start_shift('b6000000-0000-4000-8000-0000000000f1')$$,
  '42501', null, 'nor another operator''s staff');

insert into t values ('start1', public.bus_start_shift('b6000000-0000-4000-8000-0000000000d1'));
select is((select val ->> 'status' from t where key = 'start1'), 'checklists_required', 'the picked driver''s checks come first');
select is(
  (public.bus_submit_checklist('b6000000-0000-4000-8000-0000000000d1', pg_temp.alc(), pg_temp.ans()) ->> 'passed')::boolean,
  true, 'the driver passes the alcohol check on the screen');
select is((select user_id from public.checklist_record where checklist_id = pg_temp.alc()),
  null, 'the bus cannot read the record');
insert into t values ('start2', public.bus_start_shift('b6000000-0000-4000-8000-0000000000d1'));
select is((select val ->> 'status' from t where key = 'start2'), 'started', 'then the shift starts');
select is(auth.uid(), 'b6000000-0000-4000-8000-000000000052'::uuid, 'and the call is the bus''s again afterwards');

reset role;
select is(
  (select array[s.vehicle_id::text, s.started_by::text, s.tracking_device_id, s.bus_screen::text]
     from public.shift s where s.id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2')),
  array['a6100000-0000-4000-8000-000000000001', 'b6000000-0000-4000-8000-0000000000d1',
        (select device_id from public.bus_screen where vehicle_id = 'a6100000-0000-4000-8000-000000000001'), 'true'],
  'the shift: on the bus, started by the driver, with the screen''s device, marked as started on the bus screen');
select is((select user_id from public.checklist_record where checklist_id = pg_temp.alc()),
  'b6000000-0000-4000-8000-0000000000d1'::uuid, 'the alcohol check names the driver');

-- D2 starts B2 on their phone.
select pg_temp.as_user('b6000000-0000-4000-8000-0000000000d2');
set local role authenticated;
select public.submit_checklist(pg_temp.alc(), 'a6100000-0000-4000-8000-000000000002', pg_temp.ans());
insert into t values ('b2', public.start_shift('a6100000-0000-4000-8000-000000000002', 'PHONE-BUSSCREEN-D2'));

select pg_temp.as_user('b6000000-0000-4000-8000-000000000052');
select throws_ok(
  format('select public.bus_end_shift(%L)', (select val -> 'shift' ->> 'id' from t where key = 'b2')),
  '42501', null, 'the screen cannot end another bus''s shift');
select throws_ok(
  format('select public.bus_submit_checklist(%L, pg_temp.alc(), pg_temp.ans(), %L)',
         'b6000000-0000-4000-8000-0000000000e2', (select val -> 'shift' ->> 'id' from t where key = 'start2')),
  '42501', null, 'checks during the shift are the shift''s driver''s');
select throws_ok(
  format('select public.bus_record_shift_check(%L, %L)', (select val -> 'shift' ->> 'id' from t where key = 'b2'), '{"v": 1, "status": "ok", "items": {}}'),
  '42501', null, 'or record another bus''s system check');
select is(
  public.bus_record_shift_check((select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2'), '{"v": 1, "status": "ok", "items": {"location": "ok"}}') ->> 'status',
  'ok', 'it records the system check of its shift');

-- Another operator's screen.
select pg_temp.as_user('b6000000-0000-4000-8000-000000000054');
select throws_ok(
  format('select public.bus_end_shift(%L)', (select val -> 'shift' ->> 'id' from t where key = 'start2')),
  '42501', null, 'another operator''s screen cannot end the shift');
select throws_ok($$select public.bus_start_shift('b6000000-0000-4000-8000-0000000000d1')$$,
  '42501', null, 'or start one for its driver');

-- Sent later without signal (server#348): the run's ID and the driver's end time.
reset role;
update public.shift set started_at = now() - interval '3 hours'
 where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2');
select pg_temp.as_user('b6000000-0000-4000-8000-000000000052');
set local role authenticated;
select is(
  public.bus_submit_checklist('b6000000-0000-4000-8000-0000000000d1', pg_temp.alc(), pg_temp.ans(),
    (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2'), null,
    'a6900000-0000-4000-8000-000000000001', now() - interval '1 hour') ->> 'id',
  public.bus_submit_checklist('b6000000-0000-4000-8000-0000000000d1', pg_temp.alc(), pg_temp.ans(),
    (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2'), null,
    'a6900000-0000-4000-8000-000000000001', now() - interval '1 hour') ->> 'id',
  'a check the screen sends twice with its ID is recorded once');
select is(
  public.bus_end_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2'), now() - interval '1 hour') ->> 'status',
  'ended', 'the screen ends its shift');
reset role;
select is(
  (select array[s.ended_at = now() - interval '1 hour', r.checked_at >= now()] from public.shift s, public.checklist_record r
    where s.id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2')
      and r.client_id = 'a6900000-0000-4000-8000-000000000001'),
  array[true, true],
  '… the end at the driver''s time (a shift-start check is always now)');
select pg_temp.as_user('b6000000-0000-4000-8000-000000000052');
set local role authenticated;
-- server#350: the engine ended the shift first (no positions); the screen's queue still goes out.
reset role;
update public.shift set ended_at = now() - interval '10 minutes', ended_how = 'automatic', ended_by = null
 where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2');
update public.shift_crew set joined_at = now() - interval '3 hours', left_at = now() - interval '10 minutes'
 where shift_id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2');
insert into t select 'endlist', to_jsonb(c.id) from public.checklist c
 where c.operator_id = 'a6000000-0000-4000-8000-000000000001' and c.template = 'alcohol_check' and c.moment = 'shift_end';
insert into t values ('endans', pg_temp.answers((select (val #>> '{}')::uuid from t where key = 'endlist')));
select pg_temp.as_user('b6000000-0000-4000-8000-000000000052');
set local role authenticated;
select throws_ok(
  format('select public.bus_submit_checklist(%L, pg_temp.alc(), pg_temp.ans(), %L, null, %L)',
         'b6000000-0000-4000-8000-0000000000d1', (select val -> 'shift' ->> 'id' from t where key = 'start2'),
         'a6900000-0000-4000-8000-000000000003'),
  '42501', null, 'on an ended shift, never a shift-start check (the alcohol block is today''s)');
select throws_ok(
  format('select public.bus_submit_checklist(%L, %L, %L, %L)',
         'b6000000-0000-4000-8000-0000000000d1', (select val #>> '{}' from t where key = 'endlist'),
         (select val from t where key = 'endans'), (select val -> 'shift' ->> 'id' from t where key = 'start2')),
  '42501', null, '… nor a run not queued (without an ID)');
select throws_ok(
  format('select public.bus_submit_checklist(%L, %L, %L, %L, null, %L)',
         'b6000000-0000-4000-8000-0000000000e2', (select val #>> '{}' from t where key = 'endlist'),
         (select val from t where key = 'endans'), (select val -> 'shift' ->> 'id' from t where key = 'start2'),
         'a6900000-0000-4000-8000-000000000004'),
  '42501', null, '… nor in another person''s name');
select lives_ok(
  format('select public.bus_submit_checklist(%L, %L, %L, %L, null, %L, now() - interval ''30 minutes'')',
         'b6000000-0000-4000-8000-0000000000d1', (select val #>> '{}' from t where key = 'endlist'),
         (select val from t where key = 'endans'), (select val -> 'shift' ->> 'id' from t where key = 'start2'),
         'a6900000-0000-4000-8000-000000000002'),
  'the screen sends the queued end-of-shift check of its shift the engine ended');
select is(
  public.bus_end_shift((select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2'), now() - interval '50 minutes') ->> 'status',
  'ended', '… and the driver''s earlier end replaces the automatic one');
reset role;
select is(
  (select array[r.user_id::text, r.shift_id::text, (r.checked_at = now() - interval '30 minutes')::text,
                (s.ended_at = now() - interval '50 minutes')::text, s.ended_how::text]
     from public.checklist_record r join public.shift s on s.id = r.shift_id
    where r.client_id = 'a6900000-0000-4000-8000-000000000002'),
  array['b6000000-0000-4000-8000-0000000000d1', (select val -> 'shift' ->> 'id' from t where key = 'start2'), 'true', 'true', 'by_hand'],
  'the check names the driver and the shift at its time; the shift ends at the driver''s time, by hand');
update public.shift set ended_at = now() - interval '25 hours', started_at = now() - interval '30 hours'
 where id = (select (val -> 'shift' ->> 'id')::uuid from t where key = 'start2');
select pg_temp.as_user('b6000000-0000-4000-8000-000000000052');
set local role authenticated;
select throws_ok(
  format('select public.bus_end_shift(%L, now() - interval ''26 hours'')', (select val -> 'shift' ->> 'id' from t where key = 'start2')),
  '42501', null, 'not for a shift that ended more than a day ago');
select throws_ok(
  format('select public.bus_end_shift(%L)', (select val -> 'shift' ->> 'id' from t where key = 'b2')),
  '42501', null, 'nor for another bus''s shift');

select pg_temp.as_user('b6000000-0000-4000-8000-0000000000d1');
select throws_ok($$select public.bus_screen_status()$$, '42501', null, 'a driver is no bus screen');

-- -----------------------------------------------------------------------------
-- Office: the staff list, the screens, revoking
-- -----------------------------------------------------------------------------

select pg_temp.as_user('b6000000-0000-4000-8000-0000000000e1');
select ok(not exists (select 1 from public.list_staff('a6000000-0000-4000-8000-000000000001') l
                       where l.user_id in (select user_id from public.bus_screen)),
  'the staff list leaves bus accounts out');
select is((select count(*)::int from public.bus_screen), 2, 'an editor sees the operator''s screens');
select pg_temp.as_user('b6000000-0000-4000-8000-0000000000d1');
select is((select count(*)::int from public.bus_screen), 0, 'a driver sees none');
select throws_ok($$select public.revoke_bus_screen('a6100000-0000-4000-8000-000000000001')$$, '42501', null, 'or revokes one');

select pg_temp.as_user('b6000000-0000-4000-8000-0000000000e1');
select is(public.revoke_bus_screen('a6100000-0000-4000-8000-000000000001') ->> 'status', 'revoked', 'an editor signs the screen out');
reset role;
select ok(not exists (select 1 from auth.users where id = 'b6000000-0000-4000-8000-000000000052'), 'its account is gone');

-- A bus deleted: its screen's account goes with it.
delete from public.vehicle where id = 'a6100000-0000-4000-8000-000000000002';
select ok(not exists (select 1 from auth.users where id = 'b6000000-0000-4000-8000-000000000053'),
  'a deleted bus takes its screen''s account with it');
-- The bus account's staff role removed: the same.
delete from public.staff_role where user_id = 'b6000000-0000-4000-8000-000000000054';
select ok(not exists (select 1 from auth.users where id = 'b6000000-0000-4000-8000-000000000054'),
  'so does its staff role removed');

select * from finish();
rollback;
