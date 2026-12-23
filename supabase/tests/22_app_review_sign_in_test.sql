-- Sign-in for app store reviewers (20261208100000_app_review_sign_in.sql):
-- the custom access token hook refuses password sign-ins except for review
-- accounts, and a review account is only ever a driver of its operator.
begin;
create extension if not exists pgtap with schema extensions;
select plan(39);

-- e1: review account, driver of A. s1: ordinary staff (owner of A).
-- f1: anonymous rider. c1: not staff yet. d1: invited editor of A, not
-- confirmed, no password.
insert into auth.users (id, email, is_anonymous) values
  ('b2200000-0000-4000-8000-0000000000e1', 'review@example.test', false),
  ('b2200000-0000-4000-8000-0000000000a1', 'owner@example.test', false),
  ('b2200000-0000-4000-8000-0000000000f1', null, true),
  ('b2200000-0000-4000-8000-0000000000c1', 'other@example.test', false),
  ('b2200000-0000-4000-8000-0000000000d1', 'invited@example.test', false);

insert into public.operator (id, slug, name) values
  ('a2200000-0000-4000-8000-000000000001', 'review-test-a', '{"en": "A"}'),
  ('a2200000-0000-4000-8000-000000000002', 'review-test-b', '{"en": "B"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a2200000-0000-4000-8000-000000000001', 'b2200000-0000-4000-8000-0000000000a1', 'owner'),
  ('a2200000-0000-4000-8000-000000000001', 'b2200000-0000-4000-8000-0000000000e1', 'driver'),
  ('a2200000-0000-4000-8000-000000000001', 'b2200000-0000-4000-8000-0000000000d1', 'editor');

create function pg_temp.event(p_user text, p_method text, p_amr text[] default '{}')
returns jsonb language sql as $$
  select jsonb_build_object(
    'user_id', p_user,
    'authentication_method', p_method,
    'claims', jsonb_build_object(
      'sub', p_user,
      'role', 'authenticated',
      'amr', coalesce((select jsonb_agg(jsonb_build_object('method', m, 'timestamp', 1)) from unnest(p_amr) m), '[]'::jsonb)
    )
  )
$$;

create function pg_temp.refused(p_event jsonb)
returns boolean language sql as $$
  select coalesce((public.custom_access_token_hook(p_event) -> 'error' ->> 'http_code') = '403', false)
$$;

-- Privileges -------------------------------------------------------------------
select ok(has_function_privilege('supabase_auth_admin', 'public.custom_access_token_hook(jsonb)', 'execute'), 'Supabase Auth may run the hook');
select ok(not has_function_privilege('anon', 'public.custom_access_token_hook(jsonb)', 'execute'), 'anon cannot run the hook');
select ok(not has_function_privilege('authenticated', 'public.custom_access_token_hook(jsonb)', 'execute'), 'authenticated cannot run the hook');
select ok(not has_function_privilege('service_role', 'public.custom_access_token_hook(jsonb)', 'execute'), 'service_role cannot run the hook');
select ok(not has_table_privilege('authenticated', 'private.review_account', 'select'), 'authenticated cannot read review accounts');
select ok(not has_table_privilege('authenticated', 'private.review_account', 'insert'), 'authenticated cannot add review accounts');

-- No review accounts: password sign-in is off for everyone ------------------------
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000e1', 'password', '{password}')), 'no review account yet: password refused');
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'password', '{password}')), 'staff: password refused');
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'token_refresh', '{password}')), 'staff: refresh of a password session refused');
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'password', '{}')), 'staff: password method without amr refused');
select ok(pg_temp.refused(pg_temp.event(null, 'password', '{password}')), 'password without a user refused');
select ok(pg_temp.refused(jsonb_build_object(
  'user_id', 'b2200000-0000-4000-8000-0000000000a1', 'authentication_method', 'token_refresh',
  'claims', jsonb_build_object('amr', '["password"]'::jsonb))), 'staff: amr in plain string form refused too');

-- An unconfirmed invitee (d1) has no password. Auth's sign-up path still issues a
-- "password" token for it, and POST /signup returns that token to whoever
-- asks; refusing it is what keeps the account safe (server#194). invite-staff
-- confirms invitees at once, so the email-code path never reaches this.
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000d1', 'password', '{password}')), 'invited editor without a password: password token refused');
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000d1', 'token_refresh', '{password}')), 'invited editor without a password: refresh of a password session refused');

-- Everything else passes unchanged ---------------------------------------------
select is(
  public.custom_access_token_hook(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'otp', '{otp}')),
  jsonb_build_object('claims', pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'otp', '{otp}') -> 'claims'),
  'email code: claims unchanged'
);
select ok(not pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'magiclink', '{magiclink}')), 'magic link passes');
select ok(not pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'token_refresh', '{otp}')), 'refresh of a code session passes');
select ok(not pg_temp.refused(jsonb_set(pg_temp.event('b2200000-0000-4000-8000-0000000000f1', 'anonymous', '{anonymous}'), '{claims,is_anonymous}', 'true')), 'anonymous rider passes');
select ok(not pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'recovery', '{recovery}')), 'recovery passes');
select ok(not pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'invite', '{invite}')), 'invite passes');

