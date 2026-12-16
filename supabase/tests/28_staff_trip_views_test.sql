-- Trip progress and vehicle for staff only (server#87):
-- 20261214100000_staff_trip_views.sql (staff views) and
-- 20261215100000_hide_trip_vehicle_progress.sql (column privileges,
-- save_live_trip).
--
-- Fixture (operator Q, default visibility invited_eta)
--   routes: RE (invited_eta), RM (invited_map), RP (public), one pattern and
--   one timetable trip each: TE, TM (usual vehicle V1), TP (usual vehicle V2)
--   instances, all active, progress 1234 m: IE (TE), IM (TM), IP (TP), and a
--   live trip IL without route on V1, and live trip IN without route or
--   vehicle (any driver may see it)
--   audiences: aud_E (route RE, arrival times), aud_M (route RM, map),
--              aud_L (live trip IL, arrival times)
--   riders: riderE in aud_E, riderM in aud_M, riderL in aud_L; anon
--   staff: editor E, driver D (drives V1), driver D2 (drives nothing)
--   positions: V1 on IM (map route), V2 on IP (public route)
begin;
create extension if not exists pgtap with schema extensions;
select plan(67);

insert into auth.users (id, email, is_anonymous) values
  ('e2800000-0000-4000-8000-0000000000e1', 'editor-q@example.test', false),
  ('e2800000-0000-4000-8000-0000000000d1', 'driver-q@example.test', false),
  ('e2800000-0000-4000-8000-0000000000d2', 'driver2-q@example.test', false),
  ('f2800000-0000-4000-8000-00000000000e', null, true),
  ('f2800000-0000-4000-8000-00000000000a', null, true),
  ('f2800000-0000-4000-8000-00000000000c', null, true);
insert into public.device (id) values
  ('f2800000-0000-4000-8000-00000000000e'),
  ('f2800000-0000-4000-8000-00000000000a'),
  ('f2800000-0000-4000-8000-00000000000c');

insert into public.operator (id, slug, name, default_visibility) values
  ('28000000-0000-4000-8000-000000000001', 'staff-trip-views-test', '{"en": "Q"}', 'invited_eta');
insert into public.staff_role (operator_id, user_id, role) values
  ('28000000-0000-4000-8000-000000000001', 'e2800000-0000-4000-8000-0000000000e1', 'editor'),
  ('28000000-0000-4000-8000-000000000001', 'e2800000-0000-4000-8000-0000000000d1', 'driver'),
  ('28000000-0000-4000-8000-000000000001', 'e2800000-0000-4000-8000-0000000000d2', 'driver');

insert into public.route (id, operator_id, name, visibility) values
  ('28100000-0000-4000-8000-0000000000e0', '28000000-0000-4000-8000-000000000001', '{"en": "RE"}', 'invited_eta'),
  ('28100000-0000-4000-8000-0000000000a0', '28000000-0000-4000-8000-000000000001', '{"en": "RM"}', 'invited_map'),
  ('28100000-0000-4000-8000-0000000000b0', '28000000-0000-4000-8000-000000000001', '{"en": "RP"}', 'public');
insert into public.stop (id, operator_id, name, location) values
  ('28200000-0000-4000-8000-000000000001', '28000000-0000-4000-8000-000000000001', '{"en": "S1"}', 'SRID=4326;POINT(135.7 35.0)'),
  ('28200000-0000-4000-8000-000000000002', '28000000-0000-4000-8000-000000000001', '{"en": "S2"}', 'SRID=4326;POINT(135.8 35.0)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('28300000-0000-4000-8000-0000000000e0', '28000000-0000-4000-8000-000000000001', '28100000-0000-4000-8000-0000000000e0', 'PE'),
  ('28300000-0000-4000-8000-0000000000a0', '28000000-0000-4000-8000-000000000001', '28100000-0000-4000-8000-0000000000a0', 'PM'),
  ('28300000-0000-4000-8000-0000000000b0', '28000000-0000-4000-8000-000000000001', '28100000-0000-4000-8000-0000000000b0', 'PP');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select '28000000-0000-4000-8000-000000000001', p.id::uuid, s.seq, s.stop::uuid, s.off, s.off
from (values ('28300000-0000-4000-8000-0000000000e0'), ('28300000-0000-4000-8000-0000000000a0'), ('28300000-0000-4000-8000-0000000000b0')) as p (id)
cross join (values (1, '28200000-0000-4000-8000-000000000001', 0), (2, '28200000-0000-4000-8000-000000000002', 600)) as s (seq, stop, off);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('28400000-0000-4000-8000-000000000001', '28000000-0000-4000-8000-000000000001', 'all days', 127, '2026-01-01', '2027-12-31');
insert into public.vehicle (id, operator_id, name) values
  ('28500000-0000-4000-8000-000000000001', '28000000-0000-4000-8000-000000000001', 'V1'),
  ('28500000-0000-4000-8000-000000000002', '28000000-0000-4000-8000-000000000001', 'V2');
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('28000000-0000-4000-8000-000000000001', 'e2800000-0000-4000-8000-0000000000d1', '28500000-0000-4000-8000-000000000001');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values
  ('28600000-0000-4000-8000-0000000000e0', '28000000-0000-4000-8000-000000000001', '28300000-0000-4000-8000-0000000000e0', '28400000-0000-4000-8000-000000000001', 25200, '28500000-0000-4000-8000-000000000001'),
  ('28600000-0000-4000-8000-0000000000a0', '28000000-0000-4000-8000-000000000001', '28300000-0000-4000-8000-0000000000a0', '28400000-0000-4000-8000-000000000001', 25200, '28500000-0000-4000-8000-000000000001'),
  ('28600000-0000-4000-8000-0000000000b0', '28000000-0000-4000-8000-000000000001', '28300000-0000-4000-8000-0000000000b0', '28400000-0000-4000-8000-000000000001', 25200, '28500000-0000-4000-8000-000000000002');
insert into public.trip_instance (id, operator_id, service_date, kind, trip_id, pattern_id, route_id, vehicle_id, status, progress_m, started_at) values
  ('28700000-0000-4000-8000-0000000000e0', '28000000-0000-4000-8000-000000000001', current_date, 'scheduled', '28600000-0000-4000-8000-0000000000e0', '28300000-0000-4000-8000-0000000000e0', '28100000-0000-4000-8000-0000000000e0', '28500000-0000-4000-8000-000000000001', 'active', 1234, now()),
  ('28700000-0000-4000-8000-0000000000a0', '28000000-0000-4000-8000-000000000001', current_date, 'scheduled', '28600000-0000-4000-8000-0000000000a0', '28300000-0000-4000-8000-0000000000a0', '28100000-0000-4000-8000-0000000000a0', '28500000-0000-4000-8000-000000000001', 'active', 1234, now()),
  ('28700000-0000-4000-8000-0000000000b0', '28000000-0000-4000-8000-000000000001', current_date, 'scheduled', '28600000-0000-4000-8000-0000000000b0', '28300000-0000-4000-8000-0000000000b0', '28100000-0000-4000-8000-0000000000b0', '28500000-0000-4000-8000-000000000002', 'active', 1234, now());
insert into public.trip_instance (id, operator_id, service_date, kind, vehicle_id, status, progress_m, title, started_at) values
  ('28700000-0000-4000-8000-0000000000c0', '28000000-0000-4000-8000-000000000001', current_date, 'live', '28500000-0000-4000-8000-000000000001', 'active', 1234, '{"en": "IL"}', now()),
  ('28700000-0000-4000-8000-0000000000d0', '28000000-0000-4000-8000-000000000001', current_date, 'live', null, 'active', 1234, '{"en": "IN"}', now());

insert into public.audience (id, operator_id, name) values
  ('28800000-0000-4000-8000-0000000000e0', '28000000-0000-4000-8000-000000000001', '{"en": "aud_E"}'),
  ('28800000-0000-4000-8000-0000000000a0', '28000000-0000-4000-8000-000000000001', '{"en": "aud_M"}'),
  ('28800000-0000-4000-8000-0000000000c0', '28000000-0000-4000-8000-000000000001', '{"en": "aud_L"}');
insert into public.audience_route (operator_id, audience_id, route_id, can_see_map) values
  ('28000000-0000-4000-8000-000000000001', '28800000-0000-4000-8000-0000000000e0', '28100000-0000-4000-8000-0000000000e0', false),
  ('28000000-0000-4000-8000-000000000001', '28800000-0000-4000-8000-0000000000a0', '28100000-0000-4000-8000-0000000000a0', true);
insert into public.trip_instance_audience (operator_id, trip_instance_id, audience_id, can_see_map) values
  ('28000000-0000-4000-8000-000000000001', '28700000-0000-4000-8000-0000000000c0', '28800000-0000-4000-8000-0000000000c0', false);
insert into public.membership (operator_id, device_id, audience_id) values
  ('28000000-0000-4000-8000-000000000001', 'f2800000-0000-4000-8000-00000000000e', '28800000-0000-4000-8000-0000000000e0'),
  ('28000000-0000-4000-8000-000000000001', 'f2800000-0000-4000-8000-00000000000a', '28800000-0000-4000-8000-0000000000a0'),
  ('28000000-0000-4000-8000-000000000001', 'f2800000-0000-4000-8000-00000000000c', '28800000-0000-4000-8000-0000000000c0');

insert into public.vehicle_state (vehicle_id, operator_id, phase, trip_instance_id, location, recorded_at) values
  ('28500000-0000-4000-8000-000000000001', '28000000-0000-4000-8000-000000000001', 'on_trip', '28700000-0000-4000-8000-0000000000a0', 'SRID=4326;POINT(135.75 35.0)', now()),
  ('28500000-0000-4000-8000-000000000002', '28000000-0000-4000-8000-000000000001', 'on_trip', '28700000-0000-4000-8000-0000000000b0', 'SRID=4326;POINT(135.76 35.0)', now());

-- Privileges -----------------------------------------------------------------

select ok(not has_table_privilege('anon', 'public.staff_trip_instance', 'select'), 'anon cannot read staff_trip_instance');
select ok(not has_table_privilege('anon', 'public.staff_trip', 'select'), 'anon cannot read staff_trip');
select ok(has_table_privilege('authenticated', 'public.staff_trip_instance', 'select'), 'authenticated may query staff_trip_instance');
select ok(not has_table_privilege('authenticated', 'public.staff_trip_instance', 'insert'), 'staff_trip_instance is read-only');
select ok(not has_table_privilege('authenticated', 'public.staff_trip', 'update'), 'staff_trip is read-only');

-- Editor: every trip of the operator, with vehicle and progress ---------------

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2800000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);

select is((select count(*)::int from public.staff_trip_instance where operator_id = '28000000-0000-4000-8000-000000000001'), 5,
  'editor: all five instances in staff_trip_instance');
select results_eq(
  $$select id from public.staff_trip_instance where operator_id = '28000000-0000-4000-8000-000000000001' order by id$$,
  $$select id from public.trip_instance where operator_id = '28000000-0000-4000-8000-000000000001' order by id$$,
  'editor: staff_trip_instance has the rows trip_instance shows');
select is((select progress_m from public.staff_trip_instance where id = '28700000-0000-4000-8000-0000000000e0'), 1234::double precision,
  'editor: progress of the arrival-time trip');
select is((select vehicle_id from public.staff_trip_instance where id = '28700000-0000-4000-8000-0000000000b0'), '28500000-0000-4000-8000-000000000002'::uuid,
  'editor: vehicle of the public trip');
select results_eq(
  $$select id, vehicle_id from public.staff_trip where operator_id = '28000000-0000-4000-8000-000000000001' order by id$$,
  $$values ('28600000-0000-4000-8000-0000000000a0'::uuid, '28500000-0000-4000-8000-000000000001'::uuid),
           ('28600000-0000-4000-8000-0000000000b0'::uuid, '28500000-0000-4000-8000-000000000002'::uuid),
           ('28600000-0000-4000-8000-0000000000e0'::uuid, '28500000-0000-4000-8000-000000000001'::uuid)$$,
  'editor: staff_trip has every trip with its usual vehicle');
-- Embedding through the view works as on the table (the Office's dashboard).
select is((select count(*)::int from public.staff_trip_instance v join public.trip t on t.id = v.trip_id
            where v.operator_id = '28000000-0000-4000-8000-000000000001'), 3,
  'editor: staff_trip_instance joins to trip');

-- Driver D (drives V1): the same rows as on the table ------------------------

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2800000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);

select results_eq(
  $$select id from public.staff_trip_instance where operator_id = '28000000-0000-4000-8000-000000000001' order by id$$,
  $$select id from public.trip_instance where operator_id = '28000000-0000-4000-8000-000000000001' order by id$$,
  'driver: staff_trip_instance has the rows trip_instance shows');
select is((select count(*)::int from public.staff_trip_instance where operator_id = '28000000-0000-4000-8000-000000000001'), 4,
  'driver: the three instances on V1 and the one without vehicle, not the public trip on V2');
select results_eq(
  $$select id from public.staff_trip where operator_id = '28000000-0000-4000-8000-000000000001' order by id$$,
  $$select id from public.trip where operator_id = '28000000-0000-4000-8000-000000000001' order by id$$,
  'driver: staff_trip has the rows trip shows');

-- Driver D2 (drives nothing) --------------------------------------------------

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2800000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);

