-- Self-service sign-up (20270203100000_self_service_signup.sql, server#259).
--
-- Fixture
--   N1, N2: confirmed accounts without an operator (N2 at the same company domain as N1)
--   NG: confirmed gmail.com account; NU: unconfirmed; AN: anonymous
--   ST: owner of operator O already
begin;
create extension if not exists pgtap with schema extensions;
select plan(46);

insert into auth.users (id, email, is_anonymous, email_confirmed_at, raw_user_meta_data) values
  ('b6500000-0000-4000-8000-000000000001', 'n1@kitano-bus.example', false, now(), '{}'),
  ('b6500000-0000-4000-8000-000000000002', 'n2@kitano-bus.example', false, now(), '{}'),
  ('b6500000-0000-4000-8000-000000000003', 'ng@gmail.com', false, now(), '{}'),
  ('b6500000-0000-4000-8000-000000000004', 'nu@example.test', false, null, '{}'),
  ('b6500000-0000-4000-8000-000000000005', null, true, null, '{}'),
  ('b6500000-0000-4000-8000-000000000006', 'st@example.test', false, now(), '{}'),
  ('b6500000-0000-4000-8000-000000000007', 'n3@gmail.com', false, now(), '{}');

insert into public.operator (id, slug, name) values
  ('b6500000-0000-4000-8000-0000000000f1', 'signup-test-existing', '{"en": "Existing"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('b6500000-0000-4000-8000-0000000000f1', 'b6500000-0000-4000-8000-000000000006', 'owner');

create function pg_temp.create_for(p_user text, p_name text default 'Kitano Bus',
  p_languages text[] default '{ja,en}', p_timezone text default 'Asia/Tokyo', p_ref text default null)
returns jsonb language sql as $$
  select public.create_operator_for_signup(p_user::uuid, p_name, p_languages, p_timezone, p_ref)
$$;

-- Privileges
select ok(not has_function_privilege('authenticated', 'public.create_operator_for_signup(uuid, text, text[], text, text)', 'execute'),
  'apps cannot create operators directly');
select ok(not has_function_privilege('anon', 'public.create_operator_for_signup(uuid, text, text[], text, text)', 'execute'),
  'nor can anon');
select ok(not has_function_privilege('authenticated', 'public.claim_signup_account(text)', 'execute'),
  'apps cannot claim account slots');
select ok(has_function_privilege('service_role', 'public.create_operator_for_signup(uuid, text, text[], text, text)', 'execute'),
  'the service role can create operators');
select ok(has_function_privilege('anon', 'public.signup_open()', 'execute'), 'anyone may ask whether sign-up is open');
select ok(not has_table_privilege('authenticated', 'private.operator_signup', 'select'), 'sign-ups are not readable from apps');

-- Off by default
select is(public.signup_open(), false, 'sign-up is off after the migration');
select is((select plan from private.signup_setting), 'demo', 'new operators get demo by default');
select throws_ok($$ select public.claim_signup_account() $$, 'BP403', 'sign-up is off', 'no accounts while off');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001') $$, 'BP403', 'sign-up is off',
  'no operators while off');

update private.signup_setting set enabled = true;
select is(public.signup_open(), true, 'sign-up can be switched on');

-- Who may sign up
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000004') $$, 'BP401', null,
  'an unconfirmed account cannot');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000005') $$, 'BP401', null,
  'an anonymous rider device cannot');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-0000000000ff') $$, 'BP401', null,
  'an unknown user cannot');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000006') $$, 'BP409', 'already has an operator',
  'staff of an operator cannot');

-- Input
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001', '   ') $$, '22023', null, 'empty name');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001', repeat('x', 101)) $$, '22023', null,
  'long name');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001', 'A' || chr(7)) $$, '22023', null,
  'control characters');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001', 'A', '{}') $$, '22023', null,
  'no languages');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001', 'A', '{de}') $$, '22023', null,
  'unsupported language');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001', 'A', '{ja,ja}') $$, '22023', null,
  'a language twice');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001', 'A', '{ja}', 'Mars/Base') $$, '22023',
  null, 'unknown time zone');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001', 'A', '{ja}', 'Asia/Tokyo', 'a b') $$,
  '22023', null, 'bad referral code');

-- Creating
create temp table made (who text, res jsonb);
insert into made select 'n1', pg_temp.create_for('b6500000-0000-4000-8000-000000000001', '  Kitano   Bus ', '{en,ja}',
  'Asia/Tokyo', ' REF-1 ');

select matches((select res ->> 'slug' from made where who = 'n1'), '^op-[0-9a-f]{10}$', 'a random slug, never the name');
select is((select o.name from public.operator o join made m on o.id = (m.res ->> 'operator_id')::uuid where m.who = 'n1'),
  '{"en": "Kitano Bus", "ja": "Kitano Bus"}'::jsonb, 'the name in every language, spaces tidied');
