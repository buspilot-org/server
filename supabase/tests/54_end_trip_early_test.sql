-- The crew ends a trip early (20270119100000_end_trip_early.sql, server#237),
-- and cancels one only while it has not started (20270319100000_end_trip_only_planned.sql, server#512).
--
-- Fixture (operator X)
--   vehicles: B1, B2
--   staff: owner OW, editor E, driver D (drives the open shift on B1),
--          assistant A (on that shift), driver DL (left that shift),
--          driver D2 (no shift); U is staff of another operator
--   trip TA (usual vehicle B1), TB (any vehicle), TC (B2), 2 stops each
--   instances: I1 TA today planned; I2 TA +1 day active, first stop departed;
--          I3 TA +2 days active, final stop arrived; I4 TB today planned;
--          I5 TC today planned; I6 TA +3 days completed; I7 TA +4 days
--          planned (Office cancels it); I8 TA +5 days planned, I9 TA +6 days
--          active, I10 TA +7 days planned (only while not started, server#512);
--          I11 TD (12:00, usual vehicle B1) today planned
--   rider R (anonymous account)
begin;
create extension if not exists pgtap with schema extensions;
select plan(44);

insert into auth.users (id, email, is_anonymous, raw_user_meta_data) values
  ('b5400000-0000-4000-8000-0000000000a1', 'owner-x@example.test', false, '{}'),
  ('b5400000-0000-4000-8000-0000000000e1', 'editor-x@example.test', false, '{}'),
  ('b5400000-0000-4000-8000-0000000000d1', 'd-x@example.test', false, '{}'),
  ('b5400000-0000-4000-8000-0000000000a2', 'a-x@example.test', false, '{}'),
  ('b5400000-0000-4000-8000-0000000000d3', 'dl-x@example.test', false, '{}'),
  ('b5400000-0000-4000-8000-0000000000d2', 'd2-x@example.test', false, '{}'),
  ('b5400000-0000-4000-8000-0000000000f1', 'u-other@example.test', false, '{}'),
  ('b5400000-0000-4000-8000-0000000000b1', null, true, '{}');

insert into public.operator (id, slug, name, timezone) values
  ('a5400000-0000-4000-8000-000000000001', 'end-early-test', '{"en": "X"}', 'Asia/Tokyo'),
  ('a5400000-0000-4000-8000-000000000002', 'end-early-other', '{"en": "O"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  ('a5400000-0000-4000-8000-000000000001', 'b5400000-0000-4000-8000-0000000000a1', 'owner'),
  ('a5400000-0000-4000-8000-000000000001', 'b5400000-0000-4000-8000-0000000000e1', 'editor'),
  ('a5400000-0000-4000-8000-000000000001', 'b5400000-0000-4000-8000-0000000000d1', 'driver'),
  ('a5400000-0000-4000-8000-000000000001', 'b5400000-0000-4000-8000-0000000000a2', 'driver'),
  ('a5400000-0000-4000-8000-000000000001', 'b5400000-0000-4000-8000-0000000000d3', 'driver'),
  ('a5400000-0000-4000-8000-000000000001', 'b5400000-0000-4000-8000-0000000000d2', 'driver'),
  ('a5400000-0000-4000-8000-000000000002', 'b5400000-0000-4000-8000-0000000000f1', 'owner');
insert into public.vehicle (id, operator_id, name, traccar_device_id, sign_in_required, active) values
  ('a5410000-0000-4000-8000-000000000001', 'a5400000-0000-4000-8000-000000000001', 'B1', null, true, true),
  ('a5410000-0000-4000-8000-000000000002', 'a5400000-0000-4000-8000-000000000001', 'B2', null, true, true);

insert into public.route (id, operator_id, name) values
  ('a5420000-0000-4000-8000-000000000001', 'a5400000-0000-4000-8000-000000000001', '{"en": "R"}');
insert into public.stop (id, operator_id, name, location) values
  ('a5430000-0000-4000-8000-000000000001', 'a5400000-0000-4000-8000-000000000001', '{"en": "S1"}', 'SRID=4326;POINT(135.2 34.7)'),
  ('a5430000-0000-4000-8000-000000000002', 'a5400000-0000-4000-8000-000000000001', '{"en": "S2"}', 'SRID=4326;POINT(135.21 34.7)');
insert into public.trip_pattern (id, operator_id, route_id, name) values
  ('a5440000-0000-4000-8000-000000000001', 'a5400000-0000-4000-8000-000000000001', 'a5420000-0000-4000-8000-000000000001', 'P');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('a5400000-0000-4000-8000-000000000001', 'a5440000-0000-4000-8000-000000000001', 1, 'a5430000-0000-4000-8000-000000000001', 0, 0),
  ('a5400000-0000-4000-8000-000000000001', 'a5440000-0000-4000-8000-000000000001', 2, 'a5430000-0000-4000-8000-000000000002', 600, 600);
insert into public.service_calendar (id, operator_id, name, weekdays, start_date, end_date) values
  ('a5450000-0000-4000-8000-000000000001', 'a5400000-0000-4000-8000-000000000001', 'all days', 127, '2026-01-01', '2030-12-31');
insert into public.trip (id, operator_id, pattern_id, service_calendar_id, start_time, vehicle_id) values
  ('a5460000-0000-4000-8000-0000000000a1', 'a5400000-0000-4000-8000-000000000001', 'a5440000-0000-4000-8000-000000000001', 'a5450000-0000-4000-8000-000000000001', 9 * 3600, 'a5410000-0000-4000-8000-000000000001'),
  ('a5460000-0000-4000-8000-0000000000b1', 'a5400000-0000-4000-8000-000000000001', 'a5440000-0000-4000-8000-000000000001', 'a5450000-0000-4000-8000-000000000001', 10 * 3600, null),
  ('a5460000-0000-4000-8000-0000000000c1', 'a5400000-0000-4000-8000-000000000001', 'a5440000-0000-4000-8000-000000000001', 'a5450000-0000-4000-8000-000000000001', 11 * 3600, 'a5410000-0000-4000-8000-000000000002'),
  ('a5460000-0000-4000-8000-0000000000d1', 'a5400000-0000-4000-8000-000000000001', 'a5440000-0000-4000-8000-000000000001', 'a5450000-0000-4000-8000-000000000001', 12 * 3600, 'a5410000-0000-4000-8000-000000000001');

insert into public.trip_instance (id, operator_id, service_date, kind, trip_id, vehicle_id, status, started_by, started_at) values
  ('a5470000-0000-4000-8000-000000000001', 'a5400000-0000-4000-8000-000000000001', current_date, 'scheduled', 'a5460000-0000-4000-8000-0000000000a1', null, 'planned', 'schedule', null),
  ('a5470000-0000-4000-8000-000000000002', 'a5400000-0000-4000-8000-000000000001', current_date + 1, 'scheduled', 'a5460000-0000-4000-8000-0000000000a1', 'a5410000-0000-4000-8000-000000000001', 'active', 'schedule', now()),
  ('a5470000-0000-4000-8000-000000000003', 'a5400000-0000-4000-8000-000000000001', current_date + 2, 'scheduled', 'a5460000-0000-4000-8000-0000000000a1', 'a5410000-0000-4000-8000-000000000001', 'active', 'schedule', now()),
  ('a5470000-0000-4000-8000-000000000004', 'a5400000-0000-4000-8000-000000000001', current_date, 'scheduled', 'a5460000-0000-4000-8000-0000000000b1', null, 'planned', 'schedule', null),
  ('a5470000-0000-4000-8000-000000000005', 'a5400000-0000-4000-8000-000000000001', current_date, 'scheduled', 'a5460000-0000-4000-8000-0000000000c1', null, 'planned', 'schedule', null),
  ('a5470000-0000-4000-8000-000000000006', 'a5400000-0000-4000-8000-000000000001', current_date + 3, 'scheduled', 'a5460000-0000-4000-8000-0000000000a1', 'a5410000-0000-4000-8000-000000000001', 'completed', 'schedule', now()),
  ('a5470000-0000-4000-8000-000000000007', 'a5400000-0000-4000-8000-000000000001', current_date + 4, 'scheduled', 'a5460000-0000-4000-8000-0000000000a1', null, 'planned', 'schedule', null),
  ('a5470000-0000-4000-8000-000000000008', 'a5400000-0000-4000-8000-000000000001', current_date + 5, 'scheduled', 'a5460000-0000-4000-8000-0000000000a1', null, 'planned', 'schedule', null),
  ('a5470000-0000-4000-8000-000000000009', 'a5400000-0000-4000-8000-000000000001', current_date + 6, 'scheduled', 'a5460000-0000-4000-8000-0000000000a1', 'a5410000-0000-4000-8000-000000000001', 'active', 'schedule', now()),
  ('a5470000-0000-4000-8000-000000000010', 'a5400000-0000-4000-8000-000000000001', current_date + 7, 'scheduled', 'a5460000-0000-4000-8000-0000000000a1', null, 'planned', 'schedule', null),
  ('a5470000-0000-4000-8000-000000000011', 'a5400000-0000-4000-8000-000000000001', current_date, 'scheduled', 'a5460000-0000-4000-8000-0000000000d1', null, 'planned', 'schedule', null);
insert into public.stop_event (operator_id, trip_instance_id, stop_sequence)
select 'a5400000-0000-4000-8000-000000000001', i.id, q.n
  from public.trip_instance i cross join (values (1), (2)) q (n)
 where i.operator_id = 'a5400000-0000-4000-8000-000000000001'
on conflict do nothing;
update public.stop_event set state = 'departed', arrived_at = now(), departed_at = now()
 where trip_instance_id = 'a5470000-0000-4000-8000-000000000002' and stop_sequence = 1;
update public.stop_event set state = 'departed', arrived_at = now(), departed_at = now()
 where trip_instance_id = 'a5470000-0000-4000-8000-000000000003' and stop_sequence = 1;
update public.stop_event set state = 'arrived', arrived_at = now()
 where trip_instance_id = 'a5470000-0000-4000-8000-000000000003' and stop_sequence = 2;

-- The open shift on B1: driver D, assistant A, DL left.
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by) values
  ('a5480000-0000-4000-8000-000000000001', 'a5400000-0000-4000-8000-000000000001', 'a5410000-0000-4000-8000-000000000001', 'B1', 'b5400000-0000-4000-8000-0000000000d1');
insert into public.shift_crew (operator_id, shift_id, user_id, role, joined_at, left_at) values
  ('a5400000-0000-4000-8000-000000000001', 'a5480000-0000-4000-8000-000000000001', 'b5400000-0000-4000-8000-0000000000d1', 'driver', now(), null),
  ('a5400000-0000-4000-8000-000000000001', 'a5480000-0000-4000-8000-000000000001', 'b5400000-0000-4000-8000-0000000000a2', 'assistant', now(), null),
  ('a5400000-0000-4000-8000-000000000001', 'a5480000-0000-4000-8000-000000000001', 'b5400000-0000-4000-8000-0000000000d3', 'assistant', now(), now());

create function pg_temp.st(p_id uuid) returns text language sql security definer as $$
  select status::text || '/' || coalesce(end_reason::text, '-') || '/' || coalesce(ended_by::text, '-') || '/' || (ended_at is not null)::text
    from public.trip_instance where id = p_id
$$;
create function pg_temp.states(p_id uuid) returns text[] language sql security definer as $$
  select array_agg(state::text order by stop_sequence) from public.stop_event where trip_instance_id = p_id
$$;
grant execute on function pg_temp.st(uuid), pg_temp.states(uuid) to authenticated;

set local role authenticated;

-- -----------------------------------------------------------------------------
-- Who may end a trip
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '', true);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000001')$$,
  '42501', 'not allowed to end this trip', 'not signed in: refused'
);
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000f1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000001')$$,
  '42501', 'not allowed to end this trip', 'staff of another operator: refused'
);
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000001')$$,
  '42501', 'not allowed to end this trip', 'a driver without a shift on the bus: refused'
);
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000d3", "role": "authenticated"}', true);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000001')$$,
  '42501', 'not allowed to end this trip', 'crew who left the shift: refused'
);
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000004')$$,
  '42501', 'not allowed to end this trip', 'the crew cannot cancel a trip any bus may run'
);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000005')$$,
  '42501', 'not allowed to end this trip', 'the crew cannot cancel another bus''s trip'
);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000007')$$,
  '42501', 'not allowed to end this trip', 'the crew cannot cancel a trip days ahead'
);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000099')$$,
  '42501', 'not allowed to end this trip', 'an unknown trip: refused'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000001'), 'planned/-/-/false', 'nothing changed');

