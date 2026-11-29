-- reissue_invite_code(): new code with the same settings, old code revoked,
-- memberships kept. Uses the demo operator and audience from seed.sql plus a
-- second operator.
begin;
create extension if not exists pgtap with schema extensions;
select plan(22);

insert into auth.users (id, email, is_anonymous) values
  ('e1400000-0000-4000-8000-000000000002', 'editor-reissue@example.test', false),
  ('e1400000-0000-4000-8000-000000000003', 'driver-reissue@example.test', false),
  ('e1400000-0000-4000-8000-000000000004', 'owner-other-reissue@example.test', false),
  ('f1400000-0000-4000-8000-000000000001', null, true),
  ('f1400000-0000-4000-8000-000000000002', null, true);

insert into public.operator (id, slug, name) values
  ('e1400000-0000-4000-8000-0000000000f1', 'other-reissue-test', '{"en": "Other"}');

insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e1400000-0000-4000-8000-000000000002', 'editor'),
  ('d0000000-0000-4000-8000-000000000001', 'e1400000-0000-4000-8000-000000000003', 'driver'),
  ('e1400000-0000-4000-8000-0000000000f1', 'e1400000-0000-4000-8000-000000000004', 'owner');

-- A code with all settings, used once; one revoked and one expired code.
insert into public.invite_code (id, operator_id, audience_id, code_hash, label, expires_at, max_uses, uses, revoked_at) values
  ('c1400000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000601',
   private.hash_invite_code('OLDCO-DE001'), 'Class 2 sheet', '2030-03-31 23:59+09', 30, 1, null),
  ('c1400000-0000-4000-8000-000000000002', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000601',
   private.hash_invite_code('REVOK-ED001'), 'Revoked sheet', null, null, 0, now()),
  ('c1400000-0000-4000-8000-000000000003', 'd0000000-0000-4000-8000-000000000001', 'd0000000-0000-4000-8000-000000000601',
   private.hash_invite_code('EXPIR-ED001'), 'Expired sheet', now() - interval '1 day', null, 0, null);

-- One rider joined with the old code.
insert into public.device (id) values ('f1400000-0000-4000-8000-000000000001');
insert into public.membership (operator_id, device_id, audience_id, invite_code_id) values
  ('d0000000-0000-4000-8000-000000000001', 'f1400000-0000-4000-8000-000000000001',
   'd0000000-0000-4000-8000-000000000601', 'c1400000-0000-4000-8000-000000000001');

-- Refused callers --------------------------------------------------------------
select ok(
  not has_function_privilege('anon', 'public.reissue_invite_code(uuid)', 'execute'),
  'anon cannot call reissue_invite_code'
);

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1400000-0000-4000-8000-000000000003", "role": "authenticated"}', true);
select throws_ok(
  $$ select * from public.reissue_invite_code('c1400000-0000-4000-8000-000000000001') $$,
  '42501', null, 'drivers cannot reissue invite codes'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1400000-0000-4000-8000-000000000004", "role": "authenticated"}', true);
select throws_ok(
  $$ select * from public.reissue_invite_code('c1400000-0000-4000-8000-000000000001') $$,
  '42501', null, 'owners of another operator cannot reissue the code'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f1400000-0000-4000-8000-000000000001", "role": "authenticated", "is_anonymous": true}', true);
select throws_ok(
  $$ select * from public.reissue_invite_code('c1400000-0000-4000-8000-000000000001') $$,
  '42501', null, 'riders cannot reissue invite codes'
);

reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1400000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select throws_ok(
  $$ select * from public.reissue_invite_code('00000000-0000-4000-8000-000000000000') $$,
  '42501', null, 'unknown codes are refused'
);
select throws_ok(
  $$ select * from public.reissue_invite_code('c1400000-0000-4000-8000-000000000002') $$,
  '22023', null, 'revoked codes are refused'
);
select throws_ok(
  $$ select * from public.reissue_invite_code('c1400000-0000-4000-8000-000000000003') $$,
  '22023', null, 'expired codes are refused'
);

reset role;
select is(
  (select count(*) from public.invite_code where operator_id = 'd0000000-0000-4000-8000-000000000001'),
  4::bigint,
  'refused calls created no code'
);
select ok(
  (select revoked_at is null from public.invite_code where id = 'c1400000-0000-4000-8000-000000000001'),
  'refused calls did not revoke the code'
);

-- Editor reissues ----------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1400000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
create temporary table reissued on commit drop as
  select * from public.reissue_invite_code('c1400000-0000-4000-8000-000000000001');

reset role;
select is((select count(*) from reissued), 1::bigint, 'editor reissues the code: one row');
select matches(
  (select code from reissued),
  '^[A-HJ-NP-Z2-9]{5}-[A-HJ-NP-Z2-9]{5}$',
  'the plain code is returned in the XXXXX-XXXXX format'
);
select is(
  (select code_hash from public.invite_code where id = (select invite_code_id from reissued)),
  (select private.hash_invite_code(code) from reissued),
  'only the hash of the new code is stored'
);
select results_eq(
  $$ select operator_id, audience_id, label, expires_at, max_uses, uses, revoked_at, created_by
       from public.invite_code where id = (select invite_code_id from reissued) $$,
  $$ values ('d0000000-0000-4000-8000-000000000001'::uuid, 'd0000000-0000-4000-8000-000000000601'::uuid,
             'Class 2 sheet'::text, '2030-03-31 23:59+09'::timestamptz, 30, 0, null::timestamptz,
             'e1400000-0000-4000-8000-000000000002'::uuid) $$,
  'the new code has the same audience, label, expiry and max uses, 0 uses, and is active'
);
select ok(
  (select revoked_at is not null from public.invite_code where id = 'c1400000-0000-4000-8000-000000000001'),
  'the old code is revoked'
);
select is(
  (select uses from public.invite_code where id = 'c1400000-0000-4000-8000-000000000001'),
  1,
  'the old code keeps its use count'
);
select is(
  (select count(*) from public.membership
    where invite_code_id = 'c1400000-0000-4000-8000-000000000001' and revoked_at is null),
  1::bigint,
  'the membership made with the old code stays active'
);

-- The old code cannot be reissued twice.
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "e1400000-0000-4000-8000-000000000002", "role": "authenticated"}', true);
select throws_ok(
  $$ select * from public.reissue_invite_code('c1400000-0000-4000-8000-000000000001') $$,
  '22023', null, 'the old code cannot be reissued again'
);

-- Redemption ------------------------------------------------------------------
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f1400000-0000-4000-8000-000000000002", "role": "authenticated", "is_anonymous": true}', true);
select is(
  (select status from public.redeem_invite_code('OLDCO-DE001')),
  'invalid',
  'the old code is not redeemable'
);
select results_eq(
  format('select status, audience_id from public.redeem_invite_code(%L)', (select code from reissued)),
  $$ values ('joined'::text, 'd0000000-0000-4000-8000-000000000601'::uuid) $$,
  'the new code is redeemable and joins the same audience'
);

-- The rider who joined with the old code is still a member.
reset role;
set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f1400000-0000-4000-8000-000000000001", "role": "authenticated", "is_anonymous": true}', true);
select is(
  (select status from public.redeem_invite_code((select code from reissued))),
  'already_member',
  'the rider who joined with the old code is still a member'
);

reset role;
select is(
  (select uses from public.invite_code where id = (select invite_code_id from reissued)),
  1,
  'the new code counts its own uses'
);
select is(
  (select count(*) from public.invite_code where label = 'Class 2 sheet' and revoked_at is null),
  1::bigint,
  'exactly one active code with the label'
);

select * from finish();
rollback;
