-- save_live_trip(p_planned_start): a planned start for live trips on a
-- pattern (server#355, 20270214100000_live_trip_planned_start.sql).
begin;
create extension if not exists pgtap with schema extensions;
select plan(35);

insert into auth.users (id, email, is_anonymous) values
  ('fb000000-0000-4000-8000-0000000000e1', 'editor-lps@example.test', false),
  ('fb000000-0000-4000-8000-0000000000d1', 'driver-lps@example.test', false);
insert into public.operator (id, slug, name, timezone) values
  ('fb000000-0000-4000-8000-000000000001', 'live-planned-start', '{"en": "O"}', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  ('fb000000-0000-4000-8000-000000000001', 'fb000000-0000-4000-8000-0000000000e1', 'editor'),
  ('fb000000-0000-4000-8000-000000000001', 'fb000000-0000-4000-8000-0000000000d1', 'driver');
insert into public.vehicle (id, operator_id, name) values
  ('fb500000-0000-4000-8000-000000000001', 'fb000000-0000-4000-8000-000000000001', 'V1'),
  ('fb500000-0000-4000-8000-000000000002', 'fb000000-0000-4000-8000-000000000001', 'V2'),
  ('fb500000-0000-4000-8000-000000000003', 'fb000000-0000-4000-8000-000000000001', 'V3');
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('fb000000-0000-4000-8000-000000000001', 'fb000000-0000-4000-8000-0000000000d1', 'fb500000-0000-4000-8000-000000000001');
insert into public.stop (id, operator_id, name, location) values
  ('fb200000-0000-4000-8000-000000000001', 'fb000000-0000-4000-8000-000000000001', '{"en": "S1"}', 'SRID=4326;POINT(135.7 35.0)'),
  ('fb200000-0000-4000-8000-000000000002', 'fb000000-0000-4000-8000-000000000001', '{"en": "S2"}', 'SRID=4326;POINT(135.71 35.0)');
insert into public.route (id, operator_id, name) values
  ('fb100000-0000-4000-8000-000000000001', 'fb000000-0000-4000-8000-000000000001', '{"en": "R"}');
insert into public.shape (id, operator_id, geom, source) values
  ('fb700000-0000-4000-8000-000000000001', 'fb000000-0000-4000-8000-000000000001', 'SRID=4326;LINESTRING(135.7 35.0, 135.71 35.0)', 'drawn');
insert into public.trip_pattern (id, operator_id, route_id, name, shape_id) values
  ('fb300000-0000-4000-8000-000000000001', 'fb000000-0000-4000-8000-000000000001', 'fb100000-0000-4000-8000-000000000001', 'P', 'fb700000-0000-4000-8000-000000000001');
insert into public.pattern_stop (operator_id, pattern_id, stop_sequence, stop_id, arrival_offset, departure_offset) values
  ('fb000000-0000-4000-8000-000000000001', 'fb300000-0000-4000-8000-000000000001', 1, 'fb200000-0000-4000-8000-000000000001', 0, 0),
  ('fb000000-0000-4000-8000-000000000001', 'fb300000-0000-4000-8000-000000000001', 2, 'fb200000-0000-4000-8000-000000000002', 900, 900);

-- The saved trip and its planned start.
create function pg_temp.trip_id() returns uuid language sql as $$ select (current_setting('test.t')::jsonb ->> 'id')::uuid $$;
create function pg_temp.planned() returns timestamptz language sql as $$
  select planned_start from public.staff_trip_instance where id = pg_temp.trip_id()
$$;
grant execute on function pg_temp.trip_id(), pg_temp.planned() to authenticated;

select ok(not has_function_privilege('anon', 'public.save_live_trip(uuid, uuid, jsonb, uuid, uuid, timestamptz, date, jsonb, jsonb, timestamptz, uuid, timestamptz)', 'execute'),
  'anon may not run save_live_trip');
select is((select count(*)::integer from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = 'save_live_trip'), 1,
  'the old signature is gone');
select ok('planned_start' = any (select unnest(attnames) from pg_publication_tables
    where pubname = 'buspilot_engine' and schemaname = 'public' and tablename = 'trip_instance'),
  'the engine''s change log sends planned_start');
select is(
  (select array_agg(a::text order by a::text) from pg_publication_tables, unnest(attnames) a
    where pubname = 'buspilot_engine' and schemaname = 'public' and tablename = 'trip_instance'),
  array['created_at', 'ended_at', 'id', 'kind', 'last_confirmed_stop_sequence', 'not_before', 'off_route_since', 'operator_id', 'pattern_id',
        'planned_start', 'progress_at', 'progress_m', 'route_id', 'run', 'service_date', 'started_at', 'started_by', 'status', 'title',
        'trip_id', 'vehicle_id', 'visible_until'],
  'and the other columns as before');

select ok(pg_get_triggerdef((select oid from pg_trigger where tgname = 'notify_live_change_update' and tgrelid = 'public.trip_instance'::regclass))
    ~ 'old\.planned_start IS DISTINCT FROM new\.planned_start', 'a changed planned start notifies the engine');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "fb000000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);

-- New trip
select lives_ok(
  $$ select set_config('test.t', public.save_live_trip(
       p_operator_id => 'fb000000-0000-4000-8000-000000000001', p_title => '{"en": "Extra run"}',
       p_vehicle_id => 'fb500000-0000-4000-8000-000000000001', p_pattern_id => 'fb300000-0000-4000-8000-000000000001',
       p_planned_start => '2047-03-05T07:30:00+09:00')::text, true) $$,
  'an editor creates an extra run with a planned start');
select is((current_setting('test.t')::jsonb #>> '{trip,planned_start}')::timestamptz, '2047-03-05T07:30:00+09:00'::timestamptz, 'it is returned');
select is(current_setting('test.t')::jsonb #>> '{trip,service_date}', '2047-03-05', 'without a service date: the planned start''s day, in the operator''s time zone');

-- Saved again
select lives_ok($$ select public.save_live_trip(p_trip_id => pg_temp.trip_id(), p_title => '{"en": "Renamed"}', p_vehicle_id => 'fb500000-0000-4000-8000-000000000001') $$,
  'a save without p_planned_start (a client that does not know it)');
select is(pg_temp.planned(), '2047-03-05T07:30:00+09:00'::timestamptz, 'keeps it');
select lives_ok($$ select public.save_live_trip(p_trip_id => pg_temp.trip_id(), p_title => '{"en": "Renamed"}', p_vehicle_id => 'fb500000-0000-4000-8000-000000000001',
  p_planned_start => '2047-03-05T07:40:00+09:00') $$, 'only the planned start changes');
select is(pg_temp.planned(), '2047-03-05T07:40:00+09:00'::timestamptz, 'it is saved');
select lives_ok($$ select public.save_live_trip(p_trip_id => pg_temp.trip_id(), p_title => '{"en": "Renamed"}', p_vehicle_id => 'fb500000-0000-4000-8000-000000000001',
  p_planned_start => '-infinity') $$, '-infinity');
select is(pg_temp.planned(), null, 'removes it');
select lives_ok($$ select public.save_live_trip(p_trip_id => pg_temp.trip_id(), p_title => '{"en": "Renamed"}', p_vehicle_id => 'fb500000-0000-4000-8000-000000000001',
  p_planned_start => '2047-03-06T00:10:00+09:00', p_service_date => '2047-03-06') $$, 'moved to another day together with the service date');

-- Refused
select throws_ok($$ select public.save_live_trip(p_trip_id => pg_temp.trip_id(), p_title => '{"en": "x"}', p_planned_start => 'infinity') $$,
  '22023', 'p_planned_start must be a time (or -infinity to remove it)', 'infinity');
select throws_ok($$ select public.save_live_trip(p_trip_id => pg_temp.trip_id(), p_title => '{"en": "x"}', p_planned_start => '2047-03-05T23:50:00+09:00') $$,
  '22023', 'the planned start is not on the day of the trip', 'another day than the trip''s, in the operator''s time zone');
select throws_ok($$ select public.save_live_trip(p_trip_id => pg_temp.trip_id(), p_title => '{"en": "x"}', p_service_date => '2047-03-07') $$,
  '22023', 'the planned start is not on the day of the trip', 'the trip moved to another day without its planned start');
select throws_ok($$ select public.save_live_trip(p_trip_id => pg_temp.trip_id(), p_title => '{"en": "x"}', p_not_before => '2047-03-06T00:20:00+09:00') $$,
  '22023', 'the earliest start is after the planned start', 'an earliest start after the planned start');
select lives_ok($$ select public.save_live_trip(p_trip_id => pg_temp.trip_id(), p_title => '{"en": "x"}', p_not_before => '2047-03-06T00:10:00+09:00') $$,
  'the same time is fine');
select throws_ok($$ select public.save_live_trip(p_trip_id => pg_temp.trip_id(), p_title => '{"en": "x"}', p_visible_until => '2047-03-06T00:10:00+09:00') $$,
  '22023', 'the planned start is after the time riders see the trip', 'riders no longer see the trip when it starts');
select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'fb000000-0000-4000-8000-000000000001', p_title => '{"en": "x"}', p_planned_start => '2047-03-05T07:30:00+09:00') $$,
  '23514', 'a planned start is for live trips on a pattern; planned stops have their own times', 'a new trip without a pattern');
select set_config('test.plain', public.save_live_trip(p_operator_id => 'fb000000-0000-4000-8000-000000000001', p_title => '{"en": "Plain"}', p_planned_start => '-infinity')::text, true);
select throws_ok(
  $$ select public.save_live_trip(p_trip_id => (current_setting('test.plain')::jsonb ->> 'id')::uuid, p_title => '{"en": "x"}', p_planned_start => '2047-03-05T07:30:00+09:00') $$,
  '23514', 'a planned start is for live trips on a pattern; planned stops have their own times', 'a saved trip without a pattern');
select is(pg_temp.planned(), '2047-03-06T00:10:00+09:00'::timestamptz, 'nothing of the refused saves is kept');

-- Drivers: their own vehicle, as before
select set_config('request.jwt.claims', '{"sub": "fb000000-0000-4000-8000-0000000000d1", "role": "authenticated"}', true);
select lives_ok(
  $$ select public.save_live_trip(p_operator_id => 'fb000000-0000-4000-8000-000000000001', p_title => '{"en": "D"}',
       p_vehicle_id => 'fb500000-0000-4000-8000-000000000001', p_pattern_id => 'fb300000-0000-4000-8000-000000000001', p_planned_start => '2047-03-05T07:30:00+09:00') $$,
  'a driver plans an extra run for their vehicle');
select throws_ok(
  $$ select public.save_live_trip(p_operator_id => 'fb000000-0000-4000-8000-000000000001', p_title => '{"en": "D"}',
       p_vehicle_id => 'fb500000-0000-4000-8000-000000000002', p_pattern_id => 'fb300000-0000-4000-8000-000000000001', p_planned_start => '2047-03-05T07:30:00+09:00') $$,
  '42501', null, 'not for another vehicle');

-- The table itself
reset role;
select throws_ok($$ update public.trip_instance set planned_start = 'infinity' where id = pg_temp.trip_id() $$, '23514', null, 'never infinite');
select throws_ok(
  $$ update public.trip_instance set planned_start = now() where id = (current_setting('test.plain')::jsonb ->> 'id')::uuid $$,
  '23514', null, 'only on a pattern');
select ok(has_column_privilege('authenticated', 'public.trip_instance', 'planned_start', 'select'), 'riders may read it, like planned stops');

-- vehicle_trips_today: the planned start and the pattern's running time.
-- Times around now, so near midnight the trips are of the day before or after.
insert into public.trip_instance (operator_id, service_date, kind, started_by, title, vehicle_id, pattern_id, planned_start)
select 'fb000000-0000-4000-8000-000000000001', (now() at time zone 'Asia/Tokyo')::date, 'live', 'driver', '{"en": "T"}', x.v::uuid,
       'fb300000-0000-4000-8000-000000000001', x.at
from (values
  ('fb500000-0000-4000-8000-000000000001', now() + interval '1 hour'),
  ('fb500000-0000-4000-8000-000000000002', now() - interval '40 minutes'),   -- ends 25 min ago: its window is still open
  ('fb500000-0000-4000-8000-000000000003', now() - interval '50 minutes')    -- ended 35 min ago: over
) as x (v, at);
select set_config('request.jwt.claims', '{"sub": "fb000000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);
select set_config('test.today', public.vehicle_trips_today('fb000000-0000-4000-8000-000000000001')::text, true);
select is(
  (select array_agg(v ->> 'vehicle_name' order by v ->> 'vehicle_name') from jsonb_array_elements(current_setting('test.today')::jsonb -> 'vehicles') v),
  array['V1', 'V2'], 'vehicles with an extra run left today');
select is(
  (select (v ->> 'next_start')::timestamptz from jsonb_array_elements(current_setting('test.today')::jsonb -> 'vehicles') v where v ->> 'vehicle_name' = 'V1'),
  now() + interval '1 hour', 'the next start is the planned start');
select ok(not has_function_privilege('anon', 'public.vehicle_trips_today(uuid)', 'execute'), 'its rights are as before: not for anon');
select ok(has_function_privilege('authenticated', 'public.vehicle_trips_today(uuid)', 'execute'), 'for signed-in users');
select ok((select prosecdef from pg_proc where oid = 'public.vehicle_trips_today(uuid)'::regprocedure), 'still security definer');
select isnt(obj_description('public.vehicle_trips_today(uuid)'::regprocedure), null, 'with its comment');

select * from finish();
rollback;
