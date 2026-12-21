-- Positions without the Traccar server (20261203110000_positions.sql,
-- server#41): recent_position (engine only, 48 hours), the trip track
-- archive (trigger, simplification, stop times, shift), RLS and retention.
--
-- Fixture
--   operator P; operator Q (another tenant)
--   staff of P: owner OW, editor E, driver D1 (on shift SH1), driver D2 (not)
--   rider R (anonymous device)
--   vehicle V1 of P (sign-in), shift SH1 on V1 with D1 tracking
--   live trip L1 on V1 with two planned stops, active; L2 on V1, active, no
--   positions; L3 on V1, planned (never ran). L1 and L2 run during SH1.
begin;
create extension if not exists pgtap with schema extensions;
select plan(37);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b1700000-0000-4000-8000-0000000000a1', 'owner-p@example.test', false, '{}'),
  ('b1700000-0000-4000-8000-0000000000e1', 'editor-p@example.test', false, '{}'),
  ('b1700000-0000-4000-8000-0000000000d1', 'd1-p@example.test', false, '{}'),
  ('b1700000-0000-4000-8000-0000000000d2', 'd2-p@example.test', false, '{}'),
  ('b1700000-0000-4000-8000-0000000000f1', null, true, '{}'),
  ('b1700000-0000-4000-8000-0000000000a9', 'owner-q@example.test', false, '{}');
insert into public.device (id) values ('b1700000-0000-4000-8000-0000000000f1');

insert into public.operator (id, slug, name) values
  ('a1700000-0000-4000-8000-000000000001', 'positions-test', '{"en": "P"}'),
  ('a1700000-0000-4000-8000-000000000002', 'positions-test-other', '{"en": "Q"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a1700000-0000-4000-8000-000000000001', 'b1700000-0000-4000-8000-0000000000a1', 'owner'),
  ('a1700000-0000-4000-8000-000000000001', 'b1700000-0000-4000-8000-0000000000e1', 'editor'),
  ('a1700000-0000-4000-8000-000000000001', 'b1700000-0000-4000-8000-0000000000d1', 'driver'),
  ('a1700000-0000-4000-8000-000000000001', 'b1700000-0000-4000-8000-0000000000d2', 'driver'),
  ('a1700000-0000-4000-8000-000000000002', 'b1700000-0000-4000-8000-0000000000a9', 'owner');
insert into public.vehicle (id, operator_id, name, sign_in_required) values
  ('a1710000-0000-4000-8000-000000000001', 'a1700000-0000-4000-8000-000000000001', 'V1', true);
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, tracking_device_id, started_at) values
  ('a1720000-0000-4000-8000-000000000001', 'a1700000-0000-4000-8000-000000000001', 'a1710000-0000-4000-8000-000000000001', 'V1',
   'bpv-0123456789abcdef0123456789abcdef', now() - interval '2 hours');
insert into public.shift_crew (operator_id, shift_id, user_id, role, tracking) values
  ('a1700000-0000-4000-8000-000000000001', 'a1720000-0000-4000-8000-000000000001', 'b1700000-0000-4000-8000-0000000000d1', 'driver', true);

insert into public.stop (id, operator_id, name, location) values
  ('a1730000-0000-4000-8000-000000000001', 'a1700000-0000-4000-8000-000000000001', '{"en": "A"}', 'SRID=4326;POINT(135.1900 34.6900)'),
  ('a1730000-0000-4000-8000-000000000002', 'a1700000-0000-4000-8000-000000000001', '{"en": "B"}', 'SRID=4326;POINT(135.2000 34.6900)');
insert into public.trip_instance (id, operator_id, service_date, kind, started_by, title, vehicle_id, status, started_at) values
  ('a1740000-0000-4000-8000-000000000001', 'a1700000-0000-4000-8000-000000000001', current_date, 'live', 'driver', '{"en": "L1"}',
   'a1710000-0000-4000-8000-000000000001', 'active', now() - interval '60 minutes'),
  ('a1740000-0000-4000-8000-000000000002', 'a1700000-0000-4000-8000-000000000001', current_date, 'live', 'driver', '{"en": "L2"}',
   'a1710000-0000-4000-8000-000000000001', 'active', now() - interval '10 minutes'),
  ('a1740000-0000-4000-8000-000000000003', 'a1700000-0000-4000-8000-000000000001', current_date, 'live', 'driver', '{"en": "L3"}',
   'a1710000-0000-4000-8000-000000000001', 'planned', null);
insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id) values
  ('a1700000-0000-4000-8000-000000000001', 'a1740000-0000-4000-8000-000000000001', 1, 'a1730000-0000-4000-8000-000000000001'),
  ('a1700000-0000-4000-8000-000000000001', 'a1740000-0000-4000-8000-000000000001', 2, 'a1730000-0000-4000-8000-000000000002');
