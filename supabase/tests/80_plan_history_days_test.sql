-- Plan limit history_days (server#365, 20270221100000_plan_history_days.sql):
-- the plan rows, and what staff, drivers and riders can read of trip tracks
-- and stop events with limits off, with 7 days, with no limit and with an
-- override, right at the boundary in the operator's time zone. Two operators
-- on plan small whose local dates always differ (Kiritimati UTC+14 and
-- Pago Pago UTC-11 are 25 hours apart) and one on plan medium.
begin;
create extension if not exists pgtap with schema extensions;
select plan(39);

create function pg_temp.as_user(p_role text, p_uid uuid) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claims',
    json_build_object('role', p_role, 'sub', p_uid)::text, true);
  perform set_config('role', p_role, true);
end;
$$;

insert into public.operator (id, slug, name, timezone, plan) values
  ('e3650000-0000-4000-8000-000000000001', 'history-east', '{"en": "East"}', 'Pacific/Kiritimati', 'small'),
  ('e3650000-0000-4000-8000-000000000002', 'history-west', '{"en": "West"}', 'Pacific/Pago_Pago', 'small'),
  ('e3650000-0000-4000-8000-000000000003', 'history-medium', '{"en": "Medium"}', 'Asia/Tokyo', 'medium');
insert into auth.users (id) values
  ('e3650000-0000-4000-8000-0000000000a1'),
  ('e3650000-0000-4000-8000-0000000000a2'),
  ('e3650000-0000-4000-8000-0000000000a3');
-- a1 owns all three, a2 drives for East, a3 is no one's staff.
insert into public.staff_role (operator_id, user_id, role) values
  ('e3650000-0000-4000-8000-000000000001', 'e3650000-0000-4000-8000-0000000000a1', 'owner'),
  ('e3650000-0000-4000-8000-000000000002', 'e3650000-0000-4000-8000-0000000000a1', 'owner'),
  ('e3650000-0000-4000-8000-000000000003', 'e3650000-0000-4000-8000-0000000000a1', 'owner'),
  ('e3650000-0000-4000-8000-000000000001', 'e3650000-0000-4000-8000-0000000000a2', 'driver');
insert into public.route (id, operator_id, name, visibility)
select ('e3650000-0000-4000-8000-0000000000b' || n)::uuid, ('e3650000-0000-4000-8000-00000000000' || n)::uuid, '{"en": "R"}', 'public'
  from generate_series(1, 3) n;
insert into public.vehicle (id, operator_id, name)
select ('e3650000-0000-4000-8000-0000000000c' || n)::uuid, ('e3650000-0000-4000-8000-00000000000' || n)::uuid, 'Bus'
  from generate_series(1, 3) n;
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('e3650000-0000-4000-8000-000000000001', 'e3650000-0000-4000-8000-0000000000a2', 'e3650000-0000-4000-8000-0000000000c1');
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_at, ended_at, ended_how) values
  ('e3650000-0000-4000-8000-0000000000d1', 'e3650000-0000-4000-8000-000000000001', 'e3650000-0000-4000-8000-0000000000c1', 'Bus',
   now() - interval '20 days', now() - interval '19 days', 'by_hand');
insert into public.shift_crew (operator_id, shift_id, user_id, role, joined_at, left_at) values
  ('e3650000-0000-4000-8000-000000000001', 'e3650000-0000-4000-8000-0000000000d1', 'e3650000-0000-4000-8000-0000000000a2', 'driver',
   now() - interval '20 days', now() - interval '19 days');

-- One finished trip per operator and age in days, by the operator's own
-- date, with a stop event and a trip track. days_ago is in the title.
create temp table trip_fixture as
select gen_random_uuid() as id, o.id as operator_id, right(o.id::text, 1) as n, age as days_ago,
       private.operator_today(o.id) - age as service_date
  from public.operator o, unnest(array[0, 1, 6, 7, 20]) age
 where o.id::text like 'e3650000-%';