select is((select o.languages from public.operator o join made m on o.id = (m.res ->> 'operator_id')::uuid where m.who = 'n1'),
  '{en,ja}'::text[], 'languages in the given order');
select is((select o.plan from public.operator o join made m on o.id = (m.res ->> 'operator_id')::uuid where m.who = 'n1'),
  'demo', 'the plan from the setting');
select is((select sr.role::text from public.staff_role sr join made m on sr.operator_id = (m.res ->> 'operator_id')::uuid
            where m.who = 'n1' and sr.user_id = 'b6500000-0000-4000-8000-000000000001'), 'owner', 'the caller is owner');
select is((select row(s.email_domain, s.referral_code, s.review_reason)::text from private.operator_signup s
            where s.user_id = 'b6500000-0000-4000-8000-000000000001'),
  '(kitano-bus.example,REF-1,)', 'sign-up recorded with domain and referral code, nothing to review');

select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001', 'Second') $$, 'BP409', null,
  'one operator per person');

-- Leaving or deleting does not allow a second one
delete from public.staff_role where user_id = 'b6500000-0000-4000-8000-000000000001'
  and operator_id <> (select (res ->> 'operator_id')::uuid from made where who = 'n1');
delete from public.operator where id = (select (res ->> 'operator_id')::uuid from made where who = 'n1');
select is((select operator_id from private.operator_signup where user_id = 'b6500000-0000-4000-8000-000000000001'), null,
  'the sign-up row stays when the operator is deleted');
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000001', 'Again') $$, 'BP409', null,
  'still one per person after deleting it');

-- Review queue and slugs
insert into made select 'n2', pg_temp.create_for('b6500000-0000-4000-8000-000000000002', 'Kitano Bus', '{ja}');
select is((select review_reason from private.operator_signup where user_id = 'b6500000-0000-4000-8000-000000000002'),
  'same_email_domain', 'a second sign-up from the same company is flagged');
select isnt((select res ->> 'slug' from made where who = 'n2'), (select res ->> 'slug' from made where who = 'n1'),
  'slugs differ, also from a deleted operator''s');

insert into made select 'ng', pg_temp.create_for('b6500000-0000-4000-8000-000000000003', '北野バス', '{ja}');
insert into made select 'n3', pg_temp.create_for('b6500000-0000-4000-8000-000000000007', 'Rokko Shuttle', '{ja}', 'Asia/Tokyo');
select is((select review_reason from private.operator_signup where user_id = 'b6500000-0000-4000-8000-000000000007'), null,
  'shared mail domains are not flagged');
select matches((select res ->> 'slug' from made where who = 'ng'), '^op-[0-9a-f]{10}$', 'also for a Japanese name');
select is((select name from public.operator where id = (select (res ->> 'operator_id')::uuid from made where who = 'ng')),
  '{"ja": "北野バス"}'::jsonb, 'Japanese name kept');

-- Unconfirmed, unused accounts (an earlier code request for an unknown address)
insert into auth.users (id, email, is_anonymous, email_confirmed_at, encrypted_password, raw_user_meta_data) values
  ('b6500000-0000-4000-8000-000000000008', 'fresh@kitano-bus.example', false, null, '', '{}'),
  ('b6500000-0000-4000-8000-000000000009', 'pw@kitano-bus.example', false, null, 'x', '{}');
select is(public.signup_unconfirmed_account(' Fresh@Kitano-Bus.example '), 'b6500000-0000-4000-8000-000000000008'::uuid,
  'an unconfirmed account without anything is found');
select is(public.signup_unconfirmed_account('pw@kitano-bus.example'), null, 'not one with a password');
select is(public.signup_unconfirmed_account('n2@kitano-bus.example'), null, 'not a confirmed one');
update auth.users set email_confirmed_at = null where id = 'b6500000-0000-4000-8000-000000000006';
select is(public.signup_unconfirmed_account('st@example.test'), null, 'not staff');
select ok(not has_function_privilege('authenticated', 'public.signup_unconfirmed_account(text)', 'execute'),
  'apps cannot look up accounts');

-- Daily caps
update private.signup_setting set max_operators_per_day = 4;
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000004') $$, 'BP401', null,
  'checks the account before the cap');
update auth.users set email_confirmed_at = now() where id = 'b6500000-0000-4000-8000-000000000004';
select throws_ok($$ select pg_temp.create_for('b6500000-0000-4000-8000-000000000004') $$, 'BP429', 'too many sign-ups today',
  'operators per day are capped');

update private.signup_setting set max_accounts_per_day = 2;
select lives_ok($$ select public.claim_signup_account(); select public.claim_signup_account() $$, 'accounts within the cap');
select throws_ok($$ select public.claim_signup_account() $$, 'BP429', 'too many sign-ups today', 'accounts per day are capped');

select * from finish();
rollback;
