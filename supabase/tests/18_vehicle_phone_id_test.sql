-- issue_vehicle_phone_id() (20261204100000_vehicle_phone_id.sql): a random
-- phone ID for a vehicle, returned again, replaced on request; another
-- tracker's ID is kept unless replaced; only owners and editors of the
-- vehicle's operator. Uses the demo operator from seed.sql plus a second
-- operator.
begin;
create extension if not exists pgtap with schema extensions;
select plan(24);

insert into auth.users (id, email, is_anonymous) values
  ('e1800000-0000-4000-8000-000000000001', 'owner-phoneid@example.test', false),
  ('e1800000-0000-4000-8000-000000000002', 'editor-phoneid@example.test', false),
  ('e1800000-0000-4000-8000-000000000003', 'driver-phoneid@example.test', false),
  ('e1800000-0000-4000-8000-000000000004', 'owner-other-phoneid@example.test', false),
  ('f1800000-0000-4000-8000-000000000001', null, true);

insert into public.operator (id, slug, name) values
  ('e1800000-0000-4000-8000-0000000000f1', 'other-phoneid-test', '{"en": "Other"}');

insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e1800000-0000-4000-8000-000000000001', 'owner'),
  ('d0000000-0000-4000-8000-000000000001', 'e1800000-0000-4000-8000-000000000002', 'editor'),
  ('d0000000-0000-4000-8000-000000000001', 'e1800000-0000-4000-8000-000000000003', 'driver'),
  ('e1800000-0000-4000-8000-0000000000f1', 'e1800000-0000-4000-8000-000000000004', 'owner');

-- A vehicle without ID, one with an installed tracker's short ID.
insert into public.vehicle (id, operator_id, name, traccar_device_id, sign_in_required) values
  ('c1800000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', '2号車', null, false),
  ('c1800000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000001', '3号車', '358240051111110', false),
  ('c1800000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000001', '4号車', null, true);

-- The driver drives 4号車 (sign-in required).
insert into public.driver_vehicle (operator_id, user_id, vehicle_id) values
  ('d0000000-0000-4000-8000-000000000001', 'e1800000-0000-4000-8000-000000000003', 'c1800000-0000-4000-8000-000000000003');

-- Refused callers ----------------------------------------------------------------
select ok(
  not has_function_privilege('anon', 'public.issue_vehicle_phone_id(uuid, boolean)', 'execute'),
  'anon cannot call issue_vehicle_phone_id'
);
select ok(
  has_function_privilege('authenticated', 'public.issue_vehicle_phone_id(uuid, boolean)', 'execute'),
  'signed-in users can call it (the role is checked inside)'
);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1800000-0000-4000-8000-000000000003", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000001') $$,
  '42501', null, 'drivers cannot get a phone ID'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1800000-0000-4000-8000-000000000004", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000001') $$,
  '42501', null, 'owners of another operator cannot get the phone ID'
);
select throws_ok(
  $$ select public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000001', true) $$,
  '42501', null, 'owners of another operator cannot replace the phone ID'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f1800000-0000-4000-8000-000000000001", "role": "authenticated", "is_anonymous": true}', true);
select throws_ok(
  $$ select public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000001') $$,
  '42501', null, 'riders cannot get a phone ID'
);

reset role;
set local role anon;
select throws_ok(
  $$ select public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000001') $$,
  '42501', null, 'anon calls are refused'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1800000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.issue_vehicle_phone_id('00000000-0000-4000-8000-000000000000') $$,
  '42501', null, 'unknown vehicles are refused with the same error'
);
select throws_ok(
  $$ update public.vehicle set traccar_device_id = 'bpv-00000000000000000000000000000000'
      where id = 'c1800000-0000-4000-8000-000000000001' $$,
  '42501', null, 'editors still cannot write the column directly'
);
reset role;

select is(
  (select traccar_device_id from public.vehicle where id = 'c1800000-0000-4000-8000-000000000001'),
  null, 'refused calls changed nothing'
);

-- Editor creates the ID ------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1800000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
create temporary table first_id on commit drop as
  select public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000001') as id;
reset role;

select matches((select id from first_id), '^bpv-[0-9a-f]{32}$', 'the new ID is bpv- and 32 hex characters');
select is(
  (select traccar_device_id from public.vehicle where id = 'c1800000-0000-4000-8000-000000000001'),
  (select id from first_id), 'the ID is stored on the vehicle'
);

-- Owner asks again: the same ID ----------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1800000-0000-4000-8000-000000000001", "role": "authenticated"}', true);
select is(
  public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000001'),
  (select id from first_id), 'asking again returns the same ID (the QR code can be shown again)'
);
select is(
  public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000001', null),
  (select id from first_id), 'p_replace null counts as false'
);

-- Replace: a new ID, the old one is gone ------------------------------------------
create temporary table second_id on commit drop as
  select public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000001', true) as id;
reset role;

select matches((select id from second_id), '^bpv-[0-9a-f]{32}$', 'the replacement is bpv- and 32 hex characters');
select isnt((select id from second_id), (select id from first_id), 'replacing gives a different ID');
select is(
  (select traccar_device_id from public.vehicle where id = 'c1800000-0000-4000-8000-000000000001'),
  (select id from second_id), 'the vehicle has the new ID'
);
select is(
  (select count(*) from public.vehicle where traccar_device_id = (select id from first_id)),
  0::bigint, 'no vehicle has the old ID any more (the old phone stops)'
);

-- Another tracker's ID ---------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1800000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select throws_ok(
  $$ select public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000002') $$,
  '22023', null, 'a vehicle with another tracker is refused without replace'
);
reset role;
select is(
  (select traccar_device_id from public.vehicle where id = 'c1800000-0000-4000-8000-000000000002'),
  '358240051111110', 'the tracker''s ID is kept'
);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1800000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select matches(
  public.issue_vehicle_phone_id('c1800000-0000-4000-8000-000000000002', true),
  '^bpv-[0-9a-f]{32}$', 'with replace, the tracker''s ID gives way to a phone ID'
);
reset role;

-- A bus phone's ID can't be used as a shift phone (start_shift) -------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1800000-0000-4000-8000-000000000003", "role": "authenticated"}', true);
select throws_ok(
  format('select public.start_shift(%L, %L)', 'c1800000-0000-4000-8000-000000000003', (select id from second_id)),
  'P0001', 'this device ID cannot be used for tracking', 'a driver cannot start a shift with a bus phone''s ID'
);
reset role;

-- Function settings ------------------------------------------------------------------
select ok(
  (select p.prosecdef and p.proconfig @> array['search_path=""']
     from pg_proc p where p.oid = 'public.issue_vehicle_phone_id(uuid, boolean)'::regprocedure),
  'security definer with an empty search_path'
);
select ok(
  not private.is_vehicle_phone_id('358240051111110') and private.is_vehicle_phone_id('bpv-0123456789abcdef0123456789abcdef'),
  'is_vehicle_phone_id accepts only bpv- and 32 hex characters'
);

select * from finish();
rollback;