insert into public.trip_instance (id, operator_id, service_date, kind, route_id, vehicle_id, title, status, started_at, ended_at)
select id, operator_id, service_date, 'live', ('e3650000-0000-4000-8000-0000000000b' || n)::uuid,
       ('e3650000-0000-4000-8000-0000000000c' || n)::uuid, jsonb_build_object('en', days_ago::text), 'completed',
       now() - make_interval(days => days_ago, hours => 2), now() - make_interval(days => days_ago, hours => 1)
  from trip_fixture;
insert into public.stop_event (operator_id, trip_instance_id, stop_sequence, state, arrived_at, departed_at)
select operator_id, id, 1, 'departed', now() - make_interval(days => days_ago, hours => 2), now() - make_interval(days => days_ago, hours => 1)
  from trip_fixture
on conflict (trip_instance_id, stop_sequence) do nothing;
delete from public.trip_track where operator_id::text like 'e3650000-%';
insert into public.trip_track (operator_id, trip_instance_id, kind, service_date, route_id, status, vehicle_id, vehicle_name, shift_id, started_at, ended_at, position_count, title)
select operator_id, id, 'live', service_date, ('e3650000-0000-4000-8000-0000000000b' || n)::uuid, 'completed',
       ('e3650000-0000-4000-8000-0000000000c' || n)::uuid, 'Bus',
       case when n = '1' then 'e3650000-0000-4000-8000-0000000000d1'::uuid end,
       now() - make_interval(days => days_ago, hours => 2), now() - make_interval(days => days_ago, hours => 1), 0,
       jsonb_build_object('en', days_ago::text)
  from trip_fixture;
grant select on trip_fixture to anon, authenticated, service_role;

-- The ages (days ago) the current role can read, for operator 1, 2 or 3.
create function pg_temp.tracks(p_n text) returns integer[] language sql as $$
  select array_agg(f.days_ago order by f.days_ago) from public.trip_track t join trip_fixture f on f.id = t.trip_instance_id where f.n = p_n
$$;
create function pg_temp.stop_times(p_n text) returns integer[] language sql as $$
  select array_agg(f.days_ago order by f.days_ago) from public.stop_event s join trip_fixture f on f.id = s.trip_instance_id where f.n = p_n
$$;
create function pg_temp.trips(p_n text) returns integer[] language sql as $$
  select array_agg(f.days_ago order by f.days_ago) from public.trip_instance s join trip_fixture f on f.id = s.id where f.n = p_n
$$;

-- =============================================================================
-- The plans
-- =============================================================================

select is(
  (select array_agg(key order by key) from public.plan where entitlements -> 'history_days' = '7'), array['free', 'small'],
  'plans free and small: 7 days'
);
select is(
  (select count(*)::integer from public.plan where key not in ('free', 'small') and entitlements -> 'history_days' is distinct from 'null'::jsonb), 0,
  'every other plan: no limit'
);
select ok(
  (select bool_and(private.entitlements_valid(entitlements)) from public.plan),
  'every plan still carries a complete, valid set of entitlements'
);

-- =============================================================================
-- Limits off: everything, as before
-- =============================================================================

select pg_temp.as_user('authenticated', 'e3650000-0000-4000-8000-0000000000a1');
select is(pg_temp.tracks('1'), array[0, 1, 6, 7, 20], 'limits off: the owner reads every trip track on plan small');
select is(pg_temp.stop_times('1'), array[0, 1, 6, 7, 20], 'limits off: and every stop time');
select is(
  public.operator_plan_usage('e3650000-0000-4000-8000-000000000001') #> '{entitlements,history_days}', 'null'::jsonb,
  'limits off: operator_plan_usage() reports no limit'
);
reset role;
select pg_temp.as_user('authenticated', 'e3650000-0000-4000-8000-0000000000a2');
select is(pg_temp.tracks('1'), array[0, 1, 6, 7, 20], 'limits off: the driver reads every track of the own shift');
reset role;
select pg_temp.as_user('anon', null);
select is(pg_temp.stop_times('1'), array[0, 1, 6, 7, 20], 'limits off: stop times of a public route as before');
reset role;