-- -----------------------------------------------------------------------------
-- What it does
-- -----------------------------------------------------------------------------

-- Not started: won't run (its usual vehicle is B1, the instance has none yet).
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000001', 'breakdown'),
  '{"status": "cancelled"}'::jsonb, 'driver, not started: cancelled'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000001'), 'cancelled/breakdown/b5400000-0000-4000-8000-0000000000d1/true', 'who, why and when are kept');
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000001', 'accident'),
  '{"status": "already_ended", "trip_status": "cancelled"}'::jsonb, 'again: already ended'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000001'), 'cancelled/breakdown/b5400000-0000-4000-8000-0000000000d1/true', 'the first reason stays');

-- On the way: ends here. The assistant may (their phone does not drive).
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000002', 'road_closed'),
  '{"status": "ended"}'::jsonb, 'assistant, on the way: ended'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000002'), 'cancelled/road_closed/b5400000-0000-4000-8000-0000000000a2/true', 'stored as cancelled');
select is(
  pg_temp.states('a5470000-0000-4000-8000-000000000002'),
  array['departed', 'upcoming'], 'stop events stay: the stop not reached was not served'
);

-- At the final stop: completed, no reason.
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000003', 'other'),
  '{"status": "completed"}'::jsonb, 'at the final stop: completed'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000003'), 'completed/-/b5400000-0000-4000-8000-0000000000d1/true', 'completed, without a reason');


