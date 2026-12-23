-- save_live_trip(p_pattern_id): live trips that follow a route (server#354).
begin;
create extension if not exists pgtap with schema extensions;
select plan(30);

insert into auth.users (id, email, is_anonymous) values
  ('fa000000-0000-4000-8000-0000000000e1', 'editor-ltp@example.test', false),
  ('fa000000-0000-4000-8000-0000000000d1', 'driver-ltp@example.test', false),
  ('fa000000-0000-4000-8000-0000000000e2', 'editor2-ltp@example.test', false);
insert into public.operator (id, slug, name) values
  ('f0000000-0000-4000-8000-000000000001', 'live-trip-pattern', '{"en": "O"}'),
  ('f0000000-0000-4000-8000-000000000002', 'live-trip-pattern-2', '{"en": "O2"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('f0000000-0000-4000-8000-000000000001', 'fa000000-0000-4000-8000-0000000000e1', 'editor'),
  ('f0000000-0000-4000-8000-000000000001', 'fa000000-0000-4000-8000-0000000000d1', 'driver'),
  ('f0000000-0000-4000-8000-000000000002', 'fa000000-0000-4000-8000-0000000000e2', 'editor');
insert into public.vehicle (id, operator_id, name) values
  ('f5000000-0000-4000-8000-000000000001', 'f0000000-0000-4000-8000-000000000001', 'V1'),
  ('f5000000-0000-4000-8000-000000000002', 'f0000000-0000-4000-8000-000000000001', 'V2');
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('f0000000-0000-4000-8000-000000000001', 'fa000000-0000-4000-8000-0000000000d1', 'f5000000-0000-4000-8000-000000000001');
insert into public.stop (id, operator_id, name, location) values
  ('f2000000-0000-4000-8000-000000000001', 'f0000000-0000-4000-8000-000000000001', '{"en": "S1"}', 'SRID=4326;POINT(135.7 35.0)'),
  ('f2000000-0000-4000-8000-000000000002', 'f0000000-0000-4000-8000-000000000001', '{"en": "S2"}', 'SRID=4326;POINT(135.71 35.0)');
insert into public.route (id, operator_id, name) values
  ('f1000000-0000-4000-8000-000000000001', 'f0000000-0000-4000-8000-000000000001', '{"en": "R"}'),
  ('f1000000-0000-4000-8000-000000000003', 'f0000000-0000-4000-8000-000000000001', '{"en": "Other"}'),
  ('f1000000-0000-4000-8000-000000000002', 'f0000000-0000-4000-8000-000000000002', '{"en": "R2"}');
insert into public.route (id, operator_id, name, active) values
  ('f1000000-0000-4000-8000-000000000004', 'f0000000-0000-4000-8000-000000000001', '{"en": "Off"}', false);
insert into public.audience (id, operator_id, name) values
  ('f6000000-0000-4000-8000-000000000001', 'f0000000-0000-4000-8000-000000000001', '{"en": "A"}');
insert into public.shape (id, operator_id, geom, source) values
  ('f7000000-0000-4000-8000-000000000001', 'f0000000-0000-4000-8000-000000000001', 'SRID=4326;LINESTRING(135.7 35.0, 135.71 35.0)', 'drawn');
-- P: two stops; P1: one stop; PA: archived; PX: the other operator's; PS: no
-- shape; PI: on a route that is not active.
insert into public.trip_pattern (id, operator_id, route_id, name, archived_at)
select x.id::uuid, x.op::uuid, x.route::uuid, x.name, x.archived
from (values
  ('f3000000-0000-4000-8000-000000000001', 'f0000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001', 'P', null::timestamptz),
  ('f3000000-0000-4000-8000-000000000002', 'f0000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001', 'P1', null),
  ('f3000000-0000-4000-8000-000000000003', 'f0000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001', 'PA', now()),
  ('f3000000-0000-4000-8000-000000000009', 'f0000000-0000-4000-8000-000000000002', 'f1000000-0000-4000-8000-000000000002', 'PX', null),
  ('f3000000-0000-4000-8000-000000000004', 'f0000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000001', 'PS', null),
  ('f3000000-0000-4000-8000-000000000005', 'f0000000-0000-4000-8000-000000000001', 'f1000000-0000-4000-8000-000000000004', 'PI', null)
) as x (id, op, route, name, archived);
update public.trip_pattern set shape_id = 'f7000000-0000-4000-8000-000000000001'
 where operator_id = 'f0000000-0000-4000-8000-000000000001' and name <> 'PS';
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset)
select 'f0000000-0000-4000-8000-000000000001', p.id::uuid, p.seq, p.stop::uuid, p.seq * 300, p.seq * 300
from (values
  ('f3000000-0000-4000-8000-000000000001', 0, 'f2000000-0000-4000-8000-000000000001'),
  ('f3000000-0000-4000-8000-000000000001', 1, 'f2000000-0000-4000-8000-000000000002'),
  ('f3000000-0000-4000-8000-000000000002', 0, 'f2000000-0000-4000-8000-000000000001'),
  ('f3000000-0000-4000-8000-000000000003', 0, 'f2000000-0000-4000-8000-000000000001'),
  ('f3000000-0000-4000-8000-000000000003', 1, 'f2000000-0000-4000-8000-000000000002'),
  ('f3000000-0000-4000-8000-000000000004', 0, 'f2000000-0000-4000-8000-000000000001'),
  ('f3000000-0000-4000-8000-000000000004', 1, 'f2000000-0000-4000-8000-000000000002'),
  ('f3000000-0000-4000-8000-000000000005', 0, 'f2000000-0000-4000-8000-000000000001'),
  ('f3000000-0000-4000-8000-000000000005', 1, 'f2000000-0000-4000-8000-000000000002')
) as p (id, seq, stop);

select ok(not has_function_privilege('anon', 'public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz, uuid, timestamptz)', 'execute'),
  'anon may not run it');
select is((select count(*)::integer from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'save_live_trip'), 1,
  'the old signature is gone');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "fa000000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);

-- New trip on a pattern
select lives_ok(
  $$ select set_config('test.t', public.save_live_trip(
       p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "Extra run"}',
       p_vehicle_id => 'f5000000-0000-4000-8000-000000000002', p_stops => '[]',
       p_not_before => ((current_date + 1) + time '08:00') at time zone 'Asia/Tokyo', p_service_date => current_date + 1,
       p_pattern_id => 'f3000000-0000-4000-8000-000000000001')::text, true) $$,
  'an editor creates a live trip that follows a pattern');