-- =============================================================================
-- Limits on
-- =============================================================================

update private.billing_setting set enforce_limits = true;

select is(
  private.history_start('e3650000-0000-4000-8000-000000000001'), private.operator_today('e3650000-0000-4000-8000-000000000001') - 6,
  '7 days are today and the 6 days before'
);
select isnt(
  private.history_start('e3650000-0000-4000-8000-000000000001'), private.history_start('e3650000-0000-4000-8000-000000000002'),
  'each operator''s days follow its own time zone'
);
select is(private.history_start('e3650000-0000-4000-8000-000000000003'), '-infinity'::date, 'plan medium has no first day');

select pg_temp.as_user('authenticated', 'e3650000-0000-4000-8000-0000000000a1');
select is(pg_temp.tracks('1'), array[0, 1, 6], '7 days, east: the track of 6 days ago, not of 7');
select is(pg_temp.stop_times('1'), array[0, 1, 6], '7 days, east: the stop times of 6 days ago, not of 7');
select is(pg_temp.tracks('2'), array[0, 1, 6], '7 days, west: the track of 6 days ago, not of 7');
select is(pg_temp.stop_times('2'), array[0, 1, 6], '7 days, west: the stop times of 6 days ago, not of 7');
select is(pg_temp.tracks('3'), array[0, 1, 6, 7, 20], 'no limit: every track');
select is(pg_temp.stop_times('3'), array[0, 1, 6, 7, 20], 'no limit: every stop time');
select is(pg_temp.trips('1'), array[0, 1, 6, 7, 20], 'the trips themselves stay readable');
select is_empty(
  $$ select track::text, stops from public.trip_track
      where trip_instance_id = (select id from trip_fixture where n = '1' and days_ago = 7) $$,
  'saving the driven route of an older trip, asked for by its ID: nothing'
);
select is(
  public.operator_plan_usage('e3650000-0000-4000-8000-000000000001') #> '{entitlements,history_days}', '7'::jsonb,
  'operator_plan_usage() reports the 7 days'
);
reset role;

select pg_temp.as_user('authenticated', 'e3650000-0000-4000-8000-0000000000a2');
select is(pg_temp.tracks('1'), array[0, 1, 6], '7 days: a driver''s own shifts follow the same limit');
reset role;
select pg_temp.as_user('authenticated', 'e3650000-0000-4000-8000-0000000000a3');
select is(pg_temp.tracks('1'), null, 'someone else still reads no track');
select is(pg_temp.stop_times('1'), array[0, 1, 6], 'a rider: stop times of a public route within the days');
reset role;
select pg_temp.as_user('anon', null);
select is(pg_temp.stop_times('1'), array[0, 1, 6], 'not signed in: no way around the limit');
select is(pg_temp.stop_times('3'), array[0, 1, 6, 7, 20], 'not signed in: no limit on plan medium');
reset role;
select pg_temp.as_user('service_role', null);
select is(pg_temp.tracks('1'), array[0, 1, 6, 7, 20], 'the service role reads everything');
reset role;

-- Small limits by override: today always, stop times of yesterday too.
insert into public.operator_entitlement_override (operator_id, key, value, reason) values
  ('e3650000-0000-4000-8000-000000000001', 'history_days', '0', 'test'),
  ('e3650000-0000-4000-8000-000000000002', 'history_days', 'null', 'test');
select pg_temp.as_user('authenticated', 'e3650000-0000-4000-8000-0000000000a1');
select is(pg_temp.tracks('1'), array[0], 'override 0: today''s tracks stay readable');
select is(pg_temp.stop_times('1'), array[0, 1], 'override 0: stop times of today and yesterday stay readable');
select is(pg_temp.tracks('2'), array[0, 1, 6, 7, 20], 'override null: no limit on plan small');
reset role;
delete from public.operator_entitlement_override where operator_id::text like 'e3650000-%';