-- Editors may end any trip of the operator, also one any bus may run; no reason is fine.
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
-- Already completed by the engine.
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000006'),
  '{"status": "already_ended", "trip_status": "completed"}'::jsonb, 'completed trip: already ended'
);
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000004'),
  '{"status": "cancelled"}'::jsonb, 'editor: any trip'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000004'), 'cancelled/-/b5400000-0000-4000-8000-0000000000e1/true', 'no reason given');

-- -----------------------------------------------------------------------------
-- Only while it has not started (p_only_planned, server#512)
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000b1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000008', p_only_planned => true)$$,
  '42501', 'not allowed to end this trip', 'only planned: a rider is refused'
);
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000d2", "role": "authenticated"}', true);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000008', p_only_planned => true)$$,
  '42501', 'not allowed to end this trip', 'only planned: a driver without a shift on the bus is refused'
);
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000008', p_only_planned => true)$$,
  '42501', 'not allowed to end this trip', 'only planned: the crew cannot cancel a trip days ahead either'
);
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000f1", "role": "authenticated"}', true);
select throws_ok(
  $$select public.end_trip_early('a5470000-0000-4000-8000-000000000008', p_only_planned => true)$$,
  '42501', 'not allowed to end this trip', 'only planned: staff of another operator are refused'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000008'), 'planned/-/-/false', 'refused calls change nothing');

-- Two people cancel: the first one counts. (At the same moment, on two
-- connections: engine/test/db/trip-ends.test.ts.)
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000008', 'road_closed', true),
  '{"status": "cancelled"}'::jsonb, 'only planned, not started: cancelled'
);
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000008', 'other', true),
  '{"status": "already_ended", "trip_status": "cancelled"}'::jsonb, 'only planned, already cancelled: already ended'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000008'), 'cancelled/road_closed/b5400000-0000-4000-8000-0000000000e1/true', 'who cancelled first, why and when are kept');
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000006', p_only_planned => true),
  '{"status": "already_ended", "trip_status": "completed"}'::jsonb, 'only planned, completed: already ended'
);