update public.stop_event set state = 'departed', arrived_at = now() - interval '60 minutes', departed_at = now() - interval '58 minutes'
 where trip_instance_id = 'a1740000-0000-4000-8000-000000000001' and stop_sequence = 1;

-- L1's positions, as the engine writes them: 60 fixes along a straight line
-- east (with 1 m of GPS jitter), then a turn north. 10 s apart.
insert into public.recent_position (operator_id, vehicle_id, fix_time, shift_id, device_id, phase, trip_instance_id, location, speed_kmh, heading, accuracy_m)
select 'a1700000-0000-4000-8000-000000000001', 'a1710000-0000-4000-8000-000000000001',
       now() - interval '60 minutes' + make_interval(secs => i * 10),
       'a1720000-0000-4000-8000-000000000001', 'bpv-0123456789abcdef0123456789abcdef', 'on_trip',
       'a1740000-0000-4000-8000-000000000001',
       extensions.st_setsrid(extensions.st_makepoint(
         case when i < 60 then 135.19 + i * 0.0001 else 135.1959 end,
         case when i < 60 then 34.69 + (i % 2) * 0.00001 else 34.69 + (i - 59) * 0.0001 end), 4326)::extensions.geography,
       30, 90, 5
  from generate_series(0, 79) i;
-- Another vehicle's day is not part of L1: a position before L1 started.
insert into public.recent_position (operator_id, vehicle_id, fix_time, device_id, phase, trip_instance_id, location)
values ('a1700000-0000-4000-8000-000000000001', 'a1710000-0000-4000-8000-000000000001', now() - interval '61 minutes',
        'bpv-0123456789abcdef0123456789abcdef', 'after_trip', null, 'SRID=4326;POINT(135.0 34.0)');

-- -----------------------------------------------------------------------------
-- recent_position: shape and guards
-- -----------------------------------------------------------------------------

select col_is_pk('public', 'recent_position', array['vehicle_id', 'fix_time'], 'one position per vehicle and fix time');
select throws_ok(
  $$insert into public.recent_position (operator_id, vehicle_id, fix_time, device_id, phase, location)
    values ('a1700000-0000-4000-8000-000000000001', 'a1710000-0000-4000-8000-000000000001', now(), 'x', 'off_duty', 'SRID=4326;POINT(135 34)')$$,
  '23514', null, 'no coordinates outside on_trip and after_trip'
);
select throws_ok(
  $$insert into public.recent_position (operator_id, vehicle_id, fix_time, device_id, phase, location)
    values ('a1700000-0000-4000-8000-000000000001', 'a1710000-0000-4000-8000-000000000001', now(), 'x', 'on_trip', 'SRID=4326;POINT(135 34)'),
           ('a1700000-0000-4000-8000-000000000001', 'a1710000-0000-4000-8000-000000000001', now(), 'x', 'on_trip', 'SRID=4326;POINT(135 34)')$$,
  '23505', null, 'the same fix twice is refused (the engine writes on conflict do nothing)'
);
select throws_ok(
  $$insert into public.recent_position (operator_id, vehicle_id, fix_time, device_id, phase, location)
    values ('a1700000-0000-4000-8000-000000000002', 'a1710000-0000-4000-8000-000000000001', now(), 'x', 'on_trip', 'SRID=4326;POINT(135 34)')$$,
  '23503', null, 'a vehicle of another operator is refused'
);
select ok(
  (select relrowsecurity from pg_class where oid = 'public.recent_position'::regclass),
  'recent_position has RLS on'
);
select is(
  (select count(*)::int from pg_policies where schemaname = 'public' and tablename = 'recent_position'),
  0, '… and no policy: engine only'
);
select ok(not has_table_privilege('authenticated', 'public.recent_position', 'select'), 'authenticated cannot read recent positions');
select ok(not has_table_privilege('anon', 'public.recent_position', 'select'), 'anon cannot read recent positions');

-- -----------------------------------------------------------------------------
-- Trip track archive
-- -----------------------------------------------------------------------------

-- The engine completes L1 at the last fix; its stop events are written first.
update public.stop_event set state = 'arrived', arrived_at = now() - interval '47 minutes'
 where trip_instance_id = 'a1740000-0000-4000-8000-000000000001' and stop_sequence = 2;
update public.stop_event set state = 'departed', departed_at = now() - interval '47 minutes'
 where trip_instance_id = 'a1740000-0000-4000-8000-000000000001' and stop_sequence = 2;
update public.trip_instance set status = 'completed', ended_at = now() - interval '60 minutes' + make_interval(secs => 790)
 where id = 'a1740000-0000-4000-8000-000000000001';