select results_eq(
  $$select id from public.staff_trip_instance where operator_id = '28000000-0000-4000-8000-000000000001' order by id$$,
  $$select id from public.trip_instance where operator_id = '28000000-0000-4000-8000-000000000001' order by id$$,
  'driver without vehicle: staff_trip_instance has the rows trip_instance shows');
select results_eq(
  $$select id from public.staff_trip_instance where operator_id = '28000000-0000-4000-8000-000000000001'$$,
  $$values ('28700000-0000-4000-8000-0000000000d0'::uuid)$$,
  'driver without vehicle: only the trip without vehicle');

-- Riders: no rows at any level ------------------------------------------------

-- Arrival-time route rider.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2800000-0000-4000-8000-00000000000e", "role": "authenticated", "is_anonymous": true}', true);
select ok((select count(*) from public.trip_instance where id = '28700000-0000-4000-8000-0000000000e0') = 1,
  'eta rider: reads the trip itself (sanity)');
select is((select count(*)::int from public.staff_trip_instance), 0, 'eta rider: no rows in staff_trip_instance');
select is((select count(*)::int from public.staff_trip), 0, 'eta rider: no rows in staff_trip');

-- Map route rider.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2800000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select ok((select count(*) from public.trip_instance where id = '28700000-0000-4000-8000-0000000000a0') = 1,
  'map rider: reads the trip itself (sanity)');
