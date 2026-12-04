-- Alert deliveries per run of a trip instance (server#9,
-- 20261230100000_alert_delivery_run.sql): trip_instance.run is kept by the
-- database (0 when created, +1 each time the instance goes from active back
-- to planned in a release, whatever a writer sets), and alert_delivery is unique per
-- subscription, trip instance, run, stop and kind.
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

-- =============================================================================
-- Columns and keys
-- =============================================================================
select col_type_is('public', 'trip_instance', 'run', 'integer', 'trip_instance.run is an integer');
select col_not_null('public', 'trip_instance', 'run', 'trip_instance.run is not null');
select col_default_is('public', 'trip_instance', 'run', '0', 'trip_instance.run defaults to 0');
select col_type_is('public', 'alert_delivery', 'run', 'integer', 'alert_delivery.run is an integer');
select col_default_is('public', 'alert_delivery', 'run', '0', 'alert_delivery.run defaults to 0 (timetable alerts)');
select col_is_unique('public', 'alert_delivery', array['subscription_id', 'trip_instance_id', 'run', 'stop_sequence', 'kind'],
  'alert_delivery is unique per subscription, trip instance, run, stop and kind');
select hasnt_function('public', 'trip_instance_run', 'the run trigger function is not in public');
select ok(not has_function_privilege('authenticated', 'private.trip_instance_run()', 'execute'),
  'authenticated cannot call the run trigger function');
select ok(not has_column_privilege('authenticated', 'public.trip_instance', 'run', 'select'),
  'riders (authenticated) cannot read trip_instance.run');
select ok(not has_column_privilege('anon', 'public.trip_instance', 'run', 'select'),
  'anon cannot read trip_instance.run');
select has_column('public', 'staff_trip_instance', 'run', 'staff read the run through staff_trip_instance');

-- An operator with a stop, a live trip, an owner and a rider following the stop.
insert into public.operator (id, slug, name) values
  ('a9430000-0000-4000-8000-000000000001', 'alert-run-test', '{"ja": "試験"}');
insert into public.stop (id, operator_id, name, location) values
  ('a9430000-0000-4000-8000-000000000201', 'a9430000-0000-4000-8000-000000000001', '{"ja": "競技場"}', 'SRID=4326;POINT(135.2 34.7)');
insert into auth.users (id) values ('a9430000-0000-4000-8000-0000000000c1');
insert into public.staff_role (operator_id, user_id, role) values
  ('a9430000-0000-4000-8000-000000000001', 'a9430000-0000-4000-8000-0000000000c1', 'owner');
insert into auth.users (id, is_anonymous) values ('a9430000-0000-4000-8000-0000000000d1', true);
insert into public.device (id) values ('a9430000-0000-4000-8000-0000000000d1');
insert into public.subscription (id, operator_id, device_id, scope, stop_id) values
  ('a9430000-0000-4000-8000-0000000000e1', 'a9430000-0000-4000-8000-000000000001', 'a9430000-0000-4000-8000-0000000000d1', 'stop',
   'a9430000-0000-4000-8000-000000000201');

-- =============================================================================
-- trip_instance.run: kept by the database
-- =============================================================================
insert into public.trip_instance (id, operator_id, service_date, kind, run) values
  ('a9430000-0000-4000-8000-000000000a01', 'a9430000-0000-4000-8000-000000000001', '2027-03-03', 'live', 5);
select is((select run from public.trip_instance where id = 'a9430000-0000-4000-8000-000000000a01'), 0,
  'a new trip instance is run 0, whatever the insert says');

update public.trip_instance set status = 'active', started_at = now() where id = 'a9430000-0000-4000-8000-000000000a01';
select is((select run from public.trip_instance where id = 'a9430000-0000-4000-8000-000000000a01'), 0,
  'starting does not count a run');

