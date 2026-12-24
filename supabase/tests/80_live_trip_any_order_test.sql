-- The last planned stops of a live trip in any order (server#120):
-- trip_instance_stop.any_order through save_live_trip.
--
-- Fixture: operator O with editor E, stops S1-S4, one live trip (its id is
-- kept in test.t).
begin;
create extension if not exists pgtap with schema extensions;
select plan(31);

insert into auth.users (id, email, is_anonymous) values
  ('aa200000-0000-4000-8000-0000000000e1', 'editor-any-order@example.test', false),
  ('ab200000-0000-4000-8000-00000000000a', null, true);
insert into public.device (id) values ('ab200000-0000-4000-8000-00000000000a');
insert into public.operator (id, slug, name, default_visibility, timezone) values
  ('a0200000-0000-4000-8000-000000000001', 'any-order-test', '{"en": "O"}', 'invited_eta', 'Asia/Tokyo');
insert into public.staff_role (operator_id, user_id, role) values
  ('a0200000-0000-4000-8000-000000000001', 'aa200000-0000-4000-8000-0000000000e1', 'editor');
insert into public.stop (id, operator_id, name, location)
select ('a2200000-0000-4000-8000-00000000000' || n)::uuid, 'a0200000-0000-4000-8000-000000000001',
       jsonb_build_object('en', 'S' || n), 'SRID=4326;POINT(135.7 35.0)'
  from generate_series(1, 4) as n;
insert into public.audience (id, operator_id, name) values
  ('a8200000-0000-4000-8000-00000000000a', 'a0200000-0000-4000-8000-000000000001', '{"en": "A"}');
insert into public.membership (operator_id, device_id, audience_id) values
  ('a0200000-0000-4000-8000-000000000001', 'ab200000-0000-4000-8000-00000000000a', 'a8200000-0000-4000-8000-00000000000a');

-- One planned stop for p_stops; p_mark null: any_order is left out.
create function pg_temp.st(p_n integer, p_time text default null, p_mark boolean default null)
returns jsonb language sql immutable as $$
  select jsonb_strip_nulls(jsonb_build_object(
    'stop_id', 'a2200000-0000-4000-8000-00000000000' || p_n, 'stop_sequence', p_n * 10,
    'planned_arrival', '2026-12-05T' || p_time || ':00+09:00', 'any_order', p_mark))
$$;
create function pg_temp.save(p_stops jsonb, p_not_before timestamptz default null)
returns jsonb language sql as $$
  select public.save_live_trip(
    p_trip_id => nullif(current_setting('test.t', true), '')::uuid,
    p_operator_id => 'a0200000-0000-4000-8000-000000000001',
    p_title => '{"en": "Back from the game"}',
    p_service_date => '2026-12-05',
    p_stops => p_stops,
    p_audiences => '[{"audience_id": "a8200000-0000-4000-8000-00000000000a"}]',
    p_not_before => p_not_before)
$$;
-- The sequences marked now.
create function pg_temp.marks() returns integer[] language sql as $$
  select coalesce(array_agg(stop_sequence order by stop_sequence) filter (where any_order), '{}')
    from public.trip_instance_stop where trip_instance_id = current_setting('test.t')::uuid
$$;

select col_not_null('public', 'trip_instance_stop', 'any_order', 'any_order is always set');
select col_default_is('public', 'trip_instance_stop', 'any_order', 'false', 'stops are in order by default');
select ok(
  (select 'any_order' = any (attnames) from pg_publication_tables
    where pubname = 'buspilot_engine' and schemaname = 'public' and tablename = 'trip_instance_stop'),
  'the engine''s change log sends any_order');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "aa200000-0000-4000-8000-0000000000e1", "role": "authenticated"}', true);

-- New trips -------------------------------------------------------------------
select throws_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(2, null, true), pg_temp.st(3, null, false))) $$,
  '22023', 'only the last planned stops can be in any order, not the first stop',
  'a marked stop before an unmarked one is refused');
select throws_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1, null, true), pg_temp.st(2, null, true))) $$,
  '22023', 'only the last planned stops can be in any order, not the first stop',
  'the first stop cannot be marked');
select throws_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(2) || '{"any_order": "perhaps"}')) $$,
  '22P02', null, 'any_order must be true or false');

select lives_ok(
  $$ select set_config('test.r', pg_temp.save(jsonb_build_array(
       pg_temp.st(1, '16:00', false), pg_temp.st(2, '18:20', true), pg_temp.st(3, '18:00', true)))::text, true) $$,
  'a trip with its last two stops in any order is saved');
select set_config('test.t', current_setting('test.r')::jsonb ->> 'id', true);
select is(pg_temp.marks(), array[20, 30], 'both are marked');
select is(
  (select jsonb_agg(s -> 'any_order') from jsonb_array_elements(current_setting('test.r')::jsonb -> 'stops') as s),
  '[false, true, true]'::jsonb, 'the saved stops are returned with any_order');