select is((select count(*)::int from public.staff_trip_instance), 0, 'map rider: no rows in staff_trip_instance');
select is((select count(*)::int from public.staff_trip), 0, 'map rider: no rows in staff_trip');

-- Arrival-time audience of the live trip.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2800000-0000-4000-8000-00000000000c", "role": "authenticated", "is_anonymous": true}', true);
select ok((select count(*) from public.trip_instance where id = '28700000-0000-4000-8000-0000000000c0') = 1,
  'live-trip eta rider: reads the trip itself (sanity)');
select is((select count(*)::int from public.staff_trip_instance), 0, 'live-trip eta rider: no rows in staff_trip_instance');
select is((select count(*)::int from public.staff_trip), 0, 'live-trip eta rider: no rows in staff_trip');

-- Signed-in device without membership (public route only).
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2800000-0000-4000-8000-0000000000ff", "role": "authenticated", "is_anonymous": true}', true);
select ok((select count(*) from public.trip_instance where id = '28700000-0000-4000-8000-0000000000b0') = 1,
  'public visitor (signed in): reads the public trip itself (sanity)');
select is((select count(*)::int from public.staff_trip_instance), 0, 'public visitor (signed in): no rows in staff_trip_instance');
select is((select count(*)::int from public.staff_trip), 0, 'public visitor (signed in): no rows in staff_trip');

