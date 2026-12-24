-- Drivers without an email address (20270302100000_card_only_drivers.sql,
-- server#393): who may add one, what the account never has, the made-up address
-- for a sign-in, the access token hook, leaving, and the purge.
--
-- Fixture: operator A with owner OW, editor E, driver D (with an address) and
-- a shared phone P; operator O with owner U; support agent S with open access
-- to A. N is the driver without an address.
begin;
create extension if not exists pgtap with schema extensions;
select plan(99);

insert into auth.users (id, email, is_anonymous) values
  ('b8700000-0000-4000-8000-0000000000a1', 'ow-only@example.test', false),
  ('b8700000-0000-4000-8000-0000000000e1', 'e-only@example.test', false),
  ('b8700000-0000-4000-8000-0000000000d1', 'd-only@example.test', false),
  ('b8700000-0000-4000-8000-0000000000f1', 'u-only@example.test', false),
  ('b8700000-0000-4000-8000-000000000051', 's-only@example.test', false);
insert into public.operator (id, slug, name) values
  ('a8700000-0000-4000-8000-000000000001', 'only-test', '{"en": "A"}'),
  ('a8700000-0000-4000-8000-000000000002', 'only-other', '{"en": "O"}');
insert into public.staff_role (operator_id, user_id, role) values
  ('a8700000-0000-4000-8000-000000000001', 'b8700000-0000-4000-8000-0000000000a1', 'owner'),
  ('a8700000-0000-4000-8000-000000000001', 'b8700000-0000-4000-8000-0000000000e1', 'editor'),
  ('a8700000-0000-4000-8000-000000000001', 'b8700000-0000-4000-8000-0000000000d1', 'driver'),
  ('a8700000-0000-4000-8000-000000000002', 'b8700000-0000-4000-8000-0000000000f1', 'owner');
insert into private.support_agent (user_id) values ('b8700000-0000-4000-8000-000000000051');
insert into public.support_access (operator_id, granted_by, valid_until) values
  ('a8700000-0000-4000-8000-000000000001', 'b8700000-0000-4000-8000-0000000000a1', now() + interval '7 days');
insert into public.shared_phone (id, operator_id, name) values
  ('c8700000-0000-4000-8000-000000000001', 'a8700000-0000-4000-8000-000000000001', 'Shelf 1');
insert into private.shared_phone_secret (phone_id, secret_hash) values
  ('c8700000-0000-4000-8000-000000000001', encode(extensions.digest(repeat('ab', 32), 'sha256'), 'hex'));

create temporary table t (key text primary key, val jsonb);
grant all on t to authenticated, service_role;
create function pg_temp.op() returns uuid language sql as $$ select 'a8700000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.ow() returns uuid language sql as $$ select 'b8700000-0000-4000-8000-0000000000a1'::uuid $$;
create function pg_temp.e() returns uuid language sql as $$ select 'b8700000-0000-4000-8000-0000000000e1'::uuid $$;
create function pg_temp.d() returns uuid language sql as $$ select 'b8700000-0000-4000-8000-0000000000d1'::uuid $$;
create function pg_temp.n() returns uuid language sql as $$ select 'b8700000-0000-4000-8000-0000000000c1'::uuid $$;
create function pg_temp.as_user(p_id uuid) returns void language sql as $$
  select set_config('request.jwt.claims', json_build_object('sub', p_id, 'role', 'authenticated')::text, true);
$$;
-- As Auth's admin API makes an account: confirmed, a random password, an identity.
create function pg_temp.auth_account(p_id uuid, p_email text) returns void language sql as $$
  insert into auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data, is_anonymous, created_at)
  values (p_id, p_email, 'x', now(), '{"email_verified": true}', false, now());
  insert into auth.identities (id, user_id, provider_id, provider, identity_data)
  values (gen_random_uuid(), p_id, p_id::text, 'email', jsonb_build_object('sub', p_id, 'email', p_email));
$$;
create function pg_temp.add(p_by uuid, p_user uuid default pg_temp.n()) returns text language sql as $$
  select format('select public.add_card_only_driver(%L, %L, %L, %L)', pg_temp.op(), p_user, p_by, ' 佐藤  花子 ')
$$;
create function pg_temp.may(p_by uuid, p_name text default 'Sato') returns text language sql as $$
  select format('select public.may_add_card_only_driver(%L, %L, %L)', pg_temp.op(), p_by, p_name)