select is(current_setting('test.t')::jsonb #>> '{trip,pattern_id}', 'f3000000-0000-4000-8000-000000000001', 'it has the pattern');
select is(current_setting('test.t')::jsonb #>> '{trip,route_id}', 'f1000000-0000-4000-8000-000000000001', 'its route is the pattern''s');
select is(current_setting('test.t')::jsonb -> 'stops', '[]'::jsonb, 'no planned stops');
select is(current_setting('test.t')::jsonb #>> '{trip,kind}', 'live', 'it is a live trip');
select isnt(current_setting('test.t')::jsonb #>> '{trip,not_before}', null, 'with its earliest start');

-- Saved again
select lives_ok(
  $$ select public.save_live_trip(p_trip_id => (current_setting('test.t')::jsonb ->> 'id')::uuid, p_title => '{"en": "Renamed"}',
       p_route_id => 'f1000000-0000-4000-8000-000000000001', p_pattern_id => 'f3000000-0000-4000-8000-000000000001') $$,
  'saved again with the same pattern');
select is(
  (public.save_live_trip(p_trip_id => (current_setting('test.t')::jsonb ->> 'id')::uuid, p_title => '{"en": "Renamed"}',
     p_route_id => 'f1000000-0000-4000-8000-000000000001')) #>> '{trip,pattern_id}',
  'f3000000-0000-4000-8000-000000000001', 'without the argument the pattern stays');
select is(
  (public.save_live_trip(p_trip_id => (current_setting('test.t')::jsonb ->> 'id')::uuid, p_title => '{"en": "Again"}')) #>> '{trip,route_id}',
  'f1000000-0000-4000-8000-000000000001', 'without the route it stays too');
select throws_ok(
  $$ select public.save_live_trip(p_trip_id => (current_setting('test.t')::jsonb ->> 'id')::uuid, p_title => '{"en": "x"}', p_route_id => 'f1000000-0000-4000-8000-000000000003') $$,
  '23514', null, 'another route is refused');
select is(
  (public.save_live_trip(p_trip_id => (current_setting('test.t')::jsonb ->> 'id')::uuid, p_title => '{"en": "Again"}',
     p_audiences => '[{"audience_id": "f6000000-0000-4000-8000-000000000001"}]')) #>> '{audiences,0,audience_id}',
  'f6000000-0000-4000-8000-000000000001', 'it takes audiences like any live trip');
select throws_ok(
  $$ select public.save_live_trip(p_trip_id => (current_setting('test.t')::jsonb ->> 'id')::uuid, p_title => '{"en": "x"}',
       p_stops => '[{"stop_id": "f2000000-0000-4000-8000-000000000001", "stop_sequence": 10}]') $$,
  '23514', null, 'planned stops are refused later too');
select throws_ok(
  $$ select public.save_live_trip(p_trip_id => (current_setting('test.t')::jsonb ->> 'id')::uuid, p_title => '{"en": "x"}',
       p_route_id => 'f1000000-0000-4000-8000-000000000001', p_pattern_id => 'f3000000-0000-4000-8000-000000000002') $$,
  '23514', 'the pattern of a live trip cannot change; make a new trip', 'another pattern is refused');
select set_config('test.plain', public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "Plain"}')::text, true);
select throws_ok(
  $$ select public.save_live_trip(p_trip_id => (current_setting('test.plain')::jsonb ->> 'id')::uuid, p_title => '{"en": "x"}',
       p_pattern_id => 'f3000000-0000-4000-8000-000000000001') $$,
  '23514', null, 'a saved trip without a pattern does not get one');

-- Refused
select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "x"}', p_pattern_id => 'f3000000-0000-4000-8000-000000000009') $$,
  '23503', null, 'another operator''s pattern');
select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "x"}', p_pattern_id => 'f3000000-0000-4000-8000-000000000003') $$,
  '55000', 'pattern archived', 'an archived pattern');