-- Not signed in.
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select ok((select count(*) from public.trip_instance where id = '28700000-0000-4000-8000-0000000000b0') = 1,
  'anon: reads the public trip itself (sanity)');
select throws_ok($$select * from public.staff_trip_instance$$, '42501', null, 'anon: staff_trip_instance is refused');
select throws_ok($$select * from public.staff_trip$$, '42501', null, 'anon: staff_trip is refused');

reset role;

-- Column privileges (step 3) ----------------------------------------------------

-- The API roles read every column but the hidden ones; a column added later
-- fails here until a migration decides whether riders may read it.
select results_eq(
  $$select column_name::text from information_schema.columns
     where table_schema = 'public' and table_name = 'trip_instance'
       and column_name not in ('progress_m', 'vehicle_id', 'run', 'ended_by', 'end_reason') order by 1$$,
  $$select column_name::text from information_schema.column_privileges
     where table_schema = 'public' and table_name = 'trip_instance'
       and grantee = 'authenticated' and privilege_type = 'SELECT' order by 1$$,
  'authenticated selects every trip_instance column but progress_m, vehicle_id, run, ended_by and end_reason (server#9, server#237: staff only)');
select results_eq(
  $$select column_name::text from information_schema.column_privileges
     where table_schema = 'public' and table_name = 'trip_instance'
       and grantee = 'authenticated' and privilege_type = 'SELECT' order by 1$$,
  $$select column_name::text from information_schema.column_privileges
     where table_schema = 'public' and table_name = 'trip_instance'
       and grantee = 'anon' and privilege_type = 'SELECT' order by 1$$,
  'anon selects the same trip_instance columns');
