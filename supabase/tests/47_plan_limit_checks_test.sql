-- Plan limit checks (server#182, 20270105120000_plan_limit_checks.sql;
-- hints server#185, 20270106100000_plan_limit_hints.sql):
-- vehicles that count today, timetabled trips and the scheduler, days with
-- trips per month, operator_plan_usage(), and that nothing is checked while
-- limits are off. Uses two operators made here (Asia/Tokyo) and the demo
-- operator from seed.sql for the timetable.
begin;
create extension if not exists pgtap with schema extensions;
select plan(47);

create function pg_temp.hint_of(p_sql text) returns text language plpgsql as $$
declare
  v_hint text;
begin
  execute p_sql;
  return null;
exception when others then
  get stacked diagnostics v_hint = pg_exception_hint;
  return v_hint;
end;
$$;

create function pg_temp.rows_updated(p_sql text) returns integer language plpgsql as $$
declare
  n integer;
begin
  execute p_sql;
  get diagnostics n = row_count;
  return n;
end;
$$;

-- Operator 1 (plan small: 3 vehicles): Bus 1-3 active, Bus 4 active but
-- paused today (open pause from five days ago), Bus 5 not active.
-- Operator 2 (plan free, with an override of 2 days a month).
insert into public.operator (id, slug, name, timezone, plan) values
  ('e1820000-0000-4000-8000-000000000001', 'limits-vehicles', '{"en": "Vehicles"}', 'Asia/Tokyo', 'small'),
  ('e1820000-0000-4000-8000-000000000002', 'limits-days', '{"en": "Days"}', 'Asia/Tokyo', 'free');
insert into auth.users (id) values
  ('e1820000-0000-4000-8000-0000000000a1'),
  ('e1820000-0000-4000-8000-0000000000a2'),
  ('e1820000-0000-4000-8000-0000000000a3'),
  ('e1820000-0000-4000-8000-0000000000a4');
insert into public.staff_role (operator_id, user_id, role) values
  ('e1820000-0000-4000-8000-000000000001', 'e1820000-0000-4000-8000-0000000000a1', 'owner'),
  ('e1820000-0000-4000-8000-000000000001', 'e1820000-0000-4000-8000-0000000000a2', 'editor'),
  ('e1820000-0000-4000-8000-000000000002', 'e1820000-0000-4000-8000-0000000000a1', 'owner'),
  ('d0000000-0000-4000-8000-000000000001', 'e1820000-0000-4000-8000-0000000000a3', 'editor');
insert into public.vehicle (id, operator_id, name, active) values
  ('e1820000-0000-4000-8000-0000000000b1', 'e1820000-0000-4000-8000-000000000001', 'Bus 1', true),
  ('e1820000-0000-4000-8000-0000000000b2', 'e1820000-0000-4000-8000-000000000001', 'Bus 2', true),
  ('e1820000-0000-4000-8000-0000000000b3', 'e1820000-0000-4000-8000-000000000001', 'Bus 3', true),
  ('e1820000-0000-4000-8000-0000000000b4', 'e1820000-0000-4000-8000-000000000001', 'Bus 4', true),
  ('e1820000-0000-4000-8000-0000000000b5', 'e1820000-0000-4000-8000-000000000001', 'Bus 5', false),
  ('e1820000-0000-4000-8000-0000000000c1', 'e1820000-0000-4000-8000-000000000002', 'Day bus', true);
insert into public.vehicle_pause (id, operator_id, vehicle_id, paused_from, paused_until) values
  ('e1820000-0000-4000-8000-0000000000d4', 'e1820000-0000-4000-8000-000000000001', 'e1820000-0000-4000-8000-0000000000b4',
   private.operator_today('e1820000-0000-4000-8000-000000000001') - 5, null);
insert into public.operator_entitlement_override (operator_id, key, value, reason) values
  ('e1820000-0000-4000-8000-000000000002', 'active_days_per_month', '2', 'test');

-- Days: trips started on 5 and 6 January 2026 (a direct connection, before
-- limits are on), a shift on 8 January (Tokyo), and planned trips to start.
insert into public.trip_instance (id, operator_id, service_date, kind, title, vehicle_id, status, started_at) values
  ('e1820000-0000-4000-8000-0000000000e1', 'e1820000-0000-4000-8000-000000000002', '2026-01-05', 'live', '{"en": "T"}',
   'e1820000-0000-4000-8000-0000000000c1', 'completed', '2026-01-05 08:00+09'),
  ('e1820000-0000-4000-8000-0000000000e2', 'e1820000-0000-4000-8000-000000000002', '2026-01-06', 'live', '{"en": "T"}',
   'e1820000-0000-4000-8000-0000000000c1', 'completed', '2026-01-06 08:00+09');
insert into public.trip_instance (id, operator_id, service_date, kind, title, vehicle_id) values
  ('e1820000-0000-4000-8000-0000000000f6', 'e1820000-0000-4000-8000-000000000002', '2026-01-06', 'live', '{"en": "T"}', 'e1820000-0000-4000-8000-0000000000c1'),
  ('e1820000-0000-4000-8000-0000000000f7', 'e1820000-0000-4000-8000-000000000002', '2026-01-07', 'live', '{"en": "T"}', 'e1820000-0000-4000-8000-0000000000c1'),
  ('e1820000-0000-4000-8000-0000000000f8', 'e1820000-0000-4000-8000-000000000002', '2026-01-08', 'live', '{"en": "T"}', 'e1820000-0000-4000-8000-0000000000c1'),
  ('e1820000-0000-4000-8000-0000000000f9', 'e1820000-0000-4000-8000-000000000002', '2026-02-01', 'live', '{"en": "T"}', 'e1820000-0000-4000-8000-0000000000c1');
insert into public.shift (operator_id, vehicle_id, vehicle_name, started_at, ended_at, ended_how) values
  ('e1820000-0000-4000-8000-000000000002', 'e1820000-0000-4000-8000-0000000000c1', 'Day bus',
   '2026-01-07 23:30+00', '2026-01-08 01:00+00', 'by_hand');

-- The demo operator's timetable on plan free (no scheduled routes).
update public.operator set plan = 'free' where id = 'd0000000-0000-4000-8000-000000000001';
delete from public.trip_instance where operator_id = 'd0000000-0000-4000-8000-000000000001';

-- =============================================================================
-- Limits off (the default): nothing is checked
-- =============================================================================

select is(private.entitlement_limit('e1820000-0000-4000-8000-000000000001', 'max_vehicles'), null,
  'limits off: no vehicle limit');
select is(private.create_trip_instances('2026-11-30', '2026-11-30', 'd0000000-0000-4000-8000-000000000001'), 2,
  'limits off: the scheduler creates the free plan''s trips');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
select lives_ok(
  $$ insert into public.vehicle (id, operator_id, name) values ('e1820000-0000-4000-8000-0000000000bf', 'e1820000-0000-4000-8000-000000000001', 'Extra') $$,
  'limits off: the apps may add any number of vehicles'
);
reset role;
select set_config('request.jwt.claims', '', true);
delete from public.vehicle where id = 'e1820000-0000-4000-8000-0000000000bf';
delete from public.trip_instance where operator_id = 'd0000000-0000-4000-8000-000000000001';

update private.billing_setting set enforce_limits = true;

select is(private.vehicles_counted_today('e1820000-0000-4000-8000-000000000001'), 3,
  'vehicles that count today: active and not paused today');
select is(private.days_used('e1820000-0000-4000-8000-000000000002', '2026-01-20'), 2,
  'days used in January: the two trip days (a shift does not use a day)');

-- =============================================================================
-- max_vehicles (plan small: 3)
-- =============================================================================

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);

