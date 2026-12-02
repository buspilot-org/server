-- Trip progress and vehicle for staff only (server#87):
-- 20261214100000_staff_trip_views.sql.
--
-- Fixture (operator Q, default visibility invited_eta)
--   routes: RE (invited_eta), RM (invited_map), RP (public), one pattern and
--   one timetable trip each: TE, TM (usual vehicle V1), TP (usual vehicle V2)
--   instances, all active, progress 1234 m: IE (TE), IM (TM), IP (TP), and a
--   live trip IL without route on V1
--   audiences: aud_E (route RE, arrival times), aud_M (route RM, map),
--              aud_L (live trip IL, arrival times)
--   riders: riderE in aud_E, riderM in aud_M, riderL in aud_L; anon
--   staff: editor E, driver D (drives V1), driver D2 (drives nothing)
begin;
create extension if not exists pgtap with schema extensions;
select plan(30);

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
  ('28700000-0000-4000-8000-0000000000c0', '28000000-0000-4000-8000-000000000001', current_date, 'live', '28500000-0000-4000-8000-000000000001', 'active', 1234, '{"en": "IL"}', now());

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

-- Privileges -----------------------------------------------------------------

select ok(not has_table_privilege('anon', 'public.staff_trip_instance', 'select'), 'anon cannot read staff_trip_instance');
select ok(not has_table_privilege('anon', 'public.staff_trip', 'select'), 'anon cannot read staff_trip');
select ok(has_table_privilege('authenticated', 'public.staff_trip_instance', 'select'), 'authenticated may query staff_trip_instance');
select ok(not has_table_privilege('authenticated', 'public.staff_trip_instance', 'insert'), 'staff_trip_instance is read-only');
select ok(not has_table_privilege('authenticated', 'public.staff_trip', 'update'), 'staff_trip is read-only');

-- Editor: every trip of the operator, with vehicle and progress ---------------

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e2800000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);

select is((select count(*)::int from public.staff_trip_instance where operator_id = '28000000-0000-4000-8000-000000000001'), 4,
  'editor: all four instances in staff_trip_instance');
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
select is((select count(*)::int from public.staff_trip_instance where operator_id = '28000000-0000-4000-8000-000000000001'), 3,
  'driver: the three instances on V1, not the public trip on V2');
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
select * from finish();
rollback;