-- An upgrade brings the older trips back: nothing was deleted.
update public.operator set plan = 'medium' where id = 'e3650000-0000-4000-8000-000000000001';
select pg_temp.as_user('authenticated', 'e3650000-0000-4000-8000-0000000000a1');
select is(pg_temp.tracks('1'), array[0, 1, 6, 7, 20], 'after an upgrade the older tracks are there again');
select is(pg_temp.stop_times('1'), array[0, 1, 6, 7, 20], 'after an upgrade the older stop times are there again');
reset role;

update public.operator set plan = 'demo' where id = 'e3650000-0000-4000-8000-000000000001';
select is(private.history_start('e3650000-0000-4000-8000-000000000001'), '-infinity'::date, 'plan demo has no first day');

-- fleet_features no longer decides about the history.
update public.operator set plan = 'medium' where id = 'e3650000-0000-4000-8000-000000000001';
insert into public.operator_entitlement_override (operator_id, key, value, reason) values
  ('e3650000-0000-4000-8000-000000000001', 'fleet_features', 'false', 'test');
select pg_temp.as_user('authenticated', 'e3650000-0000-4000-8000-0000000000a1');
select is(pg_temp.tracks('1'), array[0, 1, 6, 7, 20], 'fleet_features off: the history stays');
reset role;

-- A very large limit is a limit, not an error.
update public.operator_entitlement_override set key = 'history_days', value = '999999999'
 where operator_id = 'e3650000-0000-4000-8000-000000000001';
select pg_temp.as_user('authenticated', 'e3650000-0000-4000-8000-0000000000a1');
select is(pg_temp.tracks('1'), array[0, 1, 6, 7, 20], 'a very large limit: everything');
reset role;
delete from public.operator_entitlement_override where operator_id::text like 'e3650000-%';

-- The triggers on trips still see stop events the plan hides: a running trip
-- that has reached a stop does not go back to its start, however old it is.
update public.operator set plan = 'small' where id = 'e3650000-0000-4000-8000-000000000001';
insert into public.trip_instance (id, operator_id, service_date, kind, vehicle_id, title, status, started_at, progress_m) values
  ('e3650000-0000-4000-8000-0000000000e1', 'e3650000-0000-4000-8000-000000000001',
   private.operator_today('e3650000-0000-4000-8000-000000000001') - 8, 'live', 'e3650000-0000-4000-8000-0000000000c1',
   '{"en": "Still running"}', 'active', now() - interval '8 days', 500);
insert into public.stop_event (operator_id, trip_instance_id, stop_sequence, state, arrived_at, departed_at) values
  ('e3650000-0000-4000-8000-000000000001', 'e3650000-0000-4000-8000-0000000000e1', 1, 'departed', now() - interval '8 days', now() - interval '8 days');
select pg_temp.as_user('authenticated', 'e3650000-0000-4000-8000-0000000000a1');
select is_empty(
  $$ select 1 from public.stop_event where trip_instance_id = 'e3650000-0000-4000-8000-0000000000e1' $$,
  'the old running trip''s stop times are outside the plan''s days'
);
select throws_ok(
  $$ update public.trip_instance set status = 'planned', progress_m = 0, started_at = null
      where id = 'e3650000-0000-4000-8000-0000000000e1' $$,
  '23514', null, 'and it still cannot go back to its start'
);
select lives_ok(
  $$ update public.trip_instance set status = 'completed', ended_at = now()
      where id = 'e3650000-0000-4000-8000-0000000000e1' $$,
  'it can be ended'
);
reset role;

-- A trip or operator that does not exist.
select is(private.stop_times_open('00000000-0000-4000-8000-000000000000'), false, 'an unknown trip is not open');
select is(private.history_start('00000000-0000-4000-8000-000000000000'), '-infinity'::date, 'an unknown operator has no limit');

select * from finish();
rollback;
