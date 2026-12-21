-- Sign-up hardening (20270205100000_signup_hardening.sql, server#307): a cap
-- per client address, one operator per person across address spellings.
begin;
create extension if not exists pgtap with schema extensions;
select plan(31);

-- Normalised addresses
select is(private.signup_normalized_email('Ta.Ro+bus@GMail.com'), 'taro@gmail.com', 'Gmail: no dots, no +tag, lower case');
select is(private.signup_normalized_email('ta.ro@googlemail.com'), 'taro@gmail.com', 'googlemail.com is gmail.com');
select is(private.signup_normalized_email('ta.ro+x@kitano-bus.example'), 'ta.ro@kitano-bus.example',
  'other domains keep their dots, lose the +tag');
select is(private.signup_person_hash('Ta.Ro@gmail.com'), private.signup_person_hash('taro+2@googlemail.com'),
  'the same mailbox has the same hash');
select isnt(private.signup_person_hash('taro@gmail.com'), private.signup_person_hash('jiro@gmail.com'),
  'other mailboxes differ');
select is(length(private.signup_person_hash('taro@gmail.com')), 32, 'an HMAC-SHA256, not the address');

-- Privileges
select ok(not has_function_privilege('authenticated', 'private.signup_hash(text)', 'execute'), 'apps cannot hash');
select ok(not has_function_privilege('anon', 'private.signup_person_hash(text)', 'execute'), 'nor can anon');
select ok(not has_function_privilege('authenticated', 'public.claim_signup_account(text)', 'execute'),
  'apps cannot claim account slots');
select ok(has_function_privilege('service_role', 'public.claim_signup_account(text)', 'execute'),
  'the service role can');

-- One operator per person
update private.signup_setting set enabled = true, max_operators_per_day = 100;
insert into auth.users (id, email, is_anonymous, email_confirmed_at, raw_user_meta_data) values
  ('b6700000-0000-4000-8000-000000000001', 'ta.ro@gmail.com', false, now(), '{}'),
  ('b6700000-0000-4000-8000-000000000002', 'taro+second@gmail.com', false, now(), '{}'),
  ('b6700000-0000-4000-8000-000000000003', 'jiro@gmail.com', false, now(), '{}'),
  ('b6700000-0000-4000-8000-000000000004', 'hanako@kitano-bus.example', false, now(), '{}'),
  ('b6700000-0000-4000-8000-000000000005', 'hanako+2@kitano-bus.example', false, now(), '{}');
select lives_ok($$ select public.create_operator_for_signup('b6700000-0000-4000-8000-000000000001', 'Taro Bus', '{ja}', 'Asia/Tokyo') $$,
  'the first sign-up');
select lives_ok($$ select public.create_operator_for_signup('b6700000-0000-4000-8000-000000000002', 'Taro Bus 2', '{ja}', 'Asia/Tokyo') $$,
  'a second spelling of the same mailbox still gets an operator');
select is((select review_reason from private.operator_signup where user_id = 'b6700000-0000-4000-8000-000000000002'),
  'same_person', '… flagged for review');
select lives_ok($$ select public.create_operator_for_signup('b6700000-0000-4000-8000-000000000003', 'Jiro Bus', '{ja}', 'Asia/Tokyo') $$,
  'another person at the same shared domain');
select is((select review_reason from private.operator_signup where user_id = 'b6700000-0000-4000-8000-000000000003'),
  null, '… is not flagged');
select lives_ok($$ select public.create_operator_for_signup('b6700000-0000-4000-8000-000000000004', 'Kitano', '{ja}', 'Asia/Tokyo');
                   select public.create_operator_for_signup('b6700000-0000-4000-8000-000000000005', 'Kitano 2', '{ja}', 'Asia/Tokyo') $$,
  'the same mailbox at a company domain, twice');
select is((select review_reason from private.operator_signup where user_id = 'b6700000-0000-4000-8000-000000000005'),
  'same_person', '… flagged as the same person, which wins over the same domain');

-- Per-client cap
update private.signup_setting set max_accounts_per_day = 100, max_accounts_per_client_per_day = 2;
delete from private.signup_account_log;
select lives_ok($$ select public.claim_signup_account('192.0.2.1'); select public.claim_signup_account('192.0.2.1') $$,
  'two from one client');
select throws_ok($$ select public.claim_signup_account('192.0.2.1') $$, 'BP429', 'too many sign-ups from this client today',
  'a third from the same client is refused');
select lives_ok($$ select public.claim_signup_account('198.51.100.2'); select public.claim_signup_account(null) $$,
  'other clients, and requests whose client is unknown, still pass');
select is((select count(*)::int from private.signup_account_log where client_hash = private.signup_hash('192.0.2.1')), 2,
  'the client is kept as an HMAC of its address');

select is((select count(*)::int from private.signup_account_log where client_hash is null), 1,
  'an unknown client is counted only against the installation''s cap');

-- Client addresses: canonical, IPv6 by /64, anything else unknown
select is(private.signup_client_hash('2001:db8:1:2::5'), private.signup_client_hash('2001:0db8:0001:0002:ffff::9'),
  'IPv6 addresses in one /64 count as one client');
select isnt(private.signup_client_hash('2001:db8:1:2::5'), private.signup_client_hash('2001:db8:1:3::5'),
  'another /64 is another client');
select is(private.signup_client_hash('::ffff:192.0.2.1'), private.signup_client_hash('192.0.2.1'),
  'an IPv4-mapped address is the IPv4 address');
select is(private.signup_client_hash(' 192.0.2.1 '), private.signup_client_hash('192.0.2.1'), 'spaces do not matter');
select ok(private.signup_client_hash('192.0.2.1:51234') is null and private.signup_client_hash(':::::') is null
          and private.signup_client_hash('192.0.2.0/24') is null and private.signup_client_hash('') is null,
  'a port, garbage, a network or nothing: unknown');

-- The installation's cap comes first and refusals are not counted
update private.signup_setting set max_accounts_per_day = 4;
select throws_ok($$ select public.claim_signup_account('203.0.113.50') $$, 'BP429', 'too many sign-ups today',
  'over the installation''s cap: refused before the client is looked at');
select is((select count(*)::int from private.signup_account_log), 4, 'a refused request is not counted');

-- Hourly purge
update private.signup_account_log set created_at = now() - interval '25 hours' where client_hash is null;
select private.purge_signup_account_log();
select is((select count(*)::int from private.signup_account_log), 3, 'rows older than a day are deleted by the hourly job');
select is((select schedule from cron.job where jobname = 'buspilot-purge-signup-account-log'), '41 * * * *', 'the job runs hourly');

select * from finish();
rollback;