$$;
create function pg_temp.token(p_session uuid, p_method text default 'otp', p_user uuid default pg_temp.n()) returns jsonb language sql as $$
  select public.custom_access_token_hook(jsonb_build_object('user_id', p_user, 'authentication_method', p_method,
    'claims', jsonb_build_object('session_id', p_session, 'exp', extract(epoch from now())::bigint + 3600,
      'is_anonymous', false, 'amr', jsonb_build_array(jsonb_build_object('method', p_method, 'timestamp', 1)))))
$$;
create function pg_temp.email() returns text language sql as $$ select email::text from auth.users where id = pg_temp.n() $$;
create function pg_temp.sid(i int) returns uuid language sql as $$ select format('58700000-0000-4000-8000-%s', lpad(i::text, 12, '0'))::uuid $$;
create function pg_temp.auth_session(p_id uuid) returns void language sql as $$
  insert into auth.sessions (id, user_id, created_at, updated_at) values (p_id, pg_temp.n(), now(), now())
$$;
create function pg_temp.lend(p_ok jsonb) returns text language sql as $$
  select public.lend_card_only_address((p_ok ->> 'user_id')::uuid, (p_ok ->> 'card_id')::uuid, (p_ok ->> 'pin_version')::uuid)
$$;
create function pg_temp.record(p_id uuid, p_ok jsonb) returns boolean language sql as $$
  select public.record_card_session(p_id, (p_ok ->> 'card_id')::uuid, (p_ok ->> 'phone_id')::uuid, (p_ok ->> 'user_id')::uuid, (p_ok ->> 'pin_version')::uuid)
$$;

-- -----------------------------------------------------------------------------
-- Who may add one
-- -----------------------------------------------------------------------------

select ok(not bool_or(has_function_privilege(r, f, 'execute')), 'nothing of it can be called without the service role')
  from unnest(array['anon', 'authenticated']) r,
       unnest(array['public.may_add_card_only_driver(uuid,uuid,text)', 'public.add_card_only_driver(uuid,uuid,uuid,text)',
                    'public.lend_card_only_address(uuid,uuid,uuid)', 'public.return_card_only_address(uuid,text)']) f;
select ok(not has_table_privilege('authenticated', 'private.card_only_account', 'select'), 'nor the table read');

select pg_temp.auth_account(pg_temp.n(), private.card_only_address());
select lives_ok(pg_temp.may(pg_temp.ow()), 'an owner may');
select throws_ok(pg_temp.may(u::uuid), '42501', null, 'not ' || who)
  from (values (pg_temp.e()::text, 'an editor'), (pg_temp.d()::text, 'a driver'),
               ('b8700000-0000-4000-8000-0000000000f1', 'an owner of another operator'),
               ('b8700000-0000-4000-8000-000000000051', 'support with open access'), (null, 'nobody')) x(u, who);
select throws_ok(pg_temp.add(u::uuid), '42501', null, 'checked again when adding: not ' || who)
  from (values (pg_temp.e()::text, 'an editor'), ('b8700000-0000-4000-8000-0000000000f1', 'an owner of another operator'),
               ('b8700000-0000-4000-8000-000000000051', 'support')) x(u, who);
select throws_ok(pg_temp.may(pg_temp.ow(), nm), '22023', null, 'not without a proper name')
  from unnest(array[null, '', '  ', repeat('x', 61), E'a\u0007b']) nm;

-- Only an account made for it: nobody else's account can be taken over.
select throws_ok(pg_temp.add(pg_temp.ow(), pg_temp.d()), '22023', null, 'not a person with an address');
select pg_temp.auth_account('b8700000-0000-4000-8000-0000000000c2', 'stranger@example.test');
select throws_ok(pg_temp.add(pg_temp.ow(), 'b8700000-0000-4000-8000-0000000000c2'), '22023', null, 'also not one without a role');
select pg_temp.auth_account('b8700000-0000-4000-8000-0000000000c3', private.card_only_address());
update auth.users set created_at = now() - interval '11 minutes' where id = 'b8700000-0000-4000-8000-0000000000c3';
select throws_ok(pg_temp.add(pg_temp.ow(), 'b8700000-0000-4000-8000-0000000000c3'), '22023', null, 'nor an older account');

-- -----------------------------------------------------------------------------
-- The account
-- -----------------------------------------------------------------------------

select lives_ok(pg_temp.add(pg_temp.ow()), 'an owner adds a driver by name');
select ok((select u.email is null and u.encrypted_password is null and u.raw_user_meta_data = '{}' from auth.users u where u.id = pg_temp.n())
  and not exists (select 1 from auth.identities where user_id = pg_temp.n()), 'the account has no address, no password and no identity');
select throws_ok(pg_temp.add(pg_temp.ow()), '22023', null, 'not twice');
select ok((select role = 'driver' and seen_at is null from public.staff_role where user_id = pg_temp.n()), 'a driver');