select results_eq(
  $$select column_name::text from information_schema.columns
     where table_schema = 'public' and table_name = 'trip'
       and column_name <> 'vehicle_id' order by 1$$,
  $$select column_name::text from information_schema.column_privileges
     where table_schema = 'public' and table_name = 'trip'
       and grantee = 'authenticated' and privilege_type = 'SELECT' order by 1$$,
  'authenticated selects every trip column but vehicle_id');
select results_eq(
  $$select column_name::text from information_schema.column_privileges
     where table_schema = 'public' and table_name = 'trip'
       and grantee = 'authenticated' and privilege_type = 'SELECT' order by 1$$,
  $$select column_name::text from information_schema.column_privileges
     where table_schema = 'public' and table_name = 'trip'
       and grantee = 'anon' and privilege_type = 'SELECT' order by 1$$,
  'anon selects the same trip columns');
-- The staff views keep every column of their table.
select results_eq(
  $$select column_name::text from information_schema.columns where table_schema = 'public' and table_name = 'staff_trip_instance' order by 1$$,
  $$select column_name::text from information_schema.columns where table_schema = 'public' and table_name = 'trip_instance' order by 1$$,
  'staff_trip_instance has every trip_instance column');
select results_eq(
  $$select column_name::text from information_schema.columns where table_schema = 'public' and table_name = 'staff_trip' order by 1$$,
  $$select column_name::text from information_schema.columns where table_schema = 'public' and table_name = 'trip' order by 1$$,
  'staff_trip has every trip column');