select throws_ok(
  $$ insert into public.vehicle (operator_id, name) values ('e1820000-0000-4000-8000-000000000001', 'Bus 6') $$,
  '54000', 'plan limit: vehicles that count (at most 3)',
  'a fourth vehicle that counts is refused'
);
select is(
  pg_temp.hint_of($$ insert into public.vehicle (operator_id, name) values ('e1820000-0000-4000-8000-000000000001', 'Bus 6') $$),
  'plan:max_vehicles:3',
  'the hint names the key and the limit'
);
select lives_ok(
  $$ insert into public.vehicle (operator_id, name, active) values ('e1820000-0000-4000-8000-000000000001', 'Spare', false) $$,
  'a vehicle that is not active may be added'
);
select throws_ok(
  $$ update public.vehicle set active = true where id = 'e1820000-0000-4000-8000-0000000000b5' $$,
  '54000', null,
  'making a vehicle active again is refused at the limit'
);
select lives_ok(
  $$ update public.vehicle set name = 'Bus 1a' where id = 'e1820000-0000-4000-8000-0000000000b1' $$,
  'other changes to vehicles are not checked'
);

reset role;
select set_config('request.jwt.claims', '', true);
create temp table t_yesterday as select private.operator_today('e1820000-0000-4000-8000-000000000001') - 1 as d;
grant select on t_yesterday to authenticated;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.end_vehicle_pause('e1820000-0000-4000-8000-0000000000d4', (select d from t_yesterday)) $$,
  '54000', 'plan limit: vehicles that count (at most 3)',
  'ending a pause that covers today is refused at the limit'
);
select throws_ok(
  $$ select public.end_vehicle_pause('e1820000-0000-4000-8000-0000000000d4', (select d + 30 from t_yesterday)) $$,
  '54000', null,
  'giving a pause with no end an end date is refused at the limit (it would end unchecked)'
);
select lives_ok(
  $$ select public.pause_vehicle('e1820000-0000-4000-8000-0000000000b2', (select d + 1 from t_yesterday), (select d + 1 from t_yesterday)) $$,
  'pausing a vehicle for today only is never refused'
);
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
select throws_ok(
  $$ insert into public.vehicle (operator_id, name) values ('e1820000-0000-4000-8000-000000000001', 'Bus 6') $$,
  '54000', null,
  'a pause of a day does not make room for another vehicle'
);
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select lives_ok(
  $$ select public.pause_vehicle('e1820000-0000-4000-8000-0000000000b1', (select d + 1 from t_yesterday)) $$,
  'pausing a vehicle from today with no end is never refused'
);
select lives_ok(
  $$ update public.vehicle set active = true where id = 'e1820000-0000-4000-8000-0000000000b5' $$,
  'with Bus 1 paused today, Bus 5 may be active again'
);
select throws_ok(
  $$ select public.end_vehicle_pause(id, (select d from t_yesterday)) from public.vehicle_pause
      where vehicle_id = 'e1820000-0000-4000-8000-0000000000b1' $$,
  '54000', null,
  'cancelling a pause that starts today is refused at the limit too'
);