create function pg_temp.row_for(p_viewer uuid) returns text language plpgsql as $$
begin
  perform pg_temp.as_user(p_viewer);
  return (select concat_ws('|', l.display_name, coalesce(l.email, '-'), l.card_only, coalesce(l.signed_in::text, '-'))
            from public.list_staff(pg_temp.op()) l where l.user_id = pg_temp.n());
end $$;
select is(pg_temp.row_for(pg_temp.ow()), '佐藤 花子|-|t|false', 'the owner sees the name and that there is no address');
select is(pg_temp.row_for(pg_temp.e()), '佐藤 花子|-|t|-', 'the editor too');
select ok((select bool_and(not card_only) from public.list_staff(pg_temp.op()) where user_id <> pg_temp.n()), 'the others are not card only');

select throws_ok(format('update auth.users set %s where id = %L', change, pg_temp.n()), '42501', null, 'refused on the account: ' || change)
  from unnest(array['encrypted_password = ''y''', 'phone = ''81900000000''', 'phone_change = ''81900000000''',
                    'email_change = ''me@example.test''', 'email = ''me@example.test''']) change;
select lives_ok(format('update auth.users set last_sign_in_at = now() where id = %L', pg_temp.n()), 'other changes go through');
select lives_ok(format('update auth.users set encrypted_password = ''y'' where id = %L', pg_temp.d()), 'and other accounts are as before');

-- -----------------------------------------------------------------------------
-- Only a driver, only here
-- -----------------------------------------------------------------------------

select throws_ok(format('insert into public.staff_role (operator_id, user_id, role) values (%L, %L, ''driver'')',
  'a8700000-0000-4000-8000-000000000002', pg_temp.n()), '42501', null, 'no role at another operator');
select pg_temp.as_user(pg_temp.ow());
create function pg_temp.promote() returns text language sql as $$
  select format('update public.staff_role set role = ''editor'' where user_id = %L', pg_temp.n())
$$;
set local role authenticated;
select throws_ok(pg_temp.promote(), '42501', null, 'the owner cannot make them editor');
reset role;
select throws_ok(format('select public.add_staff_by_email(%L, %L, ''driver'', %L)', pg_temp.op(), a, pg_temp.ow()), '22023', null, 'not added by email: ' || a)
  from unnest(array['driver-1@no-email.buspilot.invalid', 'bus-1@bus-screen.buspilot.invalid', ' A@B.INVALID ', 'a@b.invalid.']) a;
select is(public.add_staff_by_email(pg_temp.op(), 'a@notinvalid.example', 'driver', pg_temp.ow()), 'no_account', 'other addresses go on working');

-- -----------------------------------------------------------------------------
-- The card, without a sign-in of their own before
-- -----------------------------------------------------------------------------

select pg_temp.as_user(pg_temp.e());
select ok((select can_make from public.list_staff_cards(pg_temp.op()) where user_id = pg_temp.n()), 'a card can be made at once');
insert into t values ('made', public.make_staff_card(pg_temp.op(), pg_temp.n(), pg_temp.e()));
select ok((select val -> 'card' ->> 'card_secret' is not null and val -> 'notice' ->> 'email' is null from t where key = 'made'),
  'an editor makes it, and there is nobody to mail');
select throws_ok(format('select public.make_staff_card(%L, %L, %L)', pg_temp.op(), pg_temp.d(), pg_temp.e()),
  'BP409', null, 'a driver with an address still has to sign in first');

-- -----------------------------------------------------------------------------
-- The hook: no token but for a card sign-in
-- -----------------------------------------------------------------------------

select pg_temp.auth_session(pg_temp.sid(1));
select is(pg_temp.token(pg_temp.sid(1), m) -> 'error' ->> 'http_code', '403', 'no token by ' || m)
  from unnest(array['otp', 'magiclink', 'recovery', 'invite', 'email/signup', 'password', 'passkey', 'webauthn', 'oauth', 'token_refresh', 'anonymous']) m;
select is(pg_temp.token(null) -> 'error' ->> 'http_code', '403', 'nor without a session id');
select ok(pg_temp.token(pg_temp.sid(9), 'otp', pg_temp.d()) ? 'claims', 'a driver with an address gets one by email code');

insert into t values ('ok', public.card_sign_in(repeat('ab', 32), (select val -> 'card' ->> 'card_secret' from t where key = 'made'), null,
  (select val -> 'card' ->> 'start_code' from t where key = 'made'), '4711'));
