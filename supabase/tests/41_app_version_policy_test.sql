-- Minimum supported app build (server#149, 20261228100000_app_version_policy.sql):
-- everyone reads it, also before sign-in; the apps never write it; the checks
-- refuse values outside the contract. Since server#151 raising min_build also
-- needs latest_build at least as high (42_app_latest_build_test.sql).
begin;
create extension if not exists pgtap with schema extensions;
select plan(25);

-- =============================================================================
-- Seed
-- =============================================================================
select results_eq(
  $$ select app, platform, min_build from public.app_version_policy order by app, platform $$,
  $$ values ('crew', 'android', 0), ('crew', 'ios', 0), ('rider', 'android', 0), ('rider', 'ios', 0) $$,
  'every app and platform is seeded with min_build 0'
);

-- The insert tests below would also fail from RLS (no insert policy), so
-- check the grants themselves.
select ok(
  not has_table_privilege('anon', 'public.app_version_policy', 'insert,update,delete'),
  'anon holds no write privilege'
);
select ok(
  not has_table_privilege('authenticated', 'public.app_version_policy', 'insert,update,delete'),
  'authenticated holds no write privilege'
);

-- =============================================================================
-- Not signed in (anon)
-- =============================================================================
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);

select is(
  (select min_build from public.app_version_policy where app = 'rider' and platform = 'android'),
  0, 'anon reads min_build'
);
select is((select count(*)::int from public.app_version_policy), 4, 'anon reads every row');
select throws_ok(
  $$ insert into public.app_version_policy (app, platform, min_build) values ('rider', 'android', 1) $$,
  '42501', null, 'anon cannot insert'
);
select throws_ok(
  $$ update public.app_version_policy set min_build = 999 $$,
  '42501', null, 'anon cannot update'
);
select throws_ok(
  $$ delete from public.app_version_policy $$,
  '42501', null, 'anon cannot delete'
);

reset role;

-- =============================================================================
-- Signed in: an anonymous rider and staff (an owner)
-- =============================================================================
insert into auth.users (id, is_anonymous) values ('f9900000-0000-4000-8000-00000000000a', true);
insert into auth.users (id) values ('e9900000-0000-4000-8000-000000000001');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e9900000-0000-4000-8000-000000000001', 'owner');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9900000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);

select is((select count(*)::int from public.app_version_policy), 4, 'a rider reads every row');
select throws_ok(
  $$ insert into public.app_version_policy (app, platform, min_build) values ('rider', 'android', 1) $$,
  '42501', null, 'a rider cannot insert'
);
select throws_ok(
  $$ update public.app_version_policy set min_build = 999 $$,
  '42501', null, 'a rider cannot update'
);
select throws_ok(
  $$ delete from public.app_version_policy $$,
  '42501', null, 'a rider cannot delete'
);

select set_config('request.jwt.claims', '{"sub": "e9900000-0000-4000-8000-000000000001", "role": "authenticated"}', true);

select is((select count(*)::int from public.app_version_policy), 4, 'staff read every row');
select throws_ok(
  $$ insert into public.app_version_policy (app, platform, min_build) values ('rider', 'android', 1) $$,
  '42501', null, 'staff cannot insert'
);
select throws_ok(
  $$ update public.app_version_policy set min_build = 999 $$,
  '42501', null, 'staff cannot update'
);
select throws_ok(
  $$ delete from public.app_version_policy $$,
  '42501', null, 'staff cannot delete'
);

reset role;

-- Nothing changed.
select is(
  (select sum(min_build)::int from public.app_version_policy), 0,
  'the policy is unchanged after the refused writes'
);

-- =============================================================================
-- Checks (as the operator, who may write)
-- =============================================================================
set local role service_role;
select lives_ok(
  $$ update public.app_version_policy set latest_build = 7, min_build = 7 where app = 'crew' and platform = 'android' $$,
  'the service role raises min_build'
);
reset role;
select lives_ok(
  $$ update public.app_version_policy set latest_build = 42, min_build = 42, note = 'captcha needs a site key'
      where app = 'rider' and platform = 'android' $$,
  'the operator raises min_build with SQL'
);
select throws_ok(
  $$ insert into public.app_version_policy (app, platform, min_build) values ('office', 'android', 0) $$,
  '23514', null, 'an unknown app is refused'
);
select throws_ok(
  $$ insert into public.app_version_policy (app, platform, min_build) values ('rider', 'web', 0) $$,
  '23514', null, 'an unknown platform is refused'
);
select throws_ok(
  $$ update public.app_version_policy set min_build = -1 where app = 'crew' and platform = 'ios' $$,
  '23514', null, 'a negative min_build is refused'
);
select throws_ok(
  $$ update public.app_version_policy set min_build = null where app = 'crew' and platform = 'ios' $$,
  '23502', null, 'min_build cannot be null'
);
select throws_ok(
  $$ insert into public.app_version_policy (app, platform, min_build) values ('rider', 'ios', 0) $$,
  '23505', null, 'one row per app and platform'
);
select throws_ok(
  format($$ update public.app_version_policy set note = %L where app = 'crew' and platform = 'ios' $$, repeat('あ', 2001)),
  '23514', 'new row for relation "app_version_policy" violates check constraint "app_version_policy_note_size"',
  'a note over 2000 characters is refused'
);

select * from finish();
rollback;