select is(
  (select count(*)::int from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  1, 'completing a trip that ran archives its track'
);
select is(
  (select position_count from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  80, '… from the vehicle''s positions between start and end (not the one before)'
);
select is(
  (select extensions.geometrytype(track) from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  'LINESTRINGM', '… as a LineStringM'
);
select ok(
  (select extensions.st_npoints(track) between 3 and 6 from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  '… simplified: the straight part with 1 m jitter collapses to a few points'
);
select is(
  (select extensions.st_m(extensions.st_startpoint(track))::bigint from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  (select extract(epoch from now() - interval '60 minutes')::bigint),
  '… M is the fix time (Unix seconds); the first point is the first fix'
);
select is(
  (select extensions.st_m(extensions.st_endpoint(track))::bigint from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  (select extract(epoch from now() - interval '60 minutes' + make_interval(secs => 790))::bigint),
  '… and the last point the last fix'
);
select ok(
  (select extensions.st_distance(extensions.st_pointn(track, 2)::extensions.geography, 'SRID=4326;POINT(135.1959 34.69)'::extensions.geography) < 2
     from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  '… the turn is kept'
);
select is(
  (select stops from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  (select jsonb_agg(jsonb_build_object('sequence', se.stop_sequence, 'stop_id', tis.stop_id, 'state', se.state,
            'arrived_at', se.arrived_at, 'departed_at', se.departed_at, 'passed_at', se.passed_at) order by se.stop_sequence)
     from public.stop_event se join public.trip_instance_stop tis using (trip_instance_id, stop_sequence)
    where se.trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  '… with the stop times'
);
select results_eq(
  $$select vehicle_id, vehicle_name, shift_id, status::text, kind::text, title ->> 'en'
      from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'$$,
  $$values ('a1710000-0000-4000-8000-000000000001'::uuid, 'V1', 'a1720000-0000-4000-8000-000000000001'::uuid, 'completed', 'live', 'L1')$$,
  '… the vehicle, the shift that ran it, the status and the trip'
);

-- L2: cancelled by staff after it started, no positions kept: a row without a line.
update public.trip_instance set status = 'cancelled', ended_at = now() where id = 'a1740000-0000-4000-8000-000000000002';
select results_eq(
  $$select status::text, position_count, track is null from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000002'$$,
  $$values ('cancelled', 0, true)$$,
  'a trip cancelled after it started is archived too; without positions there is no line'
);
-- L3: never ran.
update public.trip_instance set status = 'cancelled' where id = 'a1740000-0000-4000-8000-000000000003';
select is(
  (select count(*)::int from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000003'),
  0, 'a trip that never ran has no track'
);
-- Idempotent.
select lives_ok(
  $$select private.archive_trip_track('a1740000-0000-4000-8000-000000000001')$$,
  'archiving again changes nothing'
);
select is(
  (select count(*)::int from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  1, '… still one row'
);

-- Late positions: a phone's offline queue arrives after the trip ended. The
-- hourly job builds the track again (built in an earlier transaction here).
update public.trip_track set built_at = now() - interval '1 minute'
 where trip_instance_id = 'a1740000-0000-4000-8000-000000000001';
insert into public.recent_position (operator_id, vehicle_id, fix_time, shift_id, device_id, phase, trip_instance_id, location)
select 'a1700000-0000-4000-8000-000000000001', 'a1710000-0000-4000-8000-000000000001',
       now() - interval '60 minutes' + make_interval(secs => i * 10 + 5),
       'a1720000-0000-4000-8000-000000000001', 'bpv-0123456789abcdef0123456789abcdef', 'after_trip',
       'a1740000-0000-4000-8000-000000000001',
       extensions.st_setsrid(extensions.st_makepoint(135.1959 + 0.001, 34.69 + i * 0.0001), 4326)::extensions.geography
  from generate_series(70, 74) i;
select private.purge_positions();
select is(
  (select position_count from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  85, 'positions that arrived after the track was built are added by the hourly job'
);
select ok(
  (select built_at = now() from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'),
  '… and the track is marked as built again'
);

-- A rebuild keeps the window and vehicle of the first build, even if staff
-- change the trip afterwards.
update public.trip_instance set started_at = now() - interval '30 minutes', ended_at = now()
 where id = 'a1740000-0000-4000-8000-000000000001';
select private.archive_trip_track('a1740000-0000-4000-8000-000000000001');
select results_eq(
  $$select position_count, started_at = now() - interval '60 minutes' from public.trip_track
     where trip_instance_id = 'a1740000-0000-4000-8000-000000000001'$$,
  $$values (85, true)$$,
  'a rebuild keeps the first build''s window'
);

-- A trip whose bus only stood still keeps a line (first and last point).
insert into public.trip_instance (id, operator_id, service_date, kind, started_by, title, vehicle_id, status, started_at) values
  ('a1740000-0000-4000-8000-000000000004', 'a1700000-0000-4000-8000-000000000001', current_date, 'live', 'driver', '{"en": "L4"}',
   'a1710000-0000-4000-8000-000000000001', 'active', now() - interval '5 hours');
insert into public.recent_position (operator_id, vehicle_id, fix_time, device_id, phase, trip_instance_id, location)
select 'a1700000-0000-4000-8000-000000000001', 'a1710000-0000-4000-8000-000000000001',
       now() - interval '5 hours' + make_interval(secs => i * 10), 'bpv-0123456789abcdef0123456789abcdef', 'on_trip',
       'a1740000-0000-4000-8000-000000000004', 'SRID=4326;POINT(135.19 34.69)'
  from generate_series(0, 5) i;
update public.trip_instance set status = 'completed', ended_at = now() - interval '5 hours' + interval '50 seconds'
 where id = 'a1740000-0000-4000-8000-000000000004';
select results_eq(
  $$select position_count, extensions.st_npoints(track) from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000004'$$,
  $$values (6, 2)$$,
  'a bus that only stood still: a line of its first and last point, not null'
);
delete from public.trip_track where trip_instance_id = 'a1740000-0000-4000-8000-000000000004';

-- -----------------------------------------------------------------------------
-- RLS on trip_track
-- -----------------------------------------------------------------------------

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "b1700000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select is((select count(*)::int from public.trip_track), 2, 'the owner reads every track of the operator');
select set_config('request.jwt.claims', '{"sub": "b1700000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is((select count(*)::int from public.trip_track), 2, 'an editor too');
select set_config('request.jwt.claims', '{"sub": "b1700000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(
  (select count(*)::int from public.trip_track where shift_id = 'a1720000-0000-4000-8000-000000000001'),
  2, 'a driver reads the tracks of their own shift (L1 and L2 ran in it)'
);
reset role;
update public.trip_track set shift_id = null where trip_instance_id = 'a1740000-0000-4000-8000-000000000002';
set local role authenticated;
select is(
  (select array_agg(trip_instance_id order by trip_instance_id) from public.trip_track),
  array['a1740000-0000-4000-8000-000000000001'::uuid],
  '… and no track of another shift (or none)'
);
select set_config('request.jwt.claims', '{"sub": "b1700000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select is((select count(*)::int from public.trip_track), 0, 'another driver reads none');
select set_config('request.jwt.claims', '{"sub": "b1700000-0000-4000-8000-0000000000f1", "role": "authenticated"}', true);
select is((select count(*)::int from public.trip_track), 0, 'a rider reads none');
select set_config('request.jwt.claims', '{"sub": "b1700000-0000-4000-8000-0000000000a9", "role": "authenticated"}', true);
select is((select count(*)::int from public.trip_track), 0, 'another operator''s owner reads none');
select set_config('request.jwt.claims', '{"sub": "b1700000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select throws_ok(
  $$delete from public.trip_track$$, '42501', null, 'not even the owner can change the archive'
);
reset role;

-- -----------------------------------------------------------------------------
-- Retention
-- -----------------------------------------------------------------------------

-- Recent positions: 48 hours. Trip tracks: the operator's trip track retention
-- (server#246), not the shift log's.
insert into public.recent_position (operator_id, vehicle_id, fix_time, device_id, phase, location) values
  ('a1700000-0000-4000-8000-000000000001', 'a1710000-0000-4000-8000-000000000001', now() - interval '49 hours', 'x', 'on_trip', 'SRID=4326;POINT(135 34)'),
  ('a1700000-0000-4000-8000-000000000001', 'a1710000-0000-4000-8000-000000000001', now() - interval '47 hours', 'x', 'on_trip', 'SRID=4326;POINT(135 34)');
update public.operator set trip_track_retention_days = 30, shift_log_retention_days = 1830 where id = 'a1700000-0000-4000-8000-000000000001';
update public.trip_track set ended_at = now() - interval '31 days', started_at = now() - interval '31 days 1 hour'
 where trip_instance_id = 'a1740000-0000-4000-8000-000000000002';
select private.purge_positions();
select is(
  (select count(*)::int from public.recent_position where fix_time < now() - interval '48 hours'),
  0, 'recent positions older than 48 hours are deleted'
);
select is(
  (select count(*)::int from public.recent_position where fix_time between now() - interval '48 hours' and now() - interval '46 hours'),
  1, '… newer ones stay'
);
select is(
  (select array_agg(trip_instance_id) from public.trip_track where operator_id = 'a1700000-0000-4000-8000-000000000001'),
  array['a1740000-0000-4000-8000-000000000001'::uuid],
  'trip tracks go after the operator''s trip track retention, counted from the trip''s end'
);
select is(
  (select schedule || ' ' || command from cron.job where jobname = 'buspilot-purge-positions'),
  '23 * * * * select private.purge_positions()',
  'the purge runs every hour'
);

select * from finish();
rollback;