-- The service role (the Buspilot team) is not checked.
select set_config('request.jwt.claims', '{"role": "service_role"}', true);
reset role;
set local role service_role;
select lives_ok(
  $$ insert into public.vehicle (operator_id, name) values ('e1820000-0000-4000-8000-000000000001', 'Team bus') $$,
  'the service role may add vehicles over the limit'
);
reset role;
select set_config('request.jwt.claims', '', true);

-- An override lifts the limit.
insert into public.operator_entitlement_override (operator_id, key, value, reason) values
  ('e1820000-0000-4000-8000-000000000001', 'max_vehicles', 'null', 'pilot');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
select lives_ok(
  $$ insert into public.vehicle (operator_id, name) values ('e1820000-0000-4000-8000-000000000001', 'Bus 7') $$,
  'an override without a limit allows more vehicles'
);

-- =============================================================================
-- scheduled_routes (the demo operator on plan free)
-- =============================================================================

select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a3", "role": "authenticated"}', true);
select throws_ok(
  $$ insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time)
     select operator_id, pattern_id, service_calendar_id, start_time + 3600 from public.trip
      where id = 'd0000000-0000-4000-8000-000000000801' $$,
  '54000', 'plan limit: timetabled trips are not in this plan',
  'a timetabled trip is refused without scheduled routes'
);
select is(
  pg_temp.hint_of($$ insert into public.trip (operator_id, pattern_id, service_calendar_id, start_time)
     select operator_id, pattern_id, service_calendar_id, start_time + 3600 from public.trip
      where id = 'd0000000-0000-4000-8000-000000000801' $$),
  'plan:scheduled_routes:false',
  'the hint for scheduled routes'
);
select lives_ok(
  $$ update public.trip set start_time = start_time + 60 where id = 'd0000000-0000-4000-8000-000000000801' $$,
  'existing trips can still be edited'
);
reset role;
select set_config('request.jwt.claims', '', true);