-- The crew may use it too, for the trips they may end.
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000011', 'breakdown', true),
  '{"status": "cancelled"}'::jsonb, 'only planned, the crew, today''s trip: cancelled'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000011'), 'cancelled/breakdown/b5400000-0000-4000-8000-0000000000d1/true', 'the driver, why and when are kept');
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000009', 'breakdown', true),
  '{"status": "already_started", "trip_status": "active"}'::jsonb, 'only planned, the crew, running: already started'
);
select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);

-- The bus has left meanwhile: it keeps running.
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000009', 'other', true),
  '{"status": "already_started", "trip_status": "active"}'::jsonb, 'only planned, running: already started'
);
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000009', p_only_planned => null),
  '{"status": "already_started", "trip_status": "active"}'::jsonb, 'an unset value does not end a running trip'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000009'), 'active/-/-/false', 'the running trip is left as it is');
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000009', p_only_planned => false),
  '{"status": "ended"}'::jsonb, 'false: a running trip ends, as without the parameter'
);
select is(
  public.end_trip_early('a5470000-0000-4000-8000-000000000010', p_only_planned => true),
  '{"status": "cancelled"}'::jsonb, 'the owner, without a reason: cancelled'
);
select is(pg_temp.st('a5470000-0000-4000-8000-000000000010'), 'cancelled/-/b5400000-0000-4000-8000-0000000000a1/true', 'who and when are kept without a reason');