-- Arrival-time route rider: times and stop states, no vehicle or progress.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2800000-0000-4000-8000-00000000000e", "role": "authenticated", "is_anonymous": true}', true);
select throws_ok($$select progress_m from public.trip_instance$$, '42501', null, 'eta rider: progress_m is refused');
select throws_ok($$select vehicle_id from public.trip_instance$$, '42501', null, 'eta rider: trip_instance.vehicle_id is refused');
select throws_ok($$select * from public.trip_instance$$, '42501', null, 'eta rider: select * on trip_instance is refused');
select throws_ok($$select vehicle_id from public.trip$$, '42501', null, 'eta rider: trip.vehicle_id is refused');
select throws_ok($$select count(*) from public.trip_instance where vehicle_id is not null$$, '42501', null, 'eta rider: no filtering on vehicle_id either');
select throws_ok($$select count(*) from public.trip_instance where progress_m > 1000$$, '42501', null, 'eta rider: no filtering on progress_m either');
-- What the rider app reads (rider-app supabase_api.dart fetchTripInstances).
select is(
  (select count(*)::int from (
     select id, operator_id, trip_id, pattern_id, route_id, service_date, kind, status,
            off_route_since, progress_at, title, visible_until, updated_at
       from public.trip_instance where id = '28700000-0000-4000-8000-0000000000e0') x),
  1, 'eta rider: still reads the columns the rider app asks for');
select lives_ok(
  $$select stop_sequence, state, eta, arrived_at, departed_at, passed_at, updated_at
      from public.stop_event where trip_instance_id = '28700000-0000-4000-8000-0000000000e0'$$,
  'eta rider: still reads stop states and ETAs (stop_event)');
select is((select count(*)::int from public.trip where id = '28600000-0000-4000-8000-0000000000e0' and start_time = 25200), 1,
  'eta rider: still reads the trip''s start time');
select results_eq(
  $$select trip_instance_id from public.vehicle_state where operator_id = '28000000-0000-4000-8000-000000000001'$$,
  $$values ('28700000-0000-4000-8000-0000000000b0'::uuid)$$,
  'eta rider: no position on the map route, only the public route''s bus');

-- Live-trip arrival-time audience.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2800000-0000-4000-8000-00000000000c", "role": "authenticated", "is_anonymous": true}', true);
select throws_ok($$select progress_m, vehicle_id from public.trip_instance where id = '28700000-0000-4000-8000-0000000000c0'$$, '42501', null,
  'live-trip eta rider: progress and vehicle are refused');
select is((select title->>'en' from public.trip_instance where id = '28700000-0000-4000-8000-0000000000c0'), 'IL',
  'live-trip eta rider: still reads the live trip');
select throws_ok(
  $$select public.save_live_trip(p_trip_id => '28700000-0000-4000-8000-0000000000c0', p_title => '{"en": "x"}')$$,
  '42501', null, 'live-trip eta rider: save_live_trip refuses the trip it can read');

-- Map route rider: loses the raw columns, keeps the position.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f2800000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select throws_ok($$select progress_m, vehicle_id from public.trip_instance where id = '28700000-0000-4000-8000-0000000000a0'$$, '42501', null,
  'map rider: progress and vehicle columns are refused');
select results_eq(
  $$select trip_instance_id from public.vehicle_state where operator_id = '28000000-0000-4000-8000-000000000001' order by 1$$,
  $$values ('28700000-0000-4000-8000-0000000000a0'::uuid), ('28700000-0000-4000-8000-0000000000b0'::uuid)$$,
  'map rider: still sees the bus on the map trip (and the public one) in vehicle_state');

-- Not signed in: the public route.
reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select throws_ok($$select progress_m from public.trip_instance$$, '42501', null, 'anon: progress_m is refused');
select throws_ok($$select vehicle_id from public.trip$$, '42501', null, 'anon: trip.vehicle_id is refused');
select is((select status::text from public.trip_instance where id = '28700000-0000-4000-8000-0000000000b0'), 'active',
  'anon: still reads the public trip');