-- The engine's release (server#8): active back to planned.
update public.trip_instance set status = 'planned', started_at = null where id = 'a9430000-0000-4000-8000-000000000a01';
select is((select run from public.trip_instance where id = 'a9430000-0000-4000-8000-000000000a01'), 1,
  'going back to planned from active is a new run');

update public.trip_instance set run = 0 where id = 'a9430000-0000-4000-8000-000000000a01';
select is((select run from public.trip_instance where id = 'a9430000-0000-4000-8000-000000000a01'), 1,
  'an update cannot set the run back');

update public.trip_instance set status = 'active', started_at = now() where id = 'a9430000-0000-4000-8000-000000000a01';
update public.trip_instance set status = 'planned', started_at = null where id = 'a9430000-0000-4000-8000-000000000a01';
select is((select run from public.trip_instance where id = 'a9430000-0000-4000-8000-000000000a01'), 2,
  'each release counts');

-- Staff set a running trip to planned by hand, keeping its progress: not a release.
update public.trip_instance set status = 'active', started_at = now(), progress_m = 300 where id = 'a9430000-0000-4000-8000-000000000a01';
update public.trip_instance set status = 'planned' where id = 'a9430000-0000-4000-8000-000000000a01';
select is((select run from public.trip_instance where id = 'a9430000-0000-4000-8000-000000000a01'), 2,
  'back to planned with its progress kept is no new run (no alerts again by hand)');

update public.trip_instance set status = 'cancelled' where id = 'a9430000-0000-4000-8000-000000000a01';
select is((select run from public.trip_instance where id = 'a9430000-0000-4000-8000-000000000a01'), 2,
  'other status changes (planned to cancelled) do not count');

-- Staff may update trip instances (RLS), but not their run.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "a9430000-0000-4000-8000-0000000000c1", "role": "authenticated"}', true);
update public.trip_instance set run = 9, title = '{"ja": "変更"}' where id = 'a9430000-0000-4000-8000-000000000a01';
reset role;
select is((select title->>'ja' from public.trip_instance where id = 'a9430000-0000-4000-8000-000000000a01'), '変更',
  'staff updated the row (RLS let the update through)');
select is((select run from public.trip_instance where id = 'a9430000-0000-4000-8000-000000000a01'), 2,
  'staff cannot set the run (no alerts again by hand)');

-- =============================================================================
-- alert_delivery: once per run
-- =============================================================================
select lives_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, run, stop_sequence, kind)
  values ('a9430000-0000-4000-8000-000000000001', 'a9430000-0000-4000-8000-0000000000e1',
          'a9430000-0000-4000-8000-000000000a01', 0, 1, 'approaching') $$,
  'the early start (run 0) is alerted');
select throws_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, run, stop_sequence, kind)
  values ('a9430000-0000-4000-8000-000000000001', 'a9430000-0000-4000-8000-0000000000e1',
          'a9430000-0000-4000-8000-000000000a01', 0, 1, 'approaching') $$,
  '23505', null, 'once per run');
select lives_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, run, stop_sequence, kind)
  values ('a9430000-0000-4000-8000-000000000001', 'a9430000-0000-4000-8000-0000000000e1',
          'a9430000-0000-4000-8000-000000000a01', 1, 1, 'approaching') $$,
  'the real run after a takeover (run 1) is alerted again');
select throws_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, run, stop_sequence, kind)
  values ('a9430000-0000-4000-8000-000000000001', 'a9430000-0000-4000-8000-0000000000e1',
          'a9430000-0000-4000-8000-000000000a01', 1, 1, 'approaching') $$,
  '23505', null, 'and once only');
select throws_ok($$
  insert into public.alert_delivery (operator_id, subscription_id, trip_instance_id, run, stop_sequence, kind)
  values ('a9430000-0000-4000-8000-000000000001', 'a9430000-0000-4000-8000-0000000000e1',
          'a9430000-0000-4000-8000-000000000a01', -1, 1, 'passed') $$,
  '23514', null, 'no negative run');

select * from finish();
rollback;