select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "x"}', p_pattern_id => 'f3000000-0000-4000-8000-000000000002') $$,
  '22023', 'the pattern needs at least two stops', 'a pattern with one stop');
select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "x"}', p_pattern_id => 'f3000000-0000-4000-8000-000000000001',
       p_route_id => 'f1000000-0000-4000-8000-000000000003') $$,
  '23514', null, 'a route that is not the pattern''s');
select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "x"}', p_pattern_id => 'f3000000-0000-4000-8000-000000000001',
       p_stops => '[{"stop_id": "f2000000-0000-4000-8000-000000000001", "stop_sequence": 10}]') $$,
  '23514', 'planned stops are for live trips without a pattern', 'planned stops together with a pattern');

select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "x"}', p_pattern_id => 'f3000000-0000-4000-8000-000000000004') $$,
  '22023', 'the pattern has no shape', 'a pattern without a shape');
select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "x"}', p_pattern_id => 'f3000000-0000-4000-8000-000000000005') $$,
  '22023', 'the route of the pattern is not active', 'a pattern of a route that is not active');

-- Another operator's editor
select set_config('request.jwt.claims', '{"sub": "fa000000-0000-4000-8000-0000000000e2", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "x"}', p_pattern_id => 'f3000000-0000-4000-8000-000000000001') $$,
  '23503', 'the pattern is not a pattern of this operator', 'an editor of another operator does not see the pattern');

-- Drivers: their own vehicle only
select set_config('request.jwt.claims', '{"sub": "fa000000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select lives_ok(
  $$ select public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "D"}',
       p_vehicle_id => 'f5000000-0000-4000-8000-000000000001', p_pattern_id => 'f3000000-0000-4000-8000-000000000001') $$,
  'a driver creates one for their vehicle');
select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'f0000000-0000-4000-8000-000000000001', p_title => '{"en": "D"}',
       p_vehicle_id => 'f5000000-0000-4000-8000-000000000002', p_pattern_id => 'f3000000-0000-4000-8000-000000000001') $$,
  '42501', null, 'not for another vehicle');

-- Starting it makes the pattern's stop events, as for a scheduled trip.
reset role;
select is((select count(*)::integer from public.stop_event where trip_instance_id = (current_setting('test.t')::jsonb ->> 'id')::uuid), 0, 'no stop events before the start');
update public.trip_instance set status = 'active', started_at = now() where id = (current_setting('test.t')::jsonb ->> 'id')::uuid;
select is((select status::text from public.trip_instance where id = (current_setting('test.t')::jsonb ->> 'id')::uuid), 'active', 'it can start');
select is((select count(*)::integer from public.stop_event where trip_instance_id = (current_setting('test.t')::jsonb ->> 'id')::uuid and state = 'upcoming'), 2, 'one stop event per stop of the pattern');
select throws_ok(
  $$ update public.trip_pattern set archived_at = now() where id = 'f3000000-0000-4000-8000-000000000001' $$,
  '55006', null, 'its pattern cannot be archived while it runs');

select * from finish();
rollback;