-- Its end is the latest time of the marked stops, not the last one's --------
select lives_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1, '16:00'), pg_temp.st(2, '18:20'), pg_temp.st(3, '18:00')), '2026-12-05T18:10:00+09:00') $$,
  'an earliest start before the latest marked stop is kept');
select throws_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1, '16:00'), pg_temp.st(2, '18:20'), pg_temp.st(3, '18:00')), '2026-12-05T18:21:00+09:00') $$,
  '22023', 'the earliest start is after the end of the trip', 'one after it is refused');
select pg_temp.save(jsonb_build_array(pg_temp.st(1, '16:00'), pg_temp.st(2, '18:20'), pg_temp.st(3, '18:00')), '-infinity');

-- A client that does not send any_order ----------------------------------------
select is(pg_temp.marks(), array[20, 30], 'without any_order the marks stay');
select lives_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(2), pg_temp.st(3), pg_temp.st(4))) $$,
  'it may add a stop at the end');
select is(pg_temp.marks(), '{}'::integer[], 'the marks before the new last stop are removed');

-- Changing the marks ---------------------------------------------------------------
select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(2, null, false), pg_temp.st(3, null, true), pg_temp.st(4, null, true)));
select is(pg_temp.marks(), array[30, 40], 'marks can be moved');
select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(2, null, false), pg_temp.st(3, null, false), pg_temp.st(4, null, false)));
select is(pg_temp.marks(), '{}'::integer[], 'and taken off');
select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(2, null, true), pg_temp.st(3, null, true), pg_temp.st(4, null, true)));

-- Once the bus has reached one of them ------------------------------------------
reset role;
update public.stop_event set state = 'arrived', arrived_at = now()
 where trip_instance_id = current_setting('test.t')::uuid and stop_sequence = 40;
set local role authenticated;
select throws_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(2, null, false), pg_temp.st(3, null, false), pg_temp.st(4, null, false))) $$,
  '23514', 'the bus has already reached one of the stops in any order; their order stays open',
  'the marks cannot be taken off');
select throws_ok(
  $$ update public.trip_instance_stop set any_order = false
      where trip_instance_id = current_setting('test.t')::uuid and stop_sequence = 20 $$,
  '23514', 'the bus has already reached one of the stops in any order; their order stays open',
  'nor by a direct write, also for a stop not reached yet');
select lives_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1, '16:05'), pg_temp.st(2, '18:30'), pg_temp.st(3), pg_temp.st(4))) $$,
  'times can still change');
select lives_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(2, null, true), pg_temp.st(4, null, true))) $$,
  'a stop not reached can be taken out');
select is(pg_temp.marks(), array[20, 40], 'the others stay marked');

-- A stop added or replaced then stays in any order too.
select throws_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(3) || '{"stop_sequence": 20, "any_order": false}', pg_temp.st(4, null, true))) $$,
  '23514', 'the bus has already reached one of the stops in any order; their order stays open',
  'a marked stop cannot be replaced by an unmarked one');
select throws_ok(
  $$ insert into public.trip_instance_stop (operator_id, trip_instance_id, stop_sequence, stop_id)
     values ('a0200000-0000-4000-8000-000000000001', current_setting('test.t')::uuid, 50, 'a2200000-0000-4000-8000-000000000003') $$,
  '23514', 'the bus has already reached one of the stops in any order; their order stays open',
  'nor one added at the end by a direct write');
select throws_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(3) || '{"stop_sequence": 10}', pg_temp.st(2), pg_temp.st(4))) $$,
  '23514', 'the bus has already reached one of the stops in any order; their order stays open',
  'nor can the first stop be replaced then');
select lives_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(3) || '{"stop_sequence": 20}', pg_temp.st(4))) $$,
  'a client that does not know any_order may replace a stop');
select is(pg_temp.marks(), array[20, 40], 'the new one is marked');
select lives_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(3) || '{"stop_sequence": 20}', pg_temp.st(4), pg_temp.st(2) || '{"stop_sequence": 50}')) $$,
  'and add one at the end');
select is(pg_temp.marks(), array[20, 40, 50], 'which is marked too');
select lives_ok(
  $$ select pg_temp.save(jsonb_build_array(pg_temp.st(1), pg_temp.st(3) || '{"stop_sequence": 20}', pg_temp.st(4))) $$,
  'or take it out again');

-- Riders -------------------------------------------------------------------------------
select set_config('request.jwt.claims', '{"sub": "ab200000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);
select is(pg_temp.marks(), array[20, 40], 'riders of the trip can read which stops are in any order');
update public.trip_instance_stop set any_order = false where trip_instance_id = current_setting('test.t')::uuid;
select is(pg_temp.marks(), array[20, 40], 'but not change it');

select * from finish();
rollback;