select is(private.create_trip_instances('2026-11-30', '2026-11-30', 'd0000000-0000-4000-8000-000000000001'), 0,
  'the scheduler creates nothing without scheduled routes');
select private.create_trip_instances('2026-11-30', '2026-11-30');
select is((select count(*) from public.trip_instance where operator_id = 'd0000000-0000-4000-8000-000000000001'), 0::bigint,
  'nor when it runs for all operators');
update public.operator set plan = 'small' where id = 'd0000000-0000-4000-8000-000000000001';
select is(private.create_trip_instances('2026-11-30', '2026-11-30', 'd0000000-0000-4000-8000-000000000001'), 2,
  'with scheduled routes the trips are created again');

-- =============================================================================
-- active_days_per_month (operator 2: 2 days, override)
-- =============================================================================

-- The engine asks before it starts a trip.
select is(private.trip_start_allowed('e1820000-0000-4000-8000-0000000000f7'), false,
  'the engine: no start on a new day when the month''s days are used');
select is(private.trip_start_allowed('e1820000-0000-4000-8000-0000000000f6'), true,
  'the engine: a trip on a day already used may start');
select is(private.trip_start_allowed('e1820000-0000-4000-8000-0000000000f8'), false,
  'a shift does not use a day for trips');
select is(private.trip_start_allowed('e1820000-0000-4000-8000-0000000000f9'), true,
  'a new month has its own days');
select is(private.trip_start_allowed('e1820000-0000-4000-8000-0000000000e1'), true,
  'a started trip is always allowed');

-- The apps (RLS lets staff update trips).
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select throws_ok(
  $$ update public.trip_instance set started_at = '2026-01-06 15:00+09' where id = 'e1820000-0000-4000-8000-0000000000f6' $$,
  '54000', 'plan limit: a trip can only start within a day of today',
  'the apps cannot start a trip far from today'
);
select is(
  pg_temp.hint_of($$ update public.trip_instance set started_at = '2026-01-06 15:00+09' where id = 'e1820000-0000-4000-8000-0000000000f6' $$),
  'plan:start_window:1',
  'with its own hint (not the days per month)'
);
select throws_ok(
  $$ update public.trip_instance set started_at = null where id = 'e1820000-0000-4000-8000-0000000000e1' $$,
  '54000', 'plan limit: a started trip''s day cannot change',
  'the apps cannot clear the start of a trip from an earlier day (it would free the day)'
);
select is(
  pg_temp.hint_of($$ update public.trip_instance set started_at = null where id = 'e1820000-0000-4000-8000-0000000000e1' $$),
  'plan:started_trip:false',
  'with the started-trip hint'
);
select throws_ok(
  $$ update public.trip_instance set service_date = '2026-01-07' where id = 'e1820000-0000-4000-8000-0000000000e2' $$,
  '54000', 'plan limit: a started trip''s day cannot change',
  'the apps cannot move a started trip to another day'
);
select is(
  pg_temp.hint_of($$ update public.trip_instance set service_date = '2026-01-07' where id = 'e1820000-0000-4000-8000-0000000000e2' $$),
  'plan:started_trip:false',
  'with the started-trip hint'
);
select lives_ok(
  $$ update public.trip_instance set progress_m = 5 where id = 'e1820000-0000-4000-8000-0000000000e2' $$,
  'other changes to started trips are not checked'
);
reset role;
select set_config('request.jwt.claims', '', true);

