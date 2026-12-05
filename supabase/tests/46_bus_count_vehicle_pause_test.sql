-- Declared bus count, paused vehicles and vehicle usage per month
-- (server#168, 20270102100000_bus_count_vehicle_pause.sql): who may set and
-- read the count and the pauses, the date rules for the apps, overlaps,
-- the usage counts for paused and unpaused vehicles in a past month, and no
-- direct writes from the apps. Uses an operator made here (Asia/Tokyo) with
-- an owner, an editor, a driver and someone else.
begin;
create extension if not exists pgtap with schema extensions;
select plan(40);

insert into public.operator (id, slug, name, timezone) values
  ('e1680000-0000-4000-8000-000000000001', 'pause-test', '{"en": "Pause test"}', 'Asia/Tokyo'),
  ('e1680000-0000-4000-8000-000000000002', 'pause-other', '{"en": "Other"}', 'Asia/Tokyo');
insert into auth.users (id) values
  ('e1680000-0000-4000-8000-0000000000a1'),
  ('e1680000-0000-4000-8000-0000000000a2'),
  ('e1680000-0000-4000-8000-0000000000a3'),
  ('e1680000-0000-4000-8000-0000000000a4');
insert into public.staff_role (operator_id, user_id, role) values
  ('e1680000-0000-4000-8000-000000000001', 'e1680000-0000-4000-8000-0000000000a1', 'owner'),
  ('e1680000-0000-4000-8000-000000000001', 'e1680000-0000-4000-8000-0000000000a2', 'editor'),
  ('e1680000-0000-4000-8000-000000000001', 'e1680000-0000-4000-8000-0000000000a3', 'driver');

-- Bus 1: runs normally. Bus 2: paused all of January 2026, ran 3 days.
-- Bus 3: paused all of January 2026, ran 4 days. Bus 4: paused half of
-- January. Bus 5: retired, did not run. Bus 6: retired, ran once.
insert into public.vehicle (id, operator_id, name, active) values
  ('e1680000-0000-4000-8000-0000000000b1', 'e1680000-0000-4000-8000-000000000001', 'Bus 1', true),
  ('e1680000-0000-4000-8000-0000000000b2', 'e1680000-0000-4000-8000-000000000001', 'Bus 2', true),
  ('e1680000-0000-4000-8000-0000000000b3', 'e1680000-0000-4000-8000-000000000001', 'Bus 3', true),
  ('e1680000-0000-4000-8000-0000000000b4', 'e1680000-0000-4000-8000-000000000001', 'Bus 4', true),
  ('e1680000-0000-4000-8000-0000000000b5', 'e1680000-0000-4000-8000-000000000001', 'Bus 5', false),
  ('e1680000-0000-4000-8000-0000000000b6', 'e1680000-0000-4000-8000-000000000001', 'Bus 6', false),
  ('e1680000-0000-4000-8000-0000000000b9', 'e1680000-0000-4000-8000-000000000002', 'Other bus', true);

-- A direct connection (like the team's SQL) may write past pauses.
insert into public.vehicle_pause (operator_id, vehicle_id, paused_from, paused_until) values
  ('e1680000-0000-4000-8000-000000000001', 'e1680000-0000-4000-8000-0000000000b2', '2025-12-20', '2026-02-10'),
  ('e1680000-0000-4000-8000-000000000001', 'e1680000-0000-4000-8000-0000000000b3', '2026-01-01', null),
  ('e1680000-0000-4000-8000-000000000001', 'e1680000-0000-4000-8000-0000000000b4', '2026-01-16', '2026-01-31');

-- Started trips (two on one day count once), one not started, one in February.
insert into public.trip_instance (operator_id, service_date, kind, title, vehicle_id, status, started_at)
select 'e1680000-0000-4000-8000-000000000001', d::date, 'live', '{"en": "Trip"}', v::uuid, 'completed', (d || ' 08:00+09')::timestamptz
  from (values
    ('e1680000-0000-4000-8000-0000000000b1', '2026-01-05'),
    ('e1680000-0000-4000-8000-0000000000b1', '2026-01-05'),
    ('e1680000-0000-4000-8000-0000000000b1', '2026-01-06'),
    ('e1680000-0000-4000-8000-0000000000b2', '2026-01-10'),
    ('e1680000-0000-4000-8000-0000000000b2', '2026-01-11'),
    ('e1680000-0000-4000-8000-0000000000b2', '2026-01-12'),
    ('e1680000-0000-4000-8000-0000000000b2', '2026-02-01'),
    ('e1680000-0000-4000-8000-0000000000b3', '2026-01-10'),
    ('e1680000-0000-4000-8000-0000000000b3', '2026-01-11'),
    ('e1680000-0000-4000-8000-0000000000b3', '2026-01-12'),
    ('e1680000-0000-4000-8000-0000000000b3', '2026-01-13'),
    ('e1680000-0000-4000-8000-0000000000b4', '2026-01-20'),
    ('e1680000-0000-4000-8000-0000000000b6', '2026-01-03')
  ) x(v, d);
insert into public.trip_instance (operator_id, service_date, kind, title, vehicle_id, status)
values ('e1680000-0000-4000-8000-000000000001', '2026-01-07', 'live', '{"en": "Not started"}',
        'e1680000-0000-4000-8000-0000000000b4', 'planned');

-- =============================================================================
-- Usage in January 2026 (direct connection)
-- =============================================================================

create temp table jan as
  select * from public.vehicle_month_usage('e1680000-0000-4000-8000-000000000001', '2026-01-15');

select is((select count(*)::integer from jan), 6, 'every vehicle of the operator is listed, no other operator''s');
select is((select days_run from jan where vehicle_name = 'Bus 1'), 2, 'Bus 1: two trips on one day count as one day');
select is((select counts from jan where vehicle_name = 'Bus 1'), true, 'Bus 1, never paused, counts');
select is((select paused_days from jan where vehicle_name = 'Bus 2'), 31, 'Bus 2: paused on all 31 days (pause runs across the month)');
select is((select days_run_while_paused from jan where vehicle_name = 'Bus 2'), 3, 'Bus 2: ran on 3 paused days (February not counted)');
select is((select counts from jan where vehicle_name = 'Bus 2'), false, 'Bus 2: paused all month and run on 3 days does not count');
select is((select paused_days from jan where vehicle_name = 'Bus 3'), 31, 'Bus 3: an open pause covers the whole month');
select is((select counts from jan where vehicle_name = 'Bus 3'), true, 'Bus 3: from the fourth day run while paused it counts');
select is((select paused_days from jan where vehicle_name = 'Bus 4'), 16, 'Bus 4: paused on 16 days');
select is((select days_run from jan where vehicle_name = 'Bus 4'), 1, 'Bus 4: a trip that never started does not count as a day run');
select is((select counts from jan where vehicle_name = 'Bus 4'), true, 'Bus 4: paused only part of the month counts');
select is((select counts from jan where vehicle_name = 'Bus 5'), false, 'Bus 5: retired and not run does not count');
select is((select counts from jan where vehicle_name = 'Bus 6'), true, 'Bus 6: retired but run counts');
select is(
  (select days_run_while_paused from public.vehicle_month_usage('e1680000-0000-4000-8000-000000000001', '2026-02-01')
    where vehicle_name = 'Bus 2'), 1,
  'February: Bus 2 ran once while still paused'
);

-- =============================================================================
-- Pausing from the apps
-- =============================================================================

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1680000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);

select throws_ok(
  $$ select public.pause_vehicle('e1680000-0000-4000-8000-0000000000b1', private.operator_today('e1680000-0000-4000-8000-000000000001') - 1) $$,
  '42501', null,
  'the apps cannot call the private helper operator_today'
);
select throws_ok(
  $$ select public.pause_vehicle('e1680000-0000-4000-8000-0000000000b1', '2026-01-01') $$,
  '23514', 'a pause starts today or later',
  'an owner cannot start a pause in the past'
);
select lives_ok(
  $$ select public.pause_vehicle('e1680000-0000-4000-8000-0000000000b1', (now() at time zone 'Asia/Tokyo')::date + 10,
                                 (now() at time zone 'Asia/Tokyo')::date + 20) $$,
  'an owner pauses a vehicle from a future day'
);
select throws_ok(
  $$ select public.pause_vehicle('e1680000-0000-4000-8000-0000000000b1', (now() at time zone 'Asia/Tokyo')::date + 15) $$,
  '23P01', null,
  'a pause overlapping another pause of the vehicle is refused'
);
select throws_ok(
  $$ select public.pause_vehicle('e1680000-0000-4000-8000-0000000000b4', (now() at time zone 'Asia/Tokyo')::date + 5,
                                 (now() at time zone 'Asia/Tokyo')::date + 4) $$,
  '23514', 'a pause cannot end before it starts',
  'a pause ending before it starts is refused'
);
select lives_ok(
  $$ select public.end_vehicle_pause((select id from public.vehicle_pause where vehicle_id = 'e1680000-0000-4000-8000-0000000000b1'),
                                     (now() at time zone 'Asia/Tokyo')::date + 12) $$,
  'an owner shortens a future pause'
);
select is(
  (select paused_until from public.vehicle_pause where vehicle_id = 'e1680000-0000-4000-8000-0000000000b1'),
  (now() at time zone 'Asia/Tokyo')::date + 12,
  'the pause now ends on the new last day'
);
select lives_ok(
  $$ select public.end_vehicle_pause((select id from public.vehicle_pause where vehicle_id = 'e1680000-0000-4000-8000-0000000000b1'),
                                     (now() at time zone 'Asia/Tokyo')::date) $$,
  'ending a pause that has not started before its first day cancels it'
);
select is(
  (select count(*)::integer from public.vehicle_pause where vehicle_id = 'e1680000-0000-4000-8000-0000000000b1'), 0,
  'the cancelled pause is gone'
);
select lives_ok(
  $$ select public.end_vehicle_pause((select id from public.vehicle_pause where vehicle_id = 'e1680000-0000-4000-8000-0000000000b3'),
                                     (now() at time zone 'Asia/Tokyo')::date - 1) $$,
  'an owner ends an open pause yesterday'
);
select is(
  (select paused_from from public.vehicle_pause where vehicle_id = 'e1680000-0000-4000-8000-0000000000b3'), '2026-01-01'::date,
  'ending a running pause keeps its past days'
);
select throws_ok(
  $$ select public.end_vehicle_pause((select id from public.vehicle_pause where vehicle_id = 'e1680000-0000-4000-8000-0000000000b4'),
                                     '2026-01-20') $$,
  '23514', 'this pause is over and cannot be changed',
  'a pause that is over cannot be changed from the apps'
);
select throws_ok(
  $$ insert into public.vehicle_pause (operator_id, vehicle_id, paused_from)
     values ('e1680000-0000-4000-8000-000000000001', 'e1680000-0000-4000-8000-0000000000b1', '2020-01-01') $$,
  '42501', null,
  'an owner cannot write pauses directly'
);
select throws_ok(
  $$ select public.pause_vehicle('e1680000-0000-4000-8000-0000000000b9', (now() at time zone 'Asia/Tokyo')::date + 1) $$,
  '42501', null,
  'an owner cannot pause another operator''s vehicle'
);

-- The editor: reads, but neither pauses nor sets the count.
select set_config('request.jwt.claims', '{"sub": "e1680000-0000-4000-8000-0000000000a2", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.pause_vehicle('e1680000-0000-4000-8000-0000000000b1', (now() at time zone 'Asia/Tokyo')::date + 1) $$,
  '42501', null,
  'an editor cannot pause a vehicle'
);
select is(
  (select count(*)::integer from public.vehicle_month_usage('e1680000-0000-4000-8000-000000000001', '2026-01-01')), 6,
  'an editor sees the usage'
);
select throws_ok(
  $$ select public.set_declared_buses('e1680000-0000-4000-8000-000000000001', 3) $$,
  '42501', null,
  'an editor cannot set the bus count'
);

-- The driver: reads pauses, not the usage.
select set_config('request.jwt.claims', '{"sub": "e1680000-0000-4000-8000-0000000000a3", "role": "authenticated"}', true);
select is(
  (select count(*)::integer from public.vehicle_pause), 3,
  'a driver reads the operator''s pauses'
);
select throws_ok(
  $$ select * from public.vehicle_month_usage('e1680000-0000-4000-8000-000000000001', '2026-01-01') $$,
  '42501', null,
  'a driver does not see the usage'
);

-- =============================================================================
-- Declared bus count
-- =============================================================================

select set_config('request.jwt.claims', '{"sub": "e1680000-0000-4000-8000-0000000000a1", "role": "authenticated"}', true);
select lives_ok(
  $$ select public.set_declared_buses('e1680000-0000-4000-8000-000000000001', 3) $$,
  'an owner sets the bus count'
);
select lives_ok(
  $$ select public.set_declared_buses('e1680000-0000-4000-8000-000000000001', 4) $$,
  'an owner changes the bus count'
);
select is(
  (select declared_buses from public.operator_bus_count where operator_id = 'e1680000-0000-4000-8000-000000000001'), 4,
  'the latest count is kept'
);
select throws_ok(
  $$ select public.set_declared_buses('e1680000-0000-4000-8000-000000000001', -1) $$,
  '23514', null,
  'a negative count is refused'
);
select throws_ok(
  $$ update public.operator_bus_count set declared_buses = 0 $$,
  '42501', null,
  'an owner cannot write the count directly'
);

select set_config('request.jwt.claims', '{"sub": "e1680000-0000-4000-8000-0000000000a4", "role": "authenticated"}', true);
select is(
  (select count(*)::integer from public.operator_bus_count), 0,
  'someone else does not see the count'
);

reset role;
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);
select throws_ok(
  $$ select public.set_declared_buses('e1680000-0000-4000-8000-000000000001', 1) $$,
  '42501', null,
  'anon cannot set the bus count'
);

reset role;
select * from finish();
rollback;