select ok((select val ->> 'status' = 'ok' and val ->> 'email' is null from t where key = 'ok'), 'card, start code and PIN are right; there is no address');
select ok(pg_temp.token(pg_temp.sid(1)) ? 'error', 'that alone opens nothing');
select is(public.lend_card_only_address(pg_temp.n(), gen_random_uuid(), gen_random_uuid()), null, 'no address for another card');
select is(pg_temp.lend((select val || jsonb_build_object('pin_version', gen_random_uuid()) from t where key = 'ok')), null, 'nor after the PIN changed');
select is(public.lend_card_only_address(pg_temp.d(), gen_random_uuid(), gen_random_uuid()), null, 'nor for a person with one');
select is(pg_temp.email(), null, 'still none');

insert into t values ('lent', to_jsonb(pg_temp.lend((select val from t where key = 'ok'))));
select ok((select val #>> '{}' from t where key = 'lent') ~ '^driver-[0-9a-f-]{36}@no-email\.buspilot\.invalid$'
  and pg_temp.email() = (select val #>> '{}' from t where key = 'lent'), 'an address for this sign-in');
select is(pg_temp.row_for(pg_temp.ow()), '佐藤 花子|-|t|false', 'which nobody sees in the staff list');
select is(pg_temp.lend((select val from t where key = 'ok')), null, 'none for a second sign-in while this one runs');
select ok(pg_temp.token(pg_temp.sid(1)) ? 'claims', 'now Auth may open the session');
select is(pg_temp.token(pg_temp.sid(1), 'password') -> 'error' ->> 'http_code', '403', 'but not with a password');

select ok(pg_temp.record(pg_temp.sid(1), (select val from t where key = 'ok')), 'the session is recorded');
select is(pg_temp.email(), null, 'and the address is gone');
select ok(pg_temp.token(pg_temp.sid(1), 'token_refresh') ? 'claims', 'the card session gets tokens');
select pg_temp.auth_session(pg_temp.sid(2));
select ok(pg_temp.token(pg_temp.sid(2)) ? 'error', 'another session does not');

select isnt(pg_temp.lend((select val from t where key = 'ok')), (select val #>> '{}' from t where key = 'lent'), 'the next sign-in gets another address');
select is((select public.custom_access_token_hook(jsonb_build_object('user_id', pg_temp.n(), 'claims', jsonb_build_object(
  'session_id', pg_temp.sid(1), 'exp', extract(epoch from now())::bigint + 3600, 'email', pg_temp.email()))) -> 'claims' ->> 'email'),
  '', 'which is not in the tokens of a phone already signed in');
select public.return_card_only_address(pg_temp.n(), (select val #>> '{}' from t where key = 'lent'));
select isnt(pg_temp.email(), null, 'returning the old one changes nothing');
select public.return_card_only_address(pg_temp.n(), pg_temp.email());
select ok(pg_temp.email() is null and pg_temp.token(pg_temp.sid(2)) ? 'error', 'a failed sign-in returns its own');
select public.return_card_only_address(pg_temp.d(), 'd-only@example.test');
select is((select email::text from auth.users where id = pg_temp.d()), 'd-only@example.test', 'a real address is never taken away');
select isnt(pg_temp.lend((select val from t where key = 'ok')), null, 'and the next one works at once');
update private.card_only_account set sign_in_until = now() - interval '1 second' where user_id = pg_temp.n();
select ok(pg_temp.token(pg_temp.sid(2)) ? 'error', 'after a minute it opens nothing any more');
select isnt(pg_temp.lend((select val from t where key = 'ok')), null, 'a sign-in that broke off does not block the next one longer');
update private.card_only_account set sign_in_until = now() - interval '1 second' where user_id = pg_temp.n();
select private.sweep_card_only_addresses();
select ok(pg_temp.email() is null and (select sign_in_until is null from private.card_only_account where user_id = pg_temp.n()),
  'the hourly job takes it away if no other comes');

-- -----------------------------------------------------------------------------
-- Leaving, and the purge
-- -----------------------------------------------------------------------------

insert into public.vehicle (id, operator_id, name) values ('d8700000-0000-4000-8000-000000000001', pg_temp.op(), '{"en": "Bus"}');
insert into public.shift (id, operator_id, vehicle_id, vehicle_name, started_by, started_at, ended_at, ended_how)
values ('e8700000-0000-4000-8000-000000000001', pg_temp.op(), 'd8700000-0000-4000-8000-000000000001', 'Bus', pg_temp.n(),
        now() - interval '2 hours', now() - interval '1 hour', 'by_hand');
create function pg_temp.join_crew() returns void language sql as $$
  insert into public.shift_crew (operator_id, shift_id, user_id, role, joined_at, left_at)
  values (pg_temp.op(), 'e8700000-0000-4000-8000-000000000001', pg_temp.n(), 'driver', now() - interval '2 hours', now() - interval '1 hour')
$$;
select pg_temp.join_crew();
insert into public.checklist_record (id, operator_id, checklist_name, moment, vehicle_name, user_id, answers, passed, blocking_failed)
values ('f8700000-0000-4000-8000-000000000001', pg_temp.op(), '{"en": "Alcohol"}', 'shift_start', 'Bus', pg_temp.n(), '[]', true, false);
update private.card_only_account set created_at = now() - interval '2 days';
create function pg_temp.stays() returns boolean language plpgsql as $$
begin
  perform private.purge_card_only_accounts();
  return exists (select 1 from auth.users where id = pg_temp.n());
end $$;

create function pg_temp.remove() returns text language sql as $$
  select format('delete from public.staff_role where user_id = %L', pg_temp.n())
$$;
select ok(pg_temp.stays(), 'staff stay');
select pg_temp.as_user(pg_temp.n());
set local role authenticated;
select throws_ok(format('select public.set_staff_display_name(%L, %L)', pg_temp.n(), ' '), '22023', null, 'their name cannot be emptied');
select is(public.set_staff_display_name(pg_temp.n(), '佐藤'), '佐藤', 'but changed');
reset role;
select pg_temp.as_user(pg_temp.ow());
set local role authenticated;
select lives_ok(pg_temp.remove(), 'the owner removes them');
reset role;
select ok(not exists (select 1 from public.staff_role where user_id = pg_temp.n()), 'the role ends at once');
select ok(not exists (select 1 from private.staff_card where user_id = pg_temp.n())
  and not exists (select 1 from auth.sessions where id = pg_temp.sid(1)), 'and the card and its session');
select ok(pg_temp.token(pg_temp.sid(1), 'token_refresh') ? 'error', 'which gets no token any more');
select is(pg_temp.lend((select val from t where key = 'ok')), null, 'nor does a sign-in that was already running');
select ok(pg_temp.stays(), 'the account stays while records refer to it');
delete from public.shift_crew where user_id = pg_temp.n();
delete from public.checklist_record where user_id = pg_temp.n();
select ok(pg_temp.stays(), 'a shift they started is enough');
update public.shift set started_by = null, ended_by = pg_temp.n() where id = 'e8700000-0000-4000-8000-000000000001';
select ok(pg_temp.stays(), 'or one they ended');
update public.shift set ended_by = null where id = 'e8700000-0000-4000-8000-000000000001';
select pg_temp.join_crew();
select ok(pg_temp.stays(), 'or a crew entry');
delete from public.shift where id = 'e8700000-0000-4000-8000-000000000001';
insert into public.checklist_record (id, operator_id, checklist_name, moment, vehicle_name, user_id, answers, passed, blocking_failed)
values ('f8700000-0000-4000-8000-000000000001', pg_temp.op(), '{"en": "Alcohol"}', 'shift_start', 'Bus', pg_temp.n(), '[]', true, false);
select ok(pg_temp.stays(), 'or a checklist record');
delete from public.checklist_record where id = 'f8700000-0000-4000-8000-000000000001';
update private.card_only_account set created_at = now() - interval '23 hours';
select ok(pg_temp.stays(), 'not on the day it was made (the daily limit counts it)');
update private.card_only_account set created_at = now() - interval '2 days';
update auth.users set created_at = now() - interval '2 hours' where id in ('b8700000-0000-4000-8000-0000000000c2', 'b8700000-0000-4000-8000-0000000000c3');
select ok(pg_temp.stays(), 'nor while the card log says who made the card');
delete from private.staff_card_event where user_id = pg_temp.n();
select ok(not pg_temp.stays(), 'then the account goes');
select ok((select array_agg(right(id::text, 2) order by id) = '{51,a1,c2,d1,e1,f1}' from auth.users where id::text like 'b8700000-%'),
  'and no other, but one Auth made and nobody used (c3)');

-- -----------------------------------------------------------------------------
-- 50 a day
-- -----------------------------------------------------------------------------

create function pg_temp.many(p_count int) returns void language plpgsql as $$
declare v uuid;
begin
  for i in 1 .. p_count loop
    v := gen_random_uuid();
    perform pg_temp.auth_account(v, private.card_only_address());
    execute pg_temp.add(pg_temp.ow(), v);
    if i = 1 then delete from public.staff_role where user_id = v; end if;
  end loop;
end $$;
select lives_ok('select pg_temp.many(50)', '50 a day');
select throws_ok(pg_temp.may(pg_temp.ow()), 'BP429', null, 'not more, and one removed again counts');

select * from finish();
rollback;