-- Today: with no day left, the apps cannot start a trip of today either.
update public.operator_entitlement_override set value = '0'
 where operator_id = 'e1820000-0000-4000-8000-000000000002' and key = 'active_days_per_month';
insert into public.trip_instance (id, operator_id, service_date, kind, title, vehicle_id) values
  ('e1820000-0000-4000-8000-0000000000fa', 'e1820000-0000-4000-8000-000000000002',
   private.operator_today('e1820000-0000-4000-8000-000000000002'), 'live', '{"en": "T"}', 'e1820000-0000-4000-8000-0000000000c1');
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select throws_ok(
  $$ update public.trip_instance set started_at = now() where id = 'e1820000-0000-4000-8000-0000000000fa' $$,
  '54000', 'plan limit: days with trips this month (at most 0)',
  'the apps cannot start today''s trip with no day left'
);
select is(
  pg_temp.hint_of($$ update public.trip_instance set started_at = now() where id = 'e1820000-0000-4000-8000-0000000000fa' $$),
  'plan:active_days_per_month:0',
  'running out of days keeps the days-per-month hint'
);
select throws_ok(
  $$ insert into public.trip_instance (operator_id, service_date, kind, title, started_at)
     select operator_id, service_date, 'live', '{"en": "T"}', now() from public.trip_instance
      where id = 'e1820000-0000-4000-8000-0000000000fa' $$,
  '54000', null,
  'nor insert a trip that has started'
);
reset role;

-- The service role and direct SQL (the team) are not checked. (Only the
-- JWT role decides; the database role service_role cannot write trip titles.)
select set_config('request.jwt.claims', '{"role": "service_role"}', true);
select lives_ok(
  $$ update public.trip_instance set started_at = now() where id = 'e1820000-0000-4000-8000-0000000000fa' $$,
  'the service role may start a trip'
);
select set_config('request.jwt.claims', '', true);
select is(
  pg_temp.rows_updated($$ update public.trip_instance set status = 'active', started_at = '2026-01-07 08:00+09'
                           where id = 'e1820000-0000-4000-8000-0000000000f7' $$),
  1,
  'direct SQL may start a trip'
);
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select lives_ok(
  $$ update public.trip_instance set started_at = null where id = 'e1820000-0000-4000-8000-0000000000fa' $$,
  'the apps may clear the start of today''s trip'
);
reset role;
select set_config('request.jwt.claims', '', true);

-- =============================================================================
-- operator_plan_usage
-- =============================================================================

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
select ok(
  (select u ? 'vehicles_counted_today' and u ? 'days_used_this_month' and (u ->> 'limited')::boolean
     from public.operator_plan_usage('e1820000-0000-4000-8000-000000000001') u),
  'staff read the plan usage'
);
select throws_ok(
  $$ select public.operator_plan_usage('e1820000-0000-4000-8000-000000000002') $$,
  '42501', null,
  'not for another operator'
);
reset role;
select set_config('request.jwt.claims', '', true);

-- =============================================================================
-- Limits off again
-- =============================================================================

update private.billing_setting set enforce_limits = false;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1820000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select lives_ok(
  $$ update public.trip_instance set started_at = '2026-01-08 08:00+09' where id = 'e1820000-0000-4000-8000-0000000000f8' $$,
  'limits off: the apps may start any trip'
);
reset role;
select set_config('request.jwt.claims', '', true);
select is(
  (select private.trip_start_allowed('e1820000-0000-4000-8000-0000000000f8')::integer),
  1,
  'limits off: every start is allowed'
);

select * from finish();
rollback;
