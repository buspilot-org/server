-- Latest app build (server#151, 20261229100000_app_latest_build.sql):
-- latest_build is seeded 0, readable by everyone like the rest of the row,
-- written by nobody but the operator, and never below min_build.
begin;
create extension if not exists pgtap with schema extensions;
select plan(21);

-- =============================================================================
-- Column and seed
-- =============================================================================
select col_type_is('public', 'app_version_policy', 'latest_build', 'integer', 'latest_build is an integer');
select col_not_null('public', 'app_version_policy', 'latest_build', 'latest_build is not null');
select col_default_is('public', 'app_version_policy', 'latest_build', '0', 'latest_build defaults to 0');
select results_eq(
  $$ select app, platform, latest_build from public.app_version_policy order by app, platform $$,
  $$ values ('crew', 'android', 0), ('crew', 'ios', 0), ('rider', 'android', 0), ('rider', 'ios', 0) $$,
  'every app and platform is seeded with latest_build 0'
);
select ok(
  not has_column_privilege('anon', 'public.app_version_policy', 'latest_build', 'insert,update'),
  'anon holds no write privilege on latest_build'
);
select ok(
  not has_column_privilege('authenticated', 'public.app_version_policy', 'latest_build', 'insert,update'),
  'authenticated holds no write privilege on latest_build'
);

-- =============================================================================
-- Not signed in (anon) and signed in: read, never write
-- =============================================================================
set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);

select is(
  (select latest_build from public.app_version_policy where app = 'rider' and platform = 'ios'),
  0, 'anon reads latest_build'
);
select throws_ok(
  $$ update public.app_version_policy set latest_build = 999 $$,
  '42501', null, 'anon cannot raise latest_build'
);

reset role;

insert into auth.users (id, is_anonymous) values ('f9910000-0000-4000-8000-00000000000a', true);
insert into auth.users (id) values ('e9910000-0000-4000-8000-000000000001');
insert into public.staff_role (operator_id, user_id, role) values
  ('d0000000-0000-4000-8000-000000000001', 'e9910000-0000-4000-8000-000000000001', 'owner');

set local role authenticated;
select set_config('request.jwt.claims', '{"sub": "f9910000-0000-4000-8000-00000000000a", "role": "authenticated", "is_anonymous": true}', true);

select is(
  (select latest_build from public.app_version_policy where app = 'crew' and platform = 'android'),
  0, 'a rider reads latest_build'
);
select throws_ok(
  $$ update public.app_version_policy set latest_build = 999 $$,
  '42501', null, 'a rider cannot raise latest_build'
);

select set_config('request.jwt.claims', '{"sub": "e9910000-0000-4000-8000-000000000001", "role": "authenticated"}', true);

select is(
  (select latest_build from public.app_version_policy where app = 'crew' and platform = 'ios'),
  0, 'staff read latest_build'
);
select throws_ok(
  $$ update public.app_version_policy set latest_build = 999 $$,
  '42501', null, 'staff cannot raise latest_build'
);

reset role;

select is(
  (select sum(latest_build)::int from public.app_version_policy), 0,
  'latest_build is unchanged after the refused writes'
);

-- =============================================================================
-- Two levels (as the operator, who may write)
-- =============================================================================
set local role service_role;
select lives_ok(
  $$ update public.app_version_policy set latest_build = 12 where app = 'rider' and platform = 'android' $$,
  'the service role raises latest_build alone (notice, no block)'
);
reset role;
select results_eq(
  $$ select latest_build, min_build from public.app_version_policy where app = 'rider' and platform = 'android' $$,
  $$ values (12, 0) $$,
  'raising latest_build leaves min_build alone'
);
select lives_ok(
  $$ update public.app_version_policy set latest_build = 20, min_build = 20 where app = 'rider' and platform = 'android' $$,
  'the operator raises both in one statement'
);
select throws_ok(
  $$ update public.app_version_policy set min_build = 21 where app = 'rider' and platform = 'android' $$,
  '23514', 'new row for relation "app_version_policy" violates check constraint "app_version_policy_latest_at_least_min"',
  'min_build above latest_build is refused'
);
select throws_ok(
  $$ update public.app_version_policy set latest_build = 19 where app = 'rider' and platform = 'android' $$,
  '23514', 'new row for relation "app_version_policy" violates check constraint "app_version_policy_latest_at_least_min"',
  'latest_build below min_build is refused'
);
select throws_ok(
  $$ update public.app_version_policy set latest_build = null where app = 'crew' and platform = 'ios' $$,
  '23502', null, 'latest_build cannot be null'
);
-- A new row (after a delete) starts with no notice, so it cannot start with
-- a minimum above 0 unless it names latest_build too.
delete from public.app_version_policy where app = 'crew' and platform = 'ios';
select throws_ok(
  $$ insert into public.app_version_policy (app, platform, min_build) values ('crew', 'ios', 5) $$,
  '23514', null, 'a new row with min_build above 0 needs latest_build'
);
insert into public.app_version_policy (app, platform, min_build) values ('crew', 'ios', 0);
select is(
  (select latest_build from public.app_version_policy where app = 'crew' and platform = 'ios'),
  0, 'a new row starts with latest_build 0'
);

select * from finish();
rollback;
