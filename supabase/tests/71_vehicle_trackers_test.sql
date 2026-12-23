-- vehicle_trackers() (20270211100000_vehicle_trackers.sql, server#52): which
-- vehicles have a bus phone or another tracker, for owners and editors only,
-- and never a bus phone's ID.
begin;
create extension if not exists pgtap with schema extensions;
select plan(9);

insert into auth.users (id, email, is_anonymous) values
  ('e7100000-0000-4000-8000-000000000001', 'owner-trackers@example.test', false),
  ('e7100000-0000-4000-8000-000000000002', 'editor-trackers@example.test', false),
  ('e7100000-0000-4000-8000-000000000003', 'driver-trackers@example.test', false),
  ('e7100000-0000-4000-8000-000000000004', 'owner-other-trackers@example.test', false),
  ('e7100000-0000-4000-8000-000000000005', 'support-trackers@example.test', false),
  ('f7100000-0000-4000-8000-000000000001', null, true);
insert into private.support_agent (user_id) values ('e7100000-0000-4000-8000-000000000005');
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

select ok(not has_function_privilege('anon', 'public.vehicle_trackers(uuid)', 'execute'), 'anon cannot call vehicle_trackers');

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e7100000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
select results_eq(
  $$ select * from public.vehicle_trackers('a7100000-0000-4000-8000-000000000001') order by vehicle_id $$,
  $$ values ('c7100000-0000-4000-8000-000000000001'::uuid, true, null::text),
            ('c7100000-0000-4000-8000-000000000002'::uuid, false, '358240051111171'::text) $$,
  'an owner sees who has a tracker, but not the bus phone''s ID'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e7100000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select results_eq(
  $$ select * from public.vehicle_trackers('a7100000-0000-4000-8000-000000000001') order by vehicle_id $$,
  $$ values ('c7100000-0000-4000-8000-000000000001'::uuid, true, null::text),
            ('c7100000-0000-4000-8000-000000000002'::uuid, false, '358240051111171'::text) $$,
  'an editor sees who has a tracker, but not the bus phone''s ID'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e7100000-0000-4000-8000-000000000003", "role": "authenticated"}', true);
select throws_ok(
  $$ select * from public.vehicle_trackers('a7100000-0000-4000-8000-000000000001') $$,
  '42501', null, 'a driver is refused'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e7100000-0000-4000-8000-000000000004", "role": "authenticated"}', true);
select throws_ok(
  $$ select * from public.vehicle_trackers('a7100000-0000-4000-8000-000000000001') $$,
  '42501', null, 'another operators owner is refused'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f7100000-0000-4000-8000-000000000001", "role": "authenticated", "is_anonymous": true}', true);
select throws_ok(
  $$ select * from public.vehicle_trackers('a7100000-0000-4000-8000-000000000001') $$,
  '42501', null, 'a rider is refused'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e7100000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select throws_ok(
  $$ select * from public.vehicle_trackers(null) $$,
  '42501', null, 'no operator is refused too'
);

-- Buspilot support: only while an owner lets them in (server#189).
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e7100000-0000-4000-8000-000000000005", "role": "authenticated"}', true);
select throws_ok(
  $$ select * from public.vehicle_trackers('a7100000-0000-4000-8000-000000000001') $$,
  '42501', null, 'support without a grant is refused'
);
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e7100000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
do $$ begin perform public.grant_support_access('a7100000-0000-4000-8000-000000000001', 7); end $$;
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e7100000-0000-4000-8000-000000000005", "role": "authenticated"}', true);
select is(
  (select count(*) from public.vehicle_trackers('a7100000-0000-4000-8000-000000000001')),
  2::bigint, 'support with a grant reads it like an editor'
);
reset role;

select * from finish();
rollback;