-- Review accounts ----------------------------------------------------------------
select throws_ok(
  $$ insert into private.review_account (user_id, operator_id) values ('b2200000-0000-4000-8000-0000000000a1', 'a2200000-0000-4000-8000-000000000001') $$,
  '42501', null, 'an owner cannot become a review account'
);
select throws_ok(
  $$ insert into private.review_account (user_id, operator_id) values ('b2200000-0000-4000-8000-0000000000f1', 'a2200000-0000-4000-8000-000000000001') $$,
  '42501', null, 'an anonymous user cannot become a review account'
);
select throws_ok(
  $$ insert into private.review_account (user_id, operator_id) values ('b2200000-0000-4000-8000-0000000000e1', 'a2200000-0000-4000-8000-000000000002') $$,
  '42501', null, 'a driver of A cannot be a review account of B'
);
select lives_ok(
  $$ insert into private.review_account (user_id, operator_id) values ('b2200000-0000-4000-8000-0000000000e1', 'a2200000-0000-4000-8000-000000000001') $$,
  'a driver of A becomes a review account of A'
);

select is(
  public.custom_access_token_hook(pg_temp.event('b2200000-0000-4000-8000-0000000000e1', 'password', '{password}')),
  jsonb_build_object('claims', pg_temp.event('b2200000-0000-4000-8000-0000000000e1', 'password', '{password}') -> 'claims'),
  'review account: password passes with claims unchanged'
);
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000e1', 'otp', '{otp}')), 'review account: email code refused (only its password)');
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000e1', 'magiclink', '{magiclink}')), 'review account: magic link refused');
select ok(not pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000e1', 'token_refresh', '{password}')), 'review account: refresh passes');
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'password', '{password}')), 'other staff: password still refused');

-- Passkeys (office#12): staff sign in with them like with an email code; a
-- review account keeps to its password, also when its session added a passkey.
select is(
  public.custom_access_token_hook(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'passkey', '{passkey}')),
  jsonb_build_object('claims', pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'passkey', '{passkey}') -> 'claims'),
  'staff: passkey passes with claims unchanged'
);
select ok(not pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'token_refresh', '{passkey}')), 'staff: refresh of a passkey session passes');
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000e1', 'passkey', '{passkey}')), 'review account: passkey refused');
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000a1', 'token_refresh', '{password,passkey}')), 'staff: a password in the session is refused, passkey or not');

-- A review account never gets more than "driver" at its operator.
select throws_ok(
  $$ update public.staff_role set role = 'editor'
      where user_id = 'b2200000-0000-4000-8000-0000000000e1' $$,
  '42501', null, 'a review account cannot become an editor'
);
select throws_ok(
  $$ insert into public.staff_role (operator_id, user_id, role)
     values ('a2200000-0000-4000-8000-000000000002', 'b2200000-0000-4000-8000-0000000000e1', 'driver') $$,
  '42501', null, 'a review account cannot join another operator'
);

select throws_ok(
  $$ update public.staff_role set user_id = 'b2200000-0000-4000-8000-0000000000e1'
      where user_id = 'b2200000-0000-4000-8000-0000000000a1' $$,
  '42501', null, 'the role of another person cannot be moved to a review account'
);
select throws_ok(
  $$ update private.review_account set operator_id = 'a2200000-0000-4000-8000-000000000002'
      where user_id = 'b2200000-0000-4000-8000-0000000000e1' $$,
  '42501', null, 'a review account cannot move to an operator it is not a driver of'
);

-- Should a role slip past the trigger, the hook refuses the password again.
alter table public.staff_role disable trigger staff_role_review_account_check;
update public.staff_role set role = 'owner' where user_id = 'b2200000-0000-4000-8000-0000000000e1';
alter table public.staff_role enable trigger staff_role_review_account_check;
select ok(pg_temp.refused(pg_temp.event('b2200000-0000-4000-8000-0000000000e1', 'password', '{password}')), 'review account with another role: password refused');

-- Deleting the user removes the review account.
delete from auth.users where id = 'b2200000-0000-4000-8000-0000000000e1';
select is((select count(*)::int from private.review_account where user_id = 'b2200000-0000-4000-8000-0000000000e1'), 0, 'review account goes with the user');

select * from finish();
rollback;