-- -----------------------------------------------------------------------------
-- Columns: staff read them through the view, riders not at all
-- -----------------------------------------------------------------------------

select is(
  (select end_reason::text from public.staff_trip_instance where id = 'a5470000-0000-4000-8000-000000000002'),
  'road_closed', 'staff read the reason through staff_trip_instance'
);
select ok(
  not has_column_privilege('authenticated', 'public.trip_instance', 'end_reason', 'select')
  and not has_column_privilege('anon', 'public.trip_instance', 'ended_by', 'select'),
  'riders cannot read who ended a trip, or why'
);
select ok(
  not has_function_privilege('anon', 'public.end_trip_early(uuid, public.trip_end_reason, boolean)', 'execute'),
  'anon cannot call it'
);

-- -----------------------------------------------------------------------------
-- Office's cancel tells the engine too (the trigger runs; the notification
-- itself is sent at commit and checked in the engine's db tests)
-- -----------------------------------------------------------------------------

select set_config('request.jwt.claims', '{"sub": "b5400000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
update public.trip_instance set status = 'cancelled' where id = 'a5470000-0000-4000-8000-000000000007';
select is(pg_temp.st('a5470000-0000-4000-8000-000000000007'), 'cancelled/-/-/false', 'Office cancel: a plain update, no ended_by');
select throws_ok(
  $$update public.trip_instance set end_reason = 'accident', ended_by = 'b5400000-0000-4000-8000-0000000000d1' where id = 'a5470000-0000-4000-8000-000000000007'$$,
  '42501', 'ended_by and end_reason are set by end_trip_early only', 'the audit columns cannot be written directly'
);

select * from finish();
rollback;