select results_eq(
  $$select trip_instance_id from public.vehicle_state where operator_id = '28000000-0000-4000-8000-000000000001'$$,
  $$values ('28700000-0000-4000-8000-0000000000b0'::uuid)$$,
  'anon: still sees the bus on the public trip (vehicle_state), not the map route''s');

-- Staff: the tables refuse the columns too; the views and writes work.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2800000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select throws_ok($$select vehicle_id from public.trip_instance$$, '42501', null, 'editor: trip_instance.vehicle_id is refused on the table');
select is((select vehicle_id from public.staff_trip_instance where id = '28700000-0000-4000-8000-0000000000e0'),
  '28500000-0000-4000-8000-000000000001'::uuid, 'editor: reads the vehicle through staff_trip_instance');
select lives_ok($$update public.trip_instance set vehicle_id = '28500000-0000-4000-8000-000000000002' where id = '28700000-0000-4000-8000-0000000000e0'$$,
  'editor: changes a trip''s vehicle');
select is((select vehicle_id from public.staff_trip_instance where id = '28700000-0000-4000-8000-0000000000e0'),
  '28500000-0000-4000-8000-000000000002'::uuid, 'editor: the change is saved');
select lives_ok($$update public.trip set vehicle_id = '28500000-0000-4000-8000-000000000002' where id = '28600000-0000-4000-8000-0000000000e0'$$,
  'editor: changes a trip''s usual vehicle');
select is((select vehicle_id from public.staff_trip where id = '28600000-0000-4000-8000-0000000000e0'),
  '28500000-0000-4000-8000-000000000002'::uuid, 'editor: the usual vehicle is saved');
select lives_ok($$insert into public.trip_instance (operator_id, service_date, kind, vehicle_id, title)
                  values ('28000000-0000-4000-8000-000000000001', current_date, 'live', '28500000-0000-4000-8000-000000000001', '{"en": "new"}')$$,
  'editor: starts a trip with a vehicle');

-- save_live_trip (runs with the caller's rights) still works for a driver.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2800000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
create temp table saved on commit drop as
select public.save_live_trip(
  p_operator_id => '28000000-0000-4000-8000-000000000001', p_title => '{"en": "D1"}',
  p_vehicle_id => '28500000-0000-4000-8000-000000000001') as r;
select is((select r->'trip'->>'vehicle_id' from saved), '28500000-0000-4000-8000-000000000001',
  'driver: save_live_trip creates a trip and returns its vehicle');
select is(
  (public.save_live_trip(p_trip_id => (select (r->>'id')::uuid from saved), p_title => '{"en": "D1 renamed"}',
     p_vehicle_id => '28500000-0000-4000-8000-000000000001'))->'trip'->>'title',
  '{"en": "D1 renamed"}', 'driver: save_live_trip edits the trip');
-- Saving the same values again does not update the row (same row version).
reset role;
create temp table before_noop on commit drop as
select ti.ctid::text as c from public.trip_instance ti where ti.id = (select (r->>'id')::uuid from saved);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2800000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select public.save_live_trip(p_trip_id => (select (r->>'id')::uuid from saved), p_title => '{"en": "D1 renamed"}',
  p_vehicle_id => '28500000-0000-4000-8000-000000000001');
reset role;
select is((select ti.ctid::text from public.trip_instance ti where ti.id = (select (r->>'id')::uuid from saved)),
  (select c from before_noop), 'driver: a save that changes nothing leaves the trip row untouched');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2800000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.save_live_trip(p_trip_id => '28700000-0000-4000-8000-0000000000b0', p_title => '{"en": "x"}')$$,
  '42501', null, 'driver: save_live_trip refuses a trip on another vehicle');

reset role;
select * from finish();
rollback;
