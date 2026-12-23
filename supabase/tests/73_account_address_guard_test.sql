-- An account keeps the address it was made for (20270209120000_account_address_guard.sql).
begin;
create extension if not exists pgtap with schema extensions;
select plan(19);

insert into auth.users (id, email, is_anonymous) values
  ('b7000000-0000-4000-8000-0000000000f1', null, true),
  ('b7000000-0000-4000-8000-0000000000a1', 'staff70@example.test', false);
-- A change asked for before the migration.
insert into auth.users (id, email, is_anonymous, email_change) values
  ('b7000000-0000-4000-8000-0000000000a2', 'pending70@example.test', false, 'target70@example.test');

create function pg_temp.refused(p_method text, p_amr jsonb, p_anonymous jsonb)
returns boolean language sql as $$
  select coalesce((public.custom_access_token_hook(jsonb_build_object(
    'user_id', 'b7000000-0000-4000-8000-0000000000f1', 'authentication_method', p_method,
    'claims', jsonb_strip_nulls(jsonb_build_object('amr', p_amr, 'is_anonymous', p_anonymous))
  )) -> 'error' ->> 'http_code') = '403', false)
$$;

select throws_ok($$ update auth.users set email = 'new@example.test', is_anonymous = false where id = 'b7000000-0000-4000-8000-0000000000f1' $$, '42501', null, 'an anonymous account cannot take an address');
select throws_ok($$ update auth.users set email = 'new@example.test' where id = 'b7000000-0000-4000-8000-0000000000f1' $$, '42501', null, '... nor keep the anonymous mark with one');
select throws_ok($$ update auth.users set email_change = 'new@example.test' where id = 'b7000000-0000-4000-8000-0000000000f1' $$, '42501', null, '... nor ask for one');
select throws_ok($$ update auth.users set phone = '819000000000' where id = 'b7000000-0000-4000-8000-0000000000f1' $$, '42501', null, '... nor take a phone number');
select throws_ok($$ update auth.users set encrypted_password = 'x' where id = 'b7000000-0000-4000-8000-0000000000f1' $$, '42501', null, '... nor a password');
select throws_ok($$ update auth.users set is_anonymous = false where id = 'b7000000-0000-4000-8000-0000000000f1' $$, '42501', null, '... nor lose the mark alone');
select lives_ok($$ update auth.users set last_sign_in_at = now(), updated_at = now() where id = 'b7000000-0000-4000-8000-0000000000f1' $$, 'ordinary changes to a rider account pass');
select throws_ok($$ update auth.users set phone_change = '819000000000' where id = 'b7000000-0000-4000-8000-0000000000f1' $$, '42501', null, 'an anonymous account cannot ask for a phone number');
select lives_ok($$ update auth.users set encrypted_password = '', email_change = '', phone_change = '' where id = 'b7000000-0000-4000-8000-0000000000f1' $$, 'empty strings, as Auth writes them, pass');
select throws_ok($$ update auth.users set email_change = 'other70@example.test' where id = 'b7000000-0000-4000-8000-0000000000a1' $$, '42501', null, 'a staff account cannot ask for another address itself');
select throws_ok($$ update auth.users set email = 'target70@example.test', email_change = '' where id = 'b7000000-0000-4000-8000-0000000000a2' $$, '42501', null, 'a change asked for earlier cannot be completed');
select lives_ok($$ update auth.users set last_sign_in_at = now(), email_change = '' where id = 'b7000000-0000-4000-8000-0000000000a1' $$, 'ordinary changes to a staff account pass');
select lives_ok($$ update auth.users set deleted_at = now(), email = 'hash', phone = 'hash', email_change = 'hash', encrypted_password = '' where id = 'b7000000-0000-4000-8000-0000000000f1' $$, 'a soft delete by Auth passes');
select lives_ok($$ delete from auth.users where id = 'b7000000-0000-4000-8000-0000000000f1' $$, 'a rider account can be deleted');
select lives_ok($$ update auth.users set email = 'moved70@example.test' where id = 'b7000000-0000-4000-8000-0000000000a1' $$, 'the team can change a staff address (admin API)');

select ok(not pg_temp.refused('anonymous', '[{"method": "anonymous"}]', 'true'), 'hook: a rider signs in');
select ok(not pg_temp.refused('token_refresh', '[{"method": "anonymous"}]', 'true'), 'hook: a rider session refreshes');
select ok(pg_temp.refused('token_refresh', '[{"method": "anonymous"}]', 'false'), 'hook: a session that was anonymous and no longer is gets no token');
select ok(pg_temp.refused('token_refresh', '["anonymous"]', null), 'hook: ... also in plain string form, without the claim');

select * from finish();
rollback;
