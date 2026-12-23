-- vehicle.traccar_device_id is hidden from the apps
-- (20270212100000_hide_vehicle_phone_id.sql, server#52): the bus phone's ID is
-- the credential for the bus's position. Everything else stays readable.
begin;
create extension if not exists pgtap with schema extensions;
select plan(11);

insert into auth.users (id, email, is_anonymous) values
  ('e7100000-0000-4000-8000-000000000001', 'owner-trackers@example.test', false),
  ('e7100000-0000-4000-8000-000000000002', 'editor-trackers@example.test', false),
  ('e7100000-0000-4000-8000-000000000003', 'driver-trackers@example.test', false),
  ('e7100000-0000-4000-8000-000000000004', 'owner-other-trackers@example.test', false),
  ('f7100000-0000-4000-8000-000000000001', null, true);
insert into public.operator (id, slug, name) values
  ('a7100000-0000-4000-8000-000000000001', 'trackers-test', '{"en": "P"}'),
  ('a7100000-0000-4000-8000-000000000002', 'trackers-test-other', '{"en": "Q"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a7100000-0000-4000-8000-000000000001', 'e7100000-0000-4000-8000-000000000001', 'owner'),
  ('a7100000-0000-4000-8000-000000000001', 'e7100000-0000-4000-8000-000000000002', 'editor'),
  ('a7100000-0000-4000-8000-000000000001', 'e7100000-0000-4000-8000-000000000003', 'driver'),
  ('a7100000-0000-4000-8000-000000000002', 'e7100000-0000-4000-8000-000000000004', 'owner');
insert into public.vehicle (id, operator_id, name, traccar_device_id, sign_in_required) values
  ('c7100000-0000-4000-8000-000000000001', 'a7100000-0000-4000-8000-000000000001', 'Phone', 'bpv-0123456789abcdef0123456789abcd71', false),
  ('c7100000-0000-4000-8000-000000000002', 'a7100000-0000-4000-8000-000000000001', 'Tracker', '358240051111171', false),
  ('c7100000-0000-4000-8000-000000000003', 'a7100000-0000-4000-8000-000000000001', 'None', null, true),
  ('c7100000-0000-4000-8000-000000000004', 'a7100000-0000-4000-8000-000000000002', 'Other', '358240051111172', false);

select ok(not has_column_privilege('authenticated', 'public.vehicle', 'traccar_device_id', 'select'), 'signed-in users cannot read the device ID');
select ok(not has_column_privilege('anon', 'public.vehicle', 'traccar_device_id', 'select'), 'nor can anon');
-- A column added later has to be granted (or left out here on purpose).
select results_eq(
  $$ select attname::text collate "C" from pg_attribute
      where attrelid = 'public.vehicle'::regclass and attnum > 0 and not attisdropped
        and not has_column_privilege('authenticated', attrelid, attnum, 'select') $$,
  $$ values ('traccar_device_id'::text collate "C") $$, 'it is the only column they cannot read'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e7100000-0000-4000-8000-000000000003", "role": "authenticated"}', true);
select throws_ok(
  $$ select traccar_device_id from public.vehicle where operator_id = 'a7100000-0000-4000-8000-000000000001' $$,
  '42501', null, 'a driver cannot read the ID'
);
select throws_ok(
  $$ select id from public.vehicle where traccar_device_id like 'bpv-0%' $$,
  '42501', null, 'a driver cannot search for it either'
);
select results_eq(
  $$ select name collate "C" from public.vehicle where operator_id = 'a7100000-0000-4000-8000-000000000001' order by 1 $$,
  $$ values ('None'::text collate "C"), ('Phone'), ('Tracker') $$, 'a driver still reads the vehicles'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e7100000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select throws_ok(
  $$ select traccar_device_id from public.vehicle where operator_id = 'a7100000-0000-4000-8000-000000000001' $$,
  '42501', null, 'an editor cannot read the ID'
);
select throws_ok(
  $$ select id from public.vehicle where traccar_device_id like 'bpv-0%' $$,
  '42501', null, 'an editor cannot search for it either'
);
select results_eq(
  $$ select name collate "C" from public.vehicle where operator_id = 'a7100000-0000-4000-8000-000000000001' order by 1 $$,
  $$ values ('None'::text collate "C"), ('Phone'), ('Tracker') $$, 'an editor still reads the vehicles'
);

select matches(
  public.issue_vehicle_phone_id('c7100000-0000-4000-8000-000000000001'),
  '^bpv-[0-9a-f]{32}$', 'an editor still gets the QR code''s ID'
);
with new as (insert into public.vehicle (operator_id, name) values ('a7100000-0000-4000-8000-000000000001', 'New') returning id, name)
select is((select name from new), 'New', 'an editor still adds a vehicle and gets it back');
reset role;

select * from finish();
rollback;
